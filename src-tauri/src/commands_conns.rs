use tauri::State;

use crate::connections::{self, Connection, ConnectionInput};
use crate::error::{Error, Result};
use crate::state::AppState;

#[tauri::command]
pub async fn list_connections(state: State<'_, AppState>) -> Result<Vec<Connection>> {
    let guard = state.connections.lock().await;
    Ok(guard.values().map(|c| c.as_ref().clone()).collect())
}

#[tauri::command]
pub async fn add_connection(
    input: ConnectionInput,
    state: State<'_, AppState>,
) -> Result<Connection> {
    state.save_connection(None, input).await
}

#[tauri::command]
pub async fn update_connection(
    id: String,
    input: ConnectionInput,
    state: State<'_, AppState>,
) -> Result<Connection> {
    state.save_connection(Some(id), input).await
}

#[tauri::command]
pub async fn delete_connection(id: String, state: State<'_, AppState>) -> Result<()> {
    state.delete_connection(&id).await
}

#[tauri::command]
pub async fn test_connection(
    input: ConnectionInput,
    _state: State<'_, AppState>,
) -> Result<u32> {
    connections::validate_input(&input)?;

    let conn_like = crate::s3::ConnectionLike {
        provider: input.provider.clone(),
        endpoint: input.endpoint.clone(),
        region: input.region.clone(),
        access_key_id: input.access_key_id.clone(),
        secret_access_key: input.secret_access_key.clone(),
    };
    let client = crate::s3::S3Client::from_connection(&conn_like).await?;

    // If the user pinned the connection to specific buckets, don't call the
    // account-wide ListBuckets (which scoped tokens cannot do). Instead probe
    // each named bucket with a head/list and report success on the first one.
    if let Some(filter) = input.bucket_filter.as_ref() {
        let names = connections::parse_bucket_filter(filter);
        if !names.is_empty() {
            let mut last_err: Option<Error> = None;
            for name in &names {
                match client.list_objects(name, "", None).await {
                    Ok(_) => return Ok(names.len() as u32),
                    Err(e) => last_err = Some(humanize_s3_error(e, Some(name))),
                }
            }
            return Err(last_err.unwrap_or_else(|| Error::Other("no buckets to test".into())));
        }
    }

    match client.list_buckets().await {
        Ok(buckets) => Ok(buckets.len() as u32),
        Err(e) => Err(humanize_s3_error(e, None)),
    }
}

/// Wrap a raw S3 error with hints that help the user fix it.
fn humanize_s3_error(err: Error, bucket: Option<&str>) -> Error {
    let raw = err.to_string();
    let lower = raw.to_lowercase();

    let hint = if lower.contains("accessdenied")
        || lower.contains("not authorized")
        || lower.contains("forbidden")
    {
        Some(
            "Access denied. If your credentials are scoped to specific buckets, list those bucket names in the Buckets field — scoped tokens cannot call account-wide ListBuckets.",
        )
    } else if lower.contains("signaturedoesnotmatch") {
        Some("Signature mismatch. Double-check the Secret Access Key (and that it has not been pasted with extra whitespace).")
    } else if lower.contains("invalidaccesskeyid") || lower.contains("invalid access key") {
        Some("The Access Key ID was rejected by the provider. Re-check it.")
    } else if lower.contains("nosuchbucket") {
        match bucket {
            Some(b) => return Error::Other(format!("Bucket '{}' was not found at this endpoint.", b)),
            None => Some("Bucket not found."),
        }
    } else if lower.contains("dispatch failure")
        || lower.contains("connectorerror")
        || lower.contains("dns error")
        || lower.contains("connection refused")
        || lower.contains("timed out")
    {
        Some("Could not reach the S3 endpoint. Check the endpoint URL, your network, and (for R2) that you used the account endpoint.")
    } else {
        None
    };

    match hint {
        Some(h) => Error::Other(format!("{} — {}", raw, h)),
        None => err,
    }
}

#[cfg(test)]
mod tests {
    use super::humanize_s3_error;
    use crate::error::Error;

    #[test]
    fn humanizes_access_denied_with_bucket_filter_hint() {
        let err = Error::S3("AccessDenied: forbidden".into());
        let out = humanize_s3_error(err, None).to_string();
        assert!(out.contains("Access denied"));
        assert!(out.contains("Buckets field"));
    }

    #[test]
    fn humanizes_signature_mismatch() {
        let err = Error::S3("SignatureDoesNotMatch".into());
        let out = humanize_s3_error(err, None).to_string();
        assert!(out.contains("Signature mismatch"));
        assert!(out.contains("Secret Access Key"));
    }

    #[test]
    fn humanizes_missing_bucket_with_bucket_name() {
        let err = Error::S3("NoSuchBucket".into());
        let out = humanize_s3_error(err, Some("docs-prod")).to_string();
        assert!(out.contains("docs-prod"));
        assert!(out.contains("not found"));
    }

    #[test]
    fn leaves_unclassified_errors_unchanged() {
        let err = Error::S3("totally new provider failure".into());
        let out = humanize_s3_error(err, None);
        match out {
            Error::S3(msg) => assert_eq!(msg, "totally new provider failure"),
            other => panic!("expected S3 error passthrough, got: {}", other),
        }
    }
}

