use aws_sdk_s3::operation::abort_multipart_upload::builders::AbortMultipartUploadFluentBuilder;
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

use crate::error::{Error, Result};

mod deletion;
pub use deletion::ReviewedObject;

mod relocation;
pub use relocation::{CopyDestination, MoveSummary, ObjectTransfer, PendingCleanup, TransferMode};

/// Classify a single S3 Contents entry against the listing prefix.
///
/// Returns `(is_folder_placeholder, skip)`:
/// - `skip = true` for empty keys and for the listing-prefix placeholder
///   itself (the empty 0-byte object many tools create to represent a folder
///   that contains no other keys).
/// - `is_folder_placeholder = true` when the key ends with `/` and isn't the
///   listing prefix itself. R2 returns these in Contents instead of (or in
///   addition to) CommonPrefixes; the listing code promotes them into the
///   `folders` vector so they aren't rendered as oddly-named files.
fn classify_listing_entry(key: &str, prefix: &str) -> (bool, bool) {
    if key.is_empty() || key == prefix {
        return (false, true);
    }
    (key.ends_with('/'), false)
}

/// Format an AWS SDK error including its source chain so the user sees the
/// underlying cause (e.g. SignatureDoesNotMatch, NoSuchBucket, hyper/timeout)
/// instead of the generic "service error".
fn fmt_sdk_err<E: std::error::Error + 'static>(e: E) -> Error {
    let mut out = e.to_string();
    let mut src: Option<&(dyn std::error::Error + 'static)> = e.source();
    while let Some(s) = src {
        let msg = s.to_string();
        if !out.contains(&msg) {
            out.push_str(": ");
            out.push_str(&msg);
        }
        src = s.source();
    }
    Error::S3(out)
}

// ---------------------------------------------------------------------------
// ConnectionLike — decoupled connection descriptor used by S3Client
// ---------------------------------------------------------------------------

/// Plain data struct carrying the fields S3Client needs.
/// Commands build this from `crate::connections::Connection` via `From`.
#[derive(Debug, Clone)]
pub struct ConnectionLike {
    pub provider: String,
    pub endpoint: Option<String>,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
}

impl From<&crate::connections::Connection> for ConnectionLike {
    fn from(c: &crate::connections::Connection) -> Self {
        ConnectionLike {
            provider: c.provider.clone(),
            endpoint: c.endpoint.clone(),
            region: c.region.clone(),
            access_key_id: c.access_key_id.clone(),
            secret_access_key: c.secret_access_key.clone(),
        }
    }
}

// ---------------------------------------------------------------------------
// Return types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ObjectMetadata {
    // Keep the entire snapshot so header edits can detect metadata-only changes.
    pub version_id: Option<String>,
    pub expires: Option<String>,
    pub redirect: Option<String>,
    pub content_type: Option<String>,
    pub cache_control: Option<String>,
    pub content_disposition: Option<String>,
    pub content_encoding: Option<String>,
    pub content_language: Option<String>,
    pub metadata: std::collections::HashMap<String, String>,
    pub size: i64,
    #[serde(default, with = "time::serde::rfc3339::option")]
    pub last_modified: Option<OffsetDateTime>,
    pub etag: Option<String>,
}

impl ObjectMetadata {
    fn expires_date(&self) -> Result<Option<aws_smithy_types::DateTime>> {
        use aws_smithy_types::{date_time::Format, DateTime};
        self.expires
            .as_deref()
            .map(|value| DateTime::from_str(value, Format::HttpDate))
            .transpose()
            .map_err(|_| Error::S3("Cannot preserve the source Expires header".into()))
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct BucketInfo {
    pub name: String,
    #[serde(default, with = "time::serde::rfc3339::option")]
    pub creation_date: Option<OffsetDateTime>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ObjectInfo {
    /// Full S3 key (includes prefix).
    pub key: String,
    pub size: i64,
    #[serde(default, with = "time::serde::rfc3339::option")]
    pub last_modified: Option<OffsetDateTime>,
    pub etag: Option<String>,
    /// e.g. STANDARD, INTELLIGENT_TIERING, GLACIER, ...
    pub storage_class: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ObjectPreview {
    /// Content type returned by the storage provider.
    pub content_type: Option<String>,
    /// Total object size.
    pub size: i64,
    /// True if the returned bytes are the entire object.
    pub complete: bool,
    /// Base64-encoded body slice (always base64 so the JSON IPC bridge stays
    /// safe for binary data).
    pub body_b64: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ListPage {
    /// Full folder prefixes, including the requested parent.
    pub folders: Vec<String>,
    pub files: Vec<ObjectInfo>,
    pub next_continuation_token: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SearchPage {
    pub files: Vec<ObjectInfo>,
    pub scanned: usize,
    pub next_continuation_token: Option<String>,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn next_listing_token(
    page: &aws_sdk_s3::operation::list_objects_v2::ListObjectsV2Output,
    previous: Option<&str>,
) -> Result<Option<String>> {
    if !page.is_truncated().unwrap_or(false) {
        return Ok(None);
    }
    let next = page
        .next_continuation_token()
        .filter(|t| !t.is_empty() && Some(*t) != previous)
        .ok_or_else(|| {
            Error::S3("Incomplete listing, missing or repeated continuation token".into())
        })?;
    Ok(Some(next.to_owned()))
}

impl ObjectInfo {
    fn from_listing(obj: &aws_sdk_s3::types::Object, prefix: &str) -> Result<Self> {
        let key = obj
            .key()
            .filter(|key| !key.is_empty() && key.starts_with(prefix))
            .ok_or_else(|| Error::S3("Unexpected object outside the requested prefix".into()))?;
        Ok(Self {
            key: key.to_owned(),
            size: obj.size().unwrap_or(0),
            last_modified: obj.last_modified().and_then(aws_timestamp),
            etag: obj.e_tag().map(|s| s.trim_matches('"').to_owned()),
            storage_class: obj.storage_class().map(|sc| sc.as_str().to_owned()),
        })
    }
}

fn etag(value: Option<&str>) -> Result<&str> {
    value
        .map(|s| s.trim_matches('"'))
        .filter(|s| !s.trim().is_empty() && s.trim() != "*" && !s.contains(['"', '\r', '\n']))
        .ok_or_else(|| Error::S3("Cannot verify the object without an ETag".into()))
}

fn aws_timestamp(dt: &aws_smithy_types::DateTime) -> Option<OffsetDateTime> {
    OffsetDateTime::from_unix_timestamp_nanos(dt.as_nanos()).ok()
}

/// Percent-encode a path key, preserving "/" as segment separator.
fn percent_encode_key(key: &str) -> String {
    key.split('/')
        .map(|seg| {
            seg.bytes()
                .map(|b| match b {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                        (b as char).to_string()
                    }
                    other => format!("%{:02X}", other),
                })
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("/")
}

// ---------------------------------------------------------------------------
// S3Client
// ---------------------------------------------------------------------------

pub struct S3Client {
    client: aws_sdk_s3::Client,
}

// CopyObject is limited to 5 GB. Multipart uploads allow 10,000 parts
// of up to 5 GiB each. Keep the usual 8 MiB parts for smaller uploads.
const COPY_LIMIT: u64 = 5_000_000_000;

/// Identity returned by the write itself, before the destination is read back.
#[derive(Debug)]
pub struct WriteReceipt {
    etag: Option<String>,
    version_id: Option<String>,
}

fn upload_part_size(bytes: u64) -> Result<u64> {
    let part_size = (8 * 1024 * 1024).max(bytes.div_ceil(10_000));
    if part_size > 5 * 1024 * 1024 * 1024 {
        return Err(Error::Other(
            "File exceeds the S3 multipart upload limit.".into(),
        ));
    }
    Ok(part_size)
}

// Tokio cancellation drops the transfer future without running its error path.
// Keep cleanup armed until CompleteMultipartUpload succeeds.
struct PendingUpload {
    id: String,
    abort_request: Option<AbortMultipartUploadFluentBuilder>,
}

impl PendingUpload {
    fn start_abort(&mut self) -> Option<tokio::task::JoinHandle<()>> {
        let request = self.abort_request.take()?;
        Some(tokio::spawn(async move {
            if let Err(err) = request.send().await {
                log::warn!("Could not abort unfinished multipart upload: {err}");
            }
        }))
    }
}

impl Drop for PendingUpload {
    fn drop(&mut self) {
        // Dropping the handle detaches the cleanup task from its cancelled parent.
        drop(self.start_abort());
    }
}

impl S3Client {
    pub async fn from_connection(conn: &ConnectionLike) -> Result<Self> {
        use aws_config::BehaviorVersion;
        use aws_credential_types::Credentials;
        use aws_sdk_s3::config::Region;

        if conn.access_key_id.trim().is_empty() || conn.secret_access_key.trim().is_empty() {
            return Err(Error::Keyring(
                "missing stored secret for this connection; open Edit Connection, enter the Secret Access Key, and save it again".into(),
            ));
        }

        let region = if conn.provider == "r2" {
            "auto".to_string()
        } else {
            conn.region.trim().to_string()
        };

        let creds = Credentials::new(
            conn.access_key_id.trim().to_string(),
            conn.secret_access_key.trim().to_string(),
            None,
            None,
            "bucketdock",
        );

        let mut loader = aws_config::defaults(BehaviorVersion::latest())
            .region(Region::new(region))
            .credentials_provider(creds);

        if let Some(ep) = &conn.endpoint {
            // Keep the slash separating the endpoint path from the bucket name.
            loader = loader.endpoint_url(ep);
        }

        let sdk_config = loader.load().await;

        let s3_config = aws_sdk_s3::config::Builder::from(&sdk_config)
            // R2 connections are configured with the account endpoint
            // (https://<account>.r2.cloudflarestorage.com). Keep bucket names
            // in the request path so scoped tokens and account-endpoint signing
            // stay aligned.
            .force_path_style(
                conn.provider == "custom" || conn.provider == "r2" || conn.provider == "hetzner",
            )
            .build();

        Ok(S3Client {
            client: aws_sdk_s3::Client::from_conf(s3_config),
        })
    }

    // -----------------------------------------------------------------------
    // Bucket operations
    // -----------------------------------------------------------------------

    pub async fn list_buckets(&self) -> Result<Vec<BucketInfo>> {
        let resp = self
            .client
            .list_buckets()
            .send()
            .await
            .map_err(fmt_sdk_err)?;

        let buckets = resp
            .buckets()
            .iter()
            .map(|b| BucketInfo {
                name: b.name().unwrap_or("").to_string(),
                creation_date: b.creation_date().and_then(aws_timestamp),
            })
            .collect();

        Ok(buckets)
    }

    // -----------------------------------------------------------------------
    // Object listing
    // -----------------------------------------------------------------------

    pub async fn list_objects(
        &self,
        bucket: &str,
        prefix: &str,
        continuation_token: Option<String>,
    ) -> Result<ListPage> {
        let resp = self
            .client
            .list_objects_v2()
            .bucket(bucket)
            .prefix(prefix)
            .delimiter("/")
            .set_continuation_token(continuation_token.clone())
            .send()
            .await
            .map_err(fmt_sdk_err)?;

        // Folders: keep the FULL key (including the request prefix). The
        // frontend uses `key.slice(prefix.length)` for display and treats
        // these as full S3 keys (same convention as files), so returning
        // the absolute prefix avoids name truncation when navigating into
        // subfolders.
        let mut folders: Vec<String> = resp
            .common_prefixes()
            .iter()
            .filter_map(|cp| cp.prefix())
            .filter(|folder| *folder != prefix)
            .map(|s| s.to_string())
            .collect();
        if folders
            .iter()
            .any(|key| !key.starts_with(prefix) || !key.ends_with('/'))
        {
            return Err(Error::S3(
                "Unexpected folder outside the requested prefix".into(),
            ));
        }

        // Files — keep full key; filter out the listing prefix placeholder.
        // Some S3 implementations (notably Cloudflare R2) return explicit
        // "folder/" placeholder objects in Contents *instead of* (or in
        // addition to) CommonPrefixes. Promote those into `folders` so the
        // UI surfaces freshly-created folders consistently across providers.
        let mut files = Vec::new();
        for obj in resp.contents() {
            let Some(key) = obj.key() else { continue };
            let (is_folder, skip) = classify_listing_entry(key, prefix);
            if skip {
                continue;
            }
            let item = ObjectInfo::from_listing(obj, prefix)?;
            if is_folder {
                if !folders.contains(&item.key) {
                    folders.push(item.key);
                }
            } else {
                files.push(item);
            }
        }

        let next_continuation_token = next_listing_token(&resp, continuation_token.as_deref())?;
        Ok(ListPage {
            folders,
            files,
            next_continuation_token,
        })
    }

    // -----------------------------------------------------------------------
    // Download
    // -----------------------------------------------------------------------

    pub async fn download_with_progress(
        &self,
        bucket: &str,
        key: &str,
        destination: crate::downloads::Download,
        progress: impl FnMut(u64, u64) + Send,
    ) -> Result<(u64, Option<String>)> {
        let resp = self
            .client
            .get_object()
            .bucket(bucket)
            .key(key)
            .send()
            .await
            .map_err(fmt_sdk_err)?;
        // A range response reports the size of the fragment as Content-Length.
        // We requested the entire file and cannot publish a fragment.
        if resp.content_range().is_some() {
            return Err(Error::S3("Storage returned only part of the file.".into()));
        }
        let expected = match resp.content_length().and_then(|n| u64::try_from(n).ok()) {
            Some(size) => size,
            None => {
                // A chunked response has no length. Use a HEAD only if its
                // identity matches the exact body we are about to publish.
                let current = self.get_object_metadata(bucket, key).await?;
                if etag(current.etag.as_deref())? != etag(resp.e_tag())? {
                    return Err(Error::S3("Source changed during download.".into()));
                }
                current.size as u64
            }
        };
        destination.write(resp.body, expected, progress).await
    }

    // -----------------------------------------------------------------------
    // Folder / rename
    // -----------------------------------------------------------------------

    pub async fn create_folder(&self, bucket: &str, prefix: &str) -> Result<()> {
        use aws_sdk_s3::primitives::ByteStream;

        let key = if prefix.ends_with('/') {
            prefix.to_string()
        } else {
            format!("{}/", prefix)
        };

        self.client
            .put_object()
            .bucket(bucket)
            .key(&key)
            .if_none_match("*")
            .body(ByteStream::from_static(b""))
            .send()
            .await
            .map_err(fmt_sdk_err)?;

        Ok(())
    }

    // -----------------------------------------------------------------------
    // Recursive listing (no delimiter)
    // -----------------------------------------------------------------------

    async fn list_key_page(
        &self,
        bucket: &str,
        prefix: &str,
        continuation_token: Option<String>,
    ) -> Result<(Vec<ObjectInfo>, Option<String>)> {
        let resp = self
            .client
            .list_objects_v2()
            .bucket(bucket)
            .prefix(prefix)
            .set_continuation_token(continuation_token.clone())
            .send()
            .await
            .map_err(fmt_sdk_err)?;
        let next = next_listing_token(&resp, continuation_token.as_deref())?;
        let files = resp
            .contents()
            .iter()
            .map(|obj| ObjectInfo::from_listing(obj, prefix))
            .collect::<Result<_>>()?;
        Ok((files, next))
    }

    /// Return one page even when nothing matched, so the browser can show
    /// progress and stop before issuing another LIST request.
    pub async fn search_objects(
        &self,
        bucket: &str,
        prefix: &str,
        query: &str,
        continuation_token: Option<String>,
    ) -> Result<SearchPage> {
        let query = query.trim().to_lowercase();
        if query.is_empty() {
            return Err(Error::Other("Enter a search term.".into()));
        }
        let (mut files, next_continuation_token) = self
            .list_key_page(bucket, prefix, continuation_token)
            .await?;
        let scanned = files.len();
        files.retain(|file| {
            !file.key.ends_with('/') && file.key[prefix.len()..].to_lowercase().contains(&query)
        });
        Ok(SearchPage {
            files,
            scanned,
            next_continuation_token,
        })
    }

    pub async fn list_all_keys(&self, bucket: &str, prefix: &str) -> Result<Vec<ObjectInfo>> {
        let mut all = Vec::new();
        let mut continuation_token = None;
        let mut seen = std::collections::HashSet::new();
        loop {
            let (page, next) = self
                .list_key_page(bucket, prefix, continuation_token)
                .await?;
            all.extend(page);

            // Recursive operations run unattended, so stop even for a cycle
            // of multiple distinct cursors. Never return a partial manifest.
            let Some(next) = next else { break };
            if !seen.insert(next.clone()) {
                return Err(Error::S3(
                    "Repeated continuation token in folder listing".into(),
                ));
            }
            continuation_token = Some(next);
        }
        Ok(all)
    }

    // -----------------------------------------------------------------------
    // Presigned URLs
    // -----------------------------------------------------------------------

    pub async fn presign_get(&self, bucket: &str, key: &str, expires_secs: u64) -> Result<String> {
        use aws_sdk_s3::presigning::PresigningConfig;
        use std::time::Duration;

        if !(1..=604_800).contains(&expires_secs) {
            return Err(Error::Other(
                "Link lifetime must be between 1 second and 7 days.".into(),
            ));
        }
        let config = PresigningConfig::builder()
            .expires_in(Duration::from_secs(expires_secs))
            .build()
            .map_err(fmt_sdk_err)?;

        let presigned = self
            .client
            .get_object()
            .bucket(bucket)
            .key(key)
            .presigned(config)
            .await
            .map_err(fmt_sdk_err)?;

        Ok(presigned.uri().to_string())
    }

    // -----------------------------------------------------------------------
    // Object metadata (head + copy-replace)
    // -----------------------------------------------------------------------

    pub async fn get_object_metadata(&self, bucket: &str, key: &str) -> Result<ObjectMetadata> {
        let resp = self
            .client
            .head_object()
            .bucket(bucket)
            .key(key)
            .send()
            .await
            .map_err(fmt_sdk_err)?;

        if resp.missing_meta().unwrap_or(0) > 0 {
            return Err(Error::S3(format!(
                "Storage omitted metadata for {key}. Cannot verify the full object."
            )));
        }
        Ok(ObjectMetadata {
            version_id: resp.version_id().map(str::to_owned),
            expires: resp.expires_string().map(str::to_owned),
            redirect: resp.website_redirect_location().map(str::to_owned),
            content_type: resp.content_type().map(|s| s.to_string()),
            cache_control: resp.cache_control().map(|s| s.to_string()),
            content_disposition: resp.content_disposition().map(|s| s.to_string()),
            content_encoding: resp.content_encoding().map(|s| s.to_string()),
            content_language: resp.content_language().map(|s| s.to_string()),
            metadata: resp
                .metadata()
                .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                .unwrap_or_default(),
            size: resp
                .content_length()
                .filter(|n| *n >= 0)
                .ok_or_else(|| Error::S3("Missing or invalid object size".into()))?,
            last_modified: resp.last_modified().and_then(aws_timestamp),
            etag: resp.e_tag().map(|s| s.trim_matches('"').to_string()),
        })
    }

    /// Lightweight HEAD that only returns Content-Type. Used by the object
    /// browser to populate the Type column with what S3 actually stores
    /// (instead of guessing from the file extension or showing the
    /// `application/octet-stream` default for every file).
    pub async fn head_content_type(&self, bucket: &str, key: &str) -> Result<Option<String>> {
        let resp = self
            .client
            .head_object()
            .bucket(bucket)
            .key(key)
            .send()
            .await
            .map_err(fmt_sdk_err)?;
        Ok(resp.content_type().map(|s| s.to_string()))
    }

    pub async fn update_object_metadata(
        &self,
        bucket: &str,
        key: &str,
        original: &ObjectMetadata,
        edited: &ObjectMetadata,
    ) -> Result<()> {
        use aws_sdk_s3::types::MetadataDirective;

        if original.size > COPY_LIMIT as i64 {
            return Err(Error::Other(
                "Editing headers is only supported for objects up to 5 GB.".into(),
            ));
        }

        // A metadata edit replaces all headers in a self-copy. An ETag alone
        // does not detect another editor changing only the headers.
        let tag = etag(original.etag.as_deref())?;
        let current = self.get_object_metadata(bucket, key).await?;
        if &current != original {
            return Err(Error::Other(
                "The object changed. Reopen the editor to review its latest headers.".into(),
            ));
        }

        self.client
            .copy_object()
            .bucket(bucket)
            .key(key)
            .copy_source(format!("{bucket}/{}", percent_encode_key(key)))
            .copy_source_if_match(format!("\"{tag}\""))
            .if_match(format!("\"{tag}\""))
            .metadata_directive(MetadataDirective::Replace)
            .set_expires(current.expires_date()?)
            .set_website_redirect_location(current.redirect)
            .set_content_type(edited.content_type.clone())
            .set_cache_control(edited.cache_control.clone())
            .set_content_disposition(edited.content_disposition.clone())
            .set_content_encoding(edited.content_encoding.clone())
            .set_content_language(edited.content_language.clone())
            .set_metadata(Some(edited.metadata.clone()))
            .send()
            .await
            .map_err(fmt_sdk_err)?;

        Ok(())
    }

    // -----------------------------------------------------------------------
    // Streaming upload with progress (multipart for large files)
    // -----------------------------------------------------------------------

    /// Uploads and relocations only create new objects. Return the write
    /// receipt so a move can verify the destination before removing its source.
    pub async fn upload_file_with_progress<F>(
        &self,
        bucket: &str,
        key: &str,
        local_path: &str,
        source: Option<&ObjectMetadata>,
        mut on_progress: F,
    ) -> Result<(u64, WriteReceipt)>
    where
        F: FnMut(u64) + Send,
    {
        use aws_sdk_s3::primitives::{ByteStream, Length};
        use aws_sdk_s3::types::{CompletedMultipartUpload, CompletedPart};
        use std::os::unix::fs::MetadataExt;

        // Relocations already preflight the full manifest. Check local uploads
        // too, since some compatible providers ignore conditional writes.
        if source.is_none() && self.object_exists(bucket, key).await? {
            return Err(Error::Other(format!(
                "“{key}” already exists. Rename the file before uploading."
            )));
        }
        let original = tokio::fs::metadata(local_path).await?;
        if !original.is_file() {
            return Err(Error::Other("Select a regular file to upload.".into()));
        }
        let size = original.len();
        let part_size = upload_part_size(size)?;
        let expires = match source {
            Some(metadata) => metadata.expires_date()?,
            None => None,
        };
        if size <= part_size {
            let body = ByteStream::read_from()
                .path(local_path)
                .length(Length::Exact(size))
                .build()
                .await
                .map_err(fmt_sdk_err)?;
            let response = self
                .client
                .put_object()
                .bucket(bucket)
                .key(key)
                .if_none_match("*")
                .set_content_type(source.and_then(|m| m.content_type.clone()))
                .set_expires(expires)
                .set_website_redirect_location(source.and_then(|m| m.redirect.clone()))
                .set_cache_control(source.and_then(|m| m.cache_control.clone()))
                .set_content_disposition(source.and_then(|m| m.content_disposition.clone()))
                .set_content_encoding(source.and_then(|m| m.content_encoding.clone()))
                .set_content_language(source.and_then(|m| m.content_language.clone()))
                .set_metadata(source.map(|m| m.metadata.clone()))
                .body(body)
                .send()
                .await
                .map_err(fmt_sdk_err)?;
            on_progress(size);
            let receipt = WriteReceipt {
                etag: response.e_tag,
                version_id: response.version_id,
            };
            return Ok((size, receipt));
        }

        let create = self
            .client
            .create_multipart_upload()
            .bucket(bucket)
            .key(key)
            .set_content_type(source.and_then(|m| m.content_type.clone()))
            .set_expires(expires)
            .set_website_redirect_location(source.and_then(|m| m.redirect.clone()))
            .set_cache_control(source.and_then(|m| m.cache_control.clone()))
            .set_content_disposition(source.and_then(|m| m.content_disposition.clone()))
            .set_content_encoding(source.and_then(|m| m.content_encoding.clone()))
            .set_content_language(source.and_then(|m| m.content_language.clone()))
            .set_metadata(source.map(|m| m.metadata.clone()));
        let abort = self.client.abort_multipart_upload().bucket(bucket).key(key);
        // Keep listening for the upload ID even when cancelled during initiation.
        // An unclaimed task result drops the guard and aborts the new upload.
        let mut upload = tokio::spawn(async move {
            let response = create.send().await.map_err(fmt_sdk_err)?;
            let id = response
                .upload_id()
                .filter(|id| !id.is_empty())
                .ok_or_else(|| Error::S3("Missing upload ID".into()))?;
            Ok::<_, Error>(PendingUpload {
                id: id.into(),
                abort_request: Some(abort.upload_id(id)),
            })
        })
        .await
        .map_err(|e| Error::Other(e.to_string()))??;

        let result = async {
            let mut completed = Vec::new();
            let mut loaded = 0;
            loop {
                // Path-backed ranges allow SDK retries. Recheck the file before
                // each range and before publishing the completed upload.
                let now = tokio::fs::metadata(local_path).await?;
                if now.len() != size
                    || now.dev() != original.dev()
                    || now.ino() != original.ino()
                    || now.ctime() != original.ctime()
                    || now.ctime_nsec() != original.ctime_nsec()
                {
                    return Err(Error::Other("File changed during upload.".into()));
                }
                if loaded == size {
                    break;
                }
                let length = part_size.min(size - loaded);
                let body = ByteStream::read_from()
                    .path(local_path)
                    .offset(loaded)
                    .length(Length::Exact(length))
                    .buffer_size(64 * 1024)
                    .build()
                    .await
                    .map_err(fmt_sdk_err)?;
                let part_number = completed.len() as i32 + 1;
                let resp = self
                    .client
                    .upload_part()
                    .bucket(bucket)
                    .key(key)
                    .upload_id(&upload.id)
                    .part_number(part_number)
                    .body(body)
                    .send()
                    .await
                    .map_err(fmt_sdk_err)?;
                let tag = resp
                    .e_tag()
                    .ok_or_else(|| Error::S3("Missing part ETag".into()))?;
                completed.push(
                    CompletedPart::builder()
                        .e_tag(tag)
                        .part_number(part_number)
                        .build(),
                );
                loaded += length;
                on_progress(loaded);
            }

            let parts = CompletedMultipartUpload::builder()
                .set_parts(Some(completed))
                .build();
            let response = self
                .client
                .complete_multipart_upload()
                .bucket(bucket)
                .key(key)
                .upload_id(&upload.id)
                .if_none_match("*")
                .multipart_upload(parts)
                .send()
                .await
                .map_err(fmt_sdk_err)?;
            let receipt = WriteReceipt {
                etag: response.e_tag,
                version_id: response.version_id,
            };
            Ok((size, receipt))
        }
        .await;
        if result.is_ok() {
            upload.abort_request = None;
        } else if let Some(cleanup) = upload.start_abort() {
            let _ = cleanup.await;
        }
        result
    }

    // -----------------------------------------------------------------------
    // Preview — read up to `max_bytes` from an object
    // -----------------------------------------------------------------------

    pub async fn read_object_preview(
        &self,
        bucket: &str,
        key: &str,
        max_bytes: u64,
    ) -> Result<ObjectPreview> {
        use base64::Engine;

        let head = self
            .client
            .head_object()
            .bucket(bucket)
            .key(key)
            .send()
            .await
            .map_err(fmt_sdk_err)?;
        let total = head
            .content_length()
            .filter(|n| *n >= 0)
            .ok_or_else(|| Error::S3("Missing preview length.".into()))?;
        let content_type = head.content_type().map(str::to_owned);
        const TEXT_LIMIT: u64 = 4 * 1024 * 1024;
        const MEDIA_LIMIT: u64 = 32 * 1024 * 1024;
        // A text file may have no extension. Its first few MiB are useful,
        // whereas a partial image, movie or PDF cannot be rendered reliably.
        let mime = head.content_type().unwrap_or_default().to_ascii_lowercase();
        let text = mime.starts_with("text/") || mime.starts_with("application/json");
        let limit = max_bytes.min(if text { TEXT_LIMIT } else { MEDIA_LIMIT });
        let mut bytes = Vec::new();
        let skip = limit > TEXT_LIMIT && total as u64 > limit;
        let wanted = limit.min(total as u64) as usize;
        if wanted > 0 && !skip {
            let mut request = self
                .client
                .get_object()
                .bucket(bucket)
                .key(key)
                .range(format!("bytes=0-{}", wanted - 1));
            if let Some(tag) = head.e_tag() {
                request = request.if_match(tag);
            }
            let response = request.send().await.map_err(fmt_sdk_err)?;
            if head.version_id() != response.version_id()
                || head
                    .e_tag()
                    .zip(response.e_tag())
                    .is_some_and(|(a, b)| a != b)
            {
                return Err(Error::S3(
                    "The file changed while loading its preview.".into(),
                ));
            }
            let mut body = response.body;
            // Compatible providers can ignore Range. Never collect an unbounded body.
            while let Some(chunk) = body.next().await {
                let chunk = chunk.map_err(fmt_sdk_err)?;
                let take = chunk.len().min(wanted - bytes.len());
                bytes.extend_from_slice(&chunk[..take]);
                if bytes.len() == wanted {
                    break;
                }
            }
            if bytes.len() != wanted {
                return Err(Error::S3(
                    "Preview ended before the requested range.".into(),
                ));
            }
        }
        let complete = bytes.len() as i64 == total;
        let body_b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);

        Ok(ObjectPreview {
            content_type,
            size: total,
            complete,
            body_b64,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn list_objects_preserves_endpoint_path_separator() {
        for (endpoint, expected_path) in [
            ("https://example.com/dam/s3/", "/dam/s3/Default/"),
            ("https://example.com/", "/Default/"),
            ("https://example.com", "/Default/"),
        ] {
            let s3 = S3Client::from_connection(&ConnectionLike {
                provider: "custom".into(),
                endpoint: Some(endpoint.into()),
                region: "us-east-1".into(),
                access_key_id: "test-access-key".into(),
                secret_access_key: "test-secret-key".into(),
            })
            .await
            .unwrap();
            let captured_uri = std::sync::Arc::new(std::sync::Mutex::new(None));
            let request_uri = captured_uri.clone();

            // Capture the URL without sending the request.
            let result = s3
                .client
                .list_objects_v2()
                .bucket("Default")
                .prefix("")
                .delimiter("/")
                .customize()
                .map_request(move |request| {
                    *request_uri.lock().unwrap() = Some(request.uri().to_string());
                    Err(std::io::Error::other("request captured"))
                })
                .send()
                .await;

            assert!(result.is_err());
            let uri = captured_uri.lock().unwrap().clone().unwrap();
            let url = url::Url::parse(&uri).unwrap();
            assert_eq!(url.path(), expected_path, "endpoint: {endpoint}");
        }
    }

    #[derive(Debug, thiserror::Error)]
    #[error("inner-cause")]
    struct InnerCause;

    #[derive(Debug, thiserror::Error)]
    #[error("outer-layer")]
    struct OuterCause {
        #[source]
        source: InnerCause,
    }

    #[derive(Debug, thiserror::Error)]
    #[error("same-message")]
    struct DuplicateOuter {
        #[source]
        source: DuplicateInner,
    }

    #[derive(Debug, thiserror::Error)]
    #[error("same-message")]
    struct DuplicateInner;

    #[test]
    fn percent_encode_preserves_slash() {
        assert_eq!(percent_encode_key("a/b/c"), "a/b/c");
    }

    #[test]
    fn percent_encode_escapes_unreserved() {
        // Spaces must become %20, not '+', and "?" must be escaped so the
        // copy-source header is parsed as a single key, not a query.
        assert_eq!(percent_encode_key("foo bar"), "foo%20bar");
        assert_eq!(percent_encode_key("a?b#c"), "a%3Fb%23c");
        assert_eq!(percent_encode_key("ümlaut"), "%C3%BCmlaut");
    }

    #[test]
    fn percent_encode_keeps_unreserved_chars() {
        // Per RFC 3986: A-Z a-z 0-9 - _ . ~ are kept verbatim.
        assert_eq!(
            percent_encode_key("Hello-World_2025.tar~bak"),
            "Hello-World_2025.tar~bak"
        );
    }

    use super::relocation::validate_rename_prefix;

    #[test]
    fn rename_prefix_requires_trailing_slash() {
        assert!(validate_rename_prefix("a", "b/").is_err());
        assert!(validate_rename_prefix("a/", "b").is_err());
        validate_rename_prefix("a/", "b/").unwrap();
    }

    #[test]
    fn rename_prefix_rejects_self_nest() {
        // Moving "a/" into "a/b/" would create infinite recursion.
        let err = validate_rename_prefix("a/", "a/b/").unwrap_err();
        assert!(err.to_string().contains("itself"));
    }

    #[test]
    fn rename_prefix_allows_sibling_move() {
        validate_rename_prefix("a/", "b/").unwrap();
        validate_rename_prefix("parent/a/", "parent/b/").unwrap();
    }

    #[test]
    fn classify_listing_entry_skips_placeholder_for_current_prefix() {
        // The 0-byte "photos/" object inside `prefix = "photos/"` is the
        // listing prefix itself and must not be rendered.
        assert_eq!(classify_listing_entry("photos/", "photos/"), (false, true));
        assert_eq!(classify_listing_entry("", ""), (false, true));
    }

    #[test]
    fn classify_listing_entry_promotes_folder_placeholders() {
        // R2 returns "newfolder/" in Contents when only the placeholder
        // exists; we want those in the folder list, not the file list.
        assert_eq!(
            classify_listing_entry("photos/newfolder/", "photos/"),
            (true, false),
        );
        assert_eq!(classify_listing_entry("newfolder/", ""), (true, false),);
    }

    #[test]
    fn classify_listing_entry_keeps_regular_files() {
        assert_eq!(
            classify_listing_entry("photos/a.jpg", "photos/"),
            (false, false)
        );
        assert_eq!(classify_listing_entry("readme.md", ""), (false, false));
    }

    #[test]
    fn fmt_sdk_err_includes_source_chain_messages() {
        let err = fmt_sdk_err(OuterCause { source: InnerCause }).to_string();
        assert!(err.contains("outer-layer"));
        assert!(err.contains("inner-cause"));
    }

    #[test]
    fn fmt_sdk_err_deduplicates_repeated_messages() {
        let err = fmt_sdk_err(DuplicateOuter {
            source: DuplicateInner,
        })
        .to_string();
        assert_eq!(err.matches("same-message").count(), 1);
    }

    #[test]
    fn bucket_dates_serialize_as_utc_strings_or_null() {
        let mut bucket = BucketInfo {
            name: "test".into(),
            creation_date: None,
        };
        assert!(serde_json::to_value(&bucket).unwrap()["creation_date"].is_null());

        for (nanos, expected) in [
            (0, "2025-01-01T00:00:00Z"),
            (123_456_789, "2025-01-01T00:00:00.123456789Z"),
        ] {
            let dt = aws_smithy_types::DateTime::from_secs_and_nanos(1_735_689_600, nanos);
            bucket.creation_date = aws_timestamp(&dt);
            assert_eq!(
                serde_json::to_value(&bucket).unwrap()["creation_date"],
                expected
            );
        }
    }
}
