//! A move is a fixed list of verified copies, never a request to delete a prefix.
use super::{etag, fmt_sdk_err, percent_encode_key, ObjectMetadata, S3Client};
use crate::error::{Error, Result};
use serde::Deserialize;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::io::AsyncWriteExt;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectTransfer {
    pub src_key: String,
    pub dst_key: String,
    pub etag: Option<String>,
    pub source_folder: Option<String>,
}

#[derive(Clone, Copy)]
pub enum TransferMode<'a> {
    Copy,
    Move(&'a MoveSummary),
    Rename,
}

/// Kept outside the cancellable task so an abort can still report exactly
/// which steps were acknowledged by storage.
#[derive(Default)]
pub struct MoveSummary {
    planned: AtomicUsize,
    verified: AtomicUsize,
    removed: AtomicUsize,
    deleting: AtomicBool,
}

impl MoveSummary {
    pub fn interrupted(&self) -> Option<String> {
        let planned = self.planned.load(Ordering::Relaxed);
        if planned == 0 {
            return None;
        }
        let verified = self.verified.load(Ordering::Relaxed);
        let removed = self.removed.load(Ordering::Relaxed);
        let pending = if self.deleting.load(Ordering::Relaxed) {
            " One deletion was in flight. Check both locations."
        } else {
            ""
        };
        Some(format!("Cancelled. Verified {verified} of {planned} copies. Removed {removed} originals.{pending}"))
    }
}

struct PlannedCopy {
    item: ObjectTransfer,
    source: ObjectMetadata,
}

pub(super) fn validate_rename_prefix(old: &str, new: &str) -> Result<()> {
    if !old.ends_with('/') || !new.ends_with('/') || old == "/" || new == "/" {
        return Err(Error::Other("Select two nonempty folder paths".into()));
    }
    if new.starts_with(old) || old.starts_with(new) {
        return Err(Error::Other(
            "Cannot move a folder into itself or an overlapping path".into(),
        ));
    }
    Ok(())
}

fn validate_plan(items: &[ObjectTransfer], same_bucket: bool) -> Result<HashSet<&str>> {
    if items.is_empty() {
        return Err(Error::Other("No objects to transfer".into()));
    }
    let mut sources = HashSet::new();
    let mut targets = HashSet::new();
    let mut source_folders = HashSet::new();
    let mut target_folders = HashSet::new();
    for item in items {
        if item.src_key.is_empty()
            || item.dst_key.is_empty()
            || !sources.insert(&item.src_key)
            || !targets.insert(&item.dst_key)
        {
            return Err(Error::Other("Duplicate or empty transfer path".into()));
        }
        // An implicit S3 directory need not have its own marker object.
        if let Some(folder) = item.source_folder.as_deref() {
            let target = item
                .src_key
                .strip_prefix(folder)
                .and_then(|suffix| item.dst_key.strip_suffix(suffix))
                .filter(|target| folder.ends_with('/') && target.ends_with('/'))
                .ok_or_else(|| Error::Other("Invalid folder mapping".into()))?;
            source_folders.insert(folder);
            target_folders.insert(target);
        }
    }
    if same_bucket {
        for target in &targets {
            if source_folders
                .iter()
                .any(|folder| target.starts_with(folder))
            {
                return Err(Error::Other("Destination overlaps a source folder".into()));
            }
        }
        for source in source_folders {
            if target_folders
                .iter()
                .any(|folder| source.starts_with(folder))
            {
                return Err(Error::Other("Source overlaps a destination folder".into()));
            }
        }
    }
    if same_bucket && !sources.is_disjoint(&targets) {
        return Err(Error::Other(
            "The destination would overwrite a source object".into(),
        ));
    }
    Ok(target_folders)
}

fn check_copy(source: &ObjectMetadata, target: &ObjectMetadata, written: &str) -> Result<()> {
    // Multipart and cross-provider ETags can differ. Compare the destination
    // with the write receipt, never assume the source ETag is a checksum.
    if etag(target.etag.as_deref())? != written
        || source.size != target.size
        || source.expires != target.expires
        || source.redirect != target.redirect
        || source.content_type != target.content_type
        || source.cache_control != target.cache_control
        || source.content_disposition != target.content_disposition
        || source.content_encoding != target.content_encoding
        || source.content_language != target.content_language
        || source.metadata != target.metadata
    {
        return Err(Error::S3(
            "The destination content or metadata could not be verified".into(),
        ));
    }
    Ok(())
}

fn copy_download_scaled(total: u64, loaded: u64) -> u64 {
    if total > 0 {
        loaded.min(total) / 2
    } else {
        loaded
    }
}

fn copy_upload_scaled(total: u64, uploaded: u64) -> u64 {
    let half = total / 2;
    if total > 0 {
        half + (uploaded.min(total) / 2)
    } else {
        half + uploaded
    }
}

impl S3Client {
    /// S3 can contain a folder without any marker at its exact key.
    pub async fn folder_exists(&self, bucket: &str, prefix: &str) -> Result<bool> {
        if !prefix.ends_with('/') {
            return Err(Error::Other("Invalid folder prefix".into()));
        }
        let page = self
            .client
            .list_objects_v2()
            .bucket(bucket)
            .prefix(prefix)
            .max_keys(1)
            .send()
            .await
            .map_err(fmt_sdk_err)?;
        Ok(!page.contents().is_empty()
            || !page.common_prefixes().is_empty()
            || page.is_truncated().unwrap_or(false)
            || page.key_count().unwrap_or(0) > 0)
    }

    pub async fn object_exists(&self, bucket: &str, key: &str) -> Result<bool> {
        match self
            .client
            .head_object()
            .bucket(bucket)
            .key(key)
            .send()
            .await
        {
            Ok(_) => Ok(true),
            Err(e) if e.as_service_error().is_some_and(|s| s.is_not_found()) => Ok(false),
            Err(e) => Err(fmt_sdk_err(e)),
        }
    }

    pub async fn rename_object(
        &self,
        bucket: &str,
        old: &str,
        new: &str,
        expected_etag: Option<String>,
    ) -> Result<()> {
        let item = ObjectTransfer {
            src_key: old.into(),
            dst_key: new.into(),
            etag: expected_etag,
            source_folder: None,
        };
        self.transfer_objects(
            bucket,
            self,
            bucket,
            vec![item],
            TransferMode::Rename,
            true,
            |_, _| {},
        )
        .await?;
        Ok(())
    }

    pub async fn rename_prefix(&self, bucket: &str, old: &str, new: &str) -> Result<u64> {
        validate_rename_prefix(old, new)?;
        let mut items = Vec::new();
        for object in self.list_all_keys(bucket, old).await? {
            let suffix = object
                .key
                .strip_prefix(old)
                .ok_or_else(|| Error::Other("Unexpected key outside the source folder".into()))?;
            let expected = if etag(object.etag.as_deref()).is_ok() {
                object.etag
            } else {
                self.get_object_metadata(bucket, &object.key).await?.etag
            };
            items.push(ObjectTransfer {
                dst_key: format!("{new}{suffix}"),
                src_key: object.key,
                etag: expected,
                source_folder: Some(old.into()),
            });
        }
        let count = items.len() as u64;
        self.transfer_objects(
            bucket,
            self,
            bucket,
            items,
            TransferMode::Rename,
            true,
            |_, _| {},
        )
        .await?;
        Ok(count)
    }

    async fn copy_via_disk(
        &self,
        bucket: &str,
        dest: &Self,
        dest_bucket: &str,
        entry: &PlannedCopy,
        mut progress: impl FnMut(u64) + Send,
    ) -> Result<Option<String>> {
        let expected = etag(entry.source.etag.as_deref())?;
        let response = self
            .client
            .get_object()
            .bucket(bucket)
            .key(&entry.item.src_key)
            .if_match(format!("\"{expected}\""))
            .send()
            .await
            .map_err(fmt_sdk_err)?;
        // Verify the body itself before writing to the other bucket, even
        // when a compatible provider ignored the If-Match condition.
        if etag(response.e_tag())? != expected
            || response.version_id() != entry.source.version_id.as_deref()
        {
            return Err(Error::S3("Source changed during download.".into()));
        }
        let mut body = response.body;
        // The guard removes the file even if cancellation drops this future.
        let (file, path) = tempfile::NamedTempFile::new()?.into_parts();
        let mut file = tokio::fs::File::from_std(file);
        let mut bytes = 0;
        let mut last = 0;
        while let Some(chunk) = body.next().await.transpose().map_err(fmt_sdk_err)? {
            file.write_all(&chunk).await?;
            bytes += chunk.len() as u64;
            if bytes - last >= 256 * 1024 {
                progress(copy_download_scaled(entry.source.size as u64, bytes));
                last = bytes;
            }
        }
        file.flush().await?;
        drop(file);
        if bytes != entry.source.size as u64 {
            return Err(Error::S3("Incomplete source download".into()));
        }
        let path = path
            .to_str()
            .ok_or_else(|| Error::Other("Invalid temporary path".into()))?;
        let (_, receipt) = dest
            .upload_file_with_progress(
                dest_bucket,
                &entry.item.dst_key,
                path,
                Some(&entry.source),
                |uploaded| progress(copy_upload_scaled(bytes, uploaded)),
            )
            .await?;
        Ok(receipt)
    }

    async fn copy_and_verify(
        &self,
        bucket: &str,
        dest: &Self,
        dest_bucket: &str,
        entry: &PlannedCopy,
        mode: TransferMode<'_>,
        progress: impl FnMut(u64) + Send,
    ) -> Result<String> {
        let item = &entry.item;
        let response_tag = if matches!(mode, TransferMode::Rename) {
            let tag = etag(entry.source.etag.as_deref())?;
            self.client
                .copy_object()
                .bucket(bucket)
                .key(&item.dst_key)
                .copy_source(format!("{bucket}/{}", percent_encode_key(&item.src_key)))
                .set_website_redirect_location(entry.source.redirect.clone())
                .copy_source_if_match(format!("\"{tag}\""))
                .if_none_match("*")
                .send()
                .await
                .map_err(fmt_sdk_err)?
                .copy_object_result()
                .and_then(|r| r.e_tag())
                .map(str::to_owned)
        } else {
            self.copy_via_disk(bucket, dest, dest_bucket, entry, progress)
                .await?
        };
        let written = etag(response_tag.as_deref())?.to_owned();
        let target = dest.get_object_metadata(dest_bucket, &item.dst_key).await?;
        check_copy(&entry.source, &target, &written)?;
        Ok(written)
    }

    /// The caller passes a fixed manifest of the selected objects.
    /// No source is eligible for cleanup until all copies in that group verify.
    pub async fn transfer_objects(
        &self,
        bucket: &str,
        dest: &Self,
        dest_bucket: &str,
        items: Vec<ObjectTransfer>,
        mode: TransferMode<'_>,
        same_bucket: bool,
        mut progress: impl FnMut(u64, u64) + Send,
    ) -> Result<u64> {
        let target_folders = validate_plan(&items, same_bucket)?;
        if let TransferMode::Move(stats) = mode {
            stats.planned.store(items.len(), Ordering::Relaxed);
        }
        // The picker checks the entire selection. Moves and renames also
        // carry the full folder manifest, so recheck before the first write.
        // Copies run per file and can legitimately see earlier siblings.
        if !matches!(mode, TransferMode::Copy) {
            for item in &items {
                etag(item.etag.as_deref())?;
            }
            for prefix in target_folders {
                if dest.folder_exists(dest_bucket, prefix).await? {
                    return Err(Error::Other(format!(
                        "Destination folder already exists: {prefix}"
                    )));
                }
            }
        }
        let mut plan = Vec::with_capacity(items.len());
        let mut total = 0;
        for item in items {
            if dest.object_exists(dest_bucket, &item.dst_key).await? {
                return Err(Error::Other(format!(
                    "Destination already exists: {}",
                    item.dst_key
                )));
            }
            let source = self.get_object_metadata(bucket, &item.src_key).await?;
            let current = etag(source.etag.as_deref())?;
            if let Some(expected) = &item.etag {
                if current != etag(Some(expected))? {
                    return Err(Error::Other(format!("Source changed: {}", item.src_key)));
                }
            }
            total += source.size as u64;
            plan.push(PlannedCopy { item, source });
        }
        let mut loaded = 0;
        let mut receipts = Vec::with_capacity(plan.len());
        progress(0, total);
        for entry in &plan {
            let written = self
                .copy_and_verify(bucket, dest, dest_bucket, entry, mode, |n| {
                    progress(loaded + n, total)
                })
                .await
                .map_err(|error| {
                    Error::Other(format!(
                        "Verified {} of {} copies. All originals retained. Failed at {}: {error}",
                        receipts.len(),
                        plan.len(),
                        entry.item.src_key
                    ))
                })?;
            receipts.push(written);
            if let TransferMode::Move(stats) = mode {
                stats.verified.store(receipts.len(), Ordering::Relaxed);
            }
            loaded += entry.source.size as u64;
            progress(loaded, total);
        }
        if matches!(mode, TransferMode::Copy) {
            return Ok(loaded);
        }

        for (index, (entry, receipt)) in plan.iter().zip(receipts).enumerate() {
            let item = &entry.item;
            let cleanup = async {
                let target = dest.get_object_metadata(dest_bucket, &item.dst_key).await?;
                check_copy(&entry.source, &target, &receipt)?;
                let now = self.get_object_metadata(bucket, &item.src_key).await?;
                if now != entry.source {
                    return Err(Error::Other("Source changed during transfer".into()));
                }
                let tag = etag(entry.source.etag.as_deref())?;
                // Give an already-requested abort a checkpoint even if every
                // preceding request completed in a single poll.
                tokio::task::yield_now().await;
                if let TransferMode::Move(stats) = mode {
                    stats.deleting.store(true, Ordering::Relaxed);
                }
                self.client
                    .delete_object()
                    .bucket(bucket)
                    .key(&item.src_key)
                    .if_match(format!("\"{tag}\""))
                    .send()
                    .await
                    .map_err(fmt_sdk_err)?;
                if let TransferMode::Move(stats) = mode {
                    stats.removed.store(index + 1, Ordering::Relaxed);
                    stats.deleting.store(false, Ordering::Relaxed);
                }
                Ok(())
            }
            .await;
            if let Err(e) = cleanup {
                return Err(Error::Other(format!(
                    "Copied {} objects. Removed {index} originals. Cleanup stopped at {}: {e}",
                    plan.len(),
                    item.src_key
                )));
            }
        }
        Ok(loaded)
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod unit_tests {
    use super::*;
    #[test]
    fn copy_download_scaled_is_bounded_by_half_total() {
        assert_eq!(copy_download_scaled(100, 0), 0);
        assert_eq!(copy_download_scaled(100, 50), 25);
        assert_eq!(copy_download_scaled(100, 100), 50);
        assert_eq!(copy_download_scaled(100, 200), 50);
    }

    #[test]
    fn copy_upload_scaled_stays_within_second_half() {
        assert_eq!(copy_upload_scaled(100, 0), 50);
        assert_eq!(copy_upload_scaled(100, 20), 60);
        assert_eq!(copy_upload_scaled(100, 100), 100);
        assert_eq!(copy_upload_scaled(100, 200), 100);
    }

    #[test]
    fn copy_scaled_progress_is_monotonic() {
        let mut prev_down = 0;
        for loaded in [0_u64, 1, 20, 50, 100, 150] {
            let next = copy_download_scaled(100, loaded);
            assert!(next >= prev_down);
            prev_down = next;
        }

        let mut prev_up = 50;
        for uploaded in [0_u64, 1, 20, 50, 100, 150] {
            let next = copy_upload_scaled(100, uploaded);
            assert!(next >= prev_up);
            prev_up = next;
        }
    }

    fn object(from: &str, to: &str) -> ObjectTransfer {
        ObjectTransfer {
            src_key: from.into(),
            dst_key: to.into(),
            etag: None,
            source_folder: None,
        }
    }

    #[test]
    fn rejects_empty_or_overlapping_moves_before_io() {
        let mut implicit = object("a/file", "a/nested/file");
        implicit.source_folder = Some("a/".into());
        assert!(validate_plan(&[implicit], true).is_err());
        assert!(validate_plan(&[], true).is_err());
        assert!(validate_plan(&[object("a", "a")], true).is_err());
        assert!(validate_plan(&[object("a", "b"), object("b", "c")], true).is_err());
        assert!(validate_plan(&[object("a", "c"), object("b", "c")], false).is_err());
        assert!(validate_plan(&[object("a/", "b/")], true).is_ok());
        assert!(validate_plan(&[object("a", "a")], false).is_ok());
        assert!(validate_rename_prefix("a/b/", "a/").is_err());
        assert!(validate_rename_prefix("a/", "a/").is_err());
    }

    #[test]
    fn verifies_metadata_and_the_destination_write_receipt() {
        let source = ObjectMetadata {
            version_id: None,
            expires: None,
            redirect: None,
            content_type: Some("text/plain".into()),
            cache_control: None,
            content_disposition: None,
            content_encoding: None,
            content_language: None,
            metadata: [("owner".into(), "test".into())].into_iter().collect(),
            size: 5,
            last_modified: None,
            etag: Some("source".into()),
        };
        let mut dest = source.clone();
        dest.etag = Some("dest".into());
        check_copy(&source, &dest, "dest").unwrap();
        assert!(check_copy(&source, &dest, "unrelated").is_err());
        dest.metadata.clear();
        assert!(check_copy(&source, &dest, "dest").is_err());
        assert!(etag(None).is_err());
        assert!(etag(Some("*")).is_err());
    }
}
