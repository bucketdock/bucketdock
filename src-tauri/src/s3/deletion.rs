//! A destructive request must carry the identities the user reviewed.
//! A prefix is never expanded here, including when a key ends in a slash.
use super::{fmt_sdk_err, relocation::etag, S3Client};
use crate::error::{Error, Result};
use aws_sdk_s3::types::{Delete, ObjectIdentifier};
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Debug, Deserialize)]
pub struct ReviewedObject {
    pub key: String,
    pub etag: Option<String>,
}

const CHUNK: usize = 500;

impl S3Client {
    pub async fn delete_reviewed(
        &self,
        bucket: &str,
        objects: &[ReviewedObject],
        aws_batch: bool,
        mut progress: impl FnMut(u64) + Send,
    ) -> Result<()> {
        // Reject an invalid manifest in full before sending its first chunk.
        if objects.is_empty() {
            return Err(Error::Other("Select objects to delete.".into()));
        }
        let mut keys = HashSet::new();
        for object in objects {
            if object.key.is_empty() || !keys.insert(&object.key) {
                return Err(Error::Other("Duplicate or empty deletion target.".into()));
            }
            etag(object.etag.as_deref())?;
        }
        let mut removed = 0;
        if !aws_batch {
            // An S3-compatible service may ignore the per-key ETag in an XML
            // batch. Recheck each object and also send an explicit If-Match.
            for object in objects {
                let key = &object.key;
                let expected = etag(object.etag.as_deref())?;
                let current = self.get_object_metadata(bucket, key).await?;
                if etag(current.etag.as_deref())? != expected {
                    return Err(Error::Other(format!(
                        "Removed {removed} objects. Stopped because {key} changed since review."
                    )));
                }
                self.client
                    .delete_object()
                    .bucket(bucket)
                    .key(key)
                    .if_match(format!("\"{expected}\""))
                    .send()
                    .await
                    .map_err(fmt_sdk_err)?;
                removed += 1;
                progress(removed);
            }
            return Ok(());
        }
        for chunk in objects.chunks(CHUNK) {
            let identifiers = chunk
                .iter()
                .map(|object| {
                    ObjectIdentifier::builder()
                        .key(&object.key)
                        .e_tag(etag(object.etag.as_deref())?)
                        .build()
                        .map_err(fmt_sdk_err)
                })
                .collect::<Result<Vec<_>>>()?;
            let delete = Delete::builder()
                .set_objects(Some(identifiers))
                .quiet(false)
                .build()
                .map_err(fmt_sdk_err)?;
            let response = self
                .client
                .delete_objects()
                .bucket(bucket)
                .delete(delete)
                .send()
                .await
                .map_err(fmt_sdk_err)?;

            // A 200 response may report partial success, including failed
            // ETag conditions. Never retry a failed key unconditionally.
            let acknowledged: HashSet<_> = response
                .deleted()
                .iter()
                .filter_map(|obj| obj.key())
                .collect();
            let confirmed = chunk
                .iter()
                .filter(|o| acknowledged.contains(o.key.as_str()))
                .count();
            removed += confirmed as u64;
            progress(removed);
            if let Some(first) = response.errors().first() {
                let reason = match first.code() {
                    Some("PreconditionFailed") => "changed since review",
                    Some(code) => code,
                    None => "unknown error",
                };
                return Err(Error::S3(format!(
                    "Removed {removed} of {} objects. Could not delete {} ({reason}). Refresh and review the remaining objects.",
                    objects.len(), first.key().unwrap_or("an object")
                )));
            }
            if confirmed != chunk.len() {
                return Err(Error::S3(format!(
                    "Storage confirmed {removed} deletions. Refresh before continuing."
                )));
            }
        }
        Ok(())
    }
}
