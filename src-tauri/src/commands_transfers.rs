use serde::Serialize;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::error::{Error, Result};
use crate::s3::{
    ConnectionLike, CopyDestination, MoveSummary, ObjectTransfer, ReviewedObject, S3Client,
    TransferMode,
};
use crate::state::AppState;

const TRANSFER_EVENT: &str = "transfer://progress";

// Local uploads and cross-bucket copies both allocate multipart buffers.
// Limit them together, even when an entire folder is queued at once.
static UPLOAD_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

#[derive(Clone, Serialize)]
struct TransferProgress<'a> {
    id: &'a str,
    status: &'a str,
    loaded: u64,
    total: u64,
    error: Option<String>,
}

fn emit(app: &AppHandle, id: &str, status: &str, loaded: u64, total: u64, error: Option<String>) {
    let _ = app.emit(
        TRANSFER_EVENT,
        TransferProgress {
            id,
            status,
            loaded,
            total,
            error,
        },
    );
}

/// Run an async operation as a cancellable task, registering its abort handle
/// in `AppState::transfers` keyed by `transfer_id` so `cancel_transfer` can
/// abort it. Always emits a final event (done / error / cancelled).
async fn run_tracked<F, Fut>(
    app: AppHandle,
    state: &AppState,
    transfer_id: String,
    total_hint: u64,
    f: F,
) -> Result<()>
where
    F: FnOnce(AppHandle, String, Arc<MoveSummary>) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = Result<u64>> + Send + 'static,
{
    let app_for_task = app.clone();
    let id_for_task = transfer_id.clone();
    let summary = Arc::new(MoveSummary::default());
    let task_summary = summary.clone();
    let handle = {
        let mut transfers = state.transfers.lock().await;
        if transfers.contains_key(&transfer_id) {
            return Err(Error::Other("Transfer already running".into()));
        }
        let handle = tokio::spawn(async move {
            emit(&app_for_task, &id_for_task, "running", 0, total_hint, None);
            f(app_for_task, id_for_task, task_summary).await
        });
        transfers.insert(transfer_id.clone(), handle.abort_handle());
        handle
    };

    let res = handle.await;
    state.transfers.lock().await.remove(&transfer_id);

    match res {
        Ok(Ok(loaded)) => {
            emit(
                &app,
                &transfer_id,
                "done",
                loaded,
                loaded.max(total_hint),
                None,
            );
            Ok(())
        }
        Ok(Err(e)) => {
            let msg = e.to_string();
            emit(
                &app,
                &transfer_id,
                "failed",
                0,
                total_hint,
                Some(msg.clone()),
            );
            Err(e)
        }
        Err(join_err) if join_err.is_cancelled() => {
            emit(
                &app,
                &transfer_id,
                "cancelled",
                0,
                total_hint,
                summary.interrupted(),
            );
            Ok(())
        }
        Err(e) => {
            let msg = e.to_string();
            emit(
                &app,
                &transfer_id,
                "failed",
                0,
                total_hint,
                Some(msg.clone()),
            );
            Err(Error::Other(msg))
        }
    }
}

#[tauri::command]
pub async fn upload_file_tracked(
    connection_id: String,
    bucket: String,
    key: String,
    local_path: String,
    transfer_id: String,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<()> {
    run_tracked(app, &state, transfer_id, 0, move |app, id, _| async move {
        let conn = app
            .state::<AppState>()
            .get_connection(&connection_id)
            .await?;
        let _slot = UPLOAD_SLOTS
            .acquire()
            .await
            .expect("upload semaphore is never closed");
        let client = S3Client::from_connection(&ConnectionLike::from(&conn)).await?;
        let total = tokio::fs::metadata(&local_path).await?.len();
        emit(&app, &id, "running", 0, total, None);
        let (uploaded, _) = client
            .upload_file_with_progress(&bucket, &key, &local_path, None, |loaded| {
                emit(&app, &id, "running", loaded, loaded.max(total), None);
            })
            .await?;
        Ok(uploaded)
    })
    .await
}

#[tauri::command]
pub async fn download_file_tracked(
    connection_id: String,
    bucket: String,
    key: String,
    local_path: String,
    download_root: Option<String>,
    transfer_id: String,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<()> {
    run_tracked(app, &state, transfer_id, 0, move |app, id, _| async move {
        // A single Save grants replacement permission for the original
        // destination only. Snapshot it before waiting behind other jobs.
        let single = if download_root.is_none() {
            Some(crate::downloads::Download::start(&local_path, None)?)
        } else {
            None
        };
        let conn = app
            .state::<AppState>()
            .get_connection(&connection_id)
            .await?;
        // Bulk jobs wait for a slot before opening any directories or files.
        static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
        let _slot = SLOTS
            .acquire()
            .await
            .expect("download semaphore is never closed");
        let destination = match single {
            Some(download) => download,
            None => crate::downloads::Download::start(&local_path, download_root.as_deref())?,
        };
        let client = S3Client::from_connection(&ConnectionLike::from(&conn)).await?;
        client
            .download_with_progress(&bucket, &key, destination, |loaded, total| {
                emit(&app, &id, "running", loaded, total, None)
            })
            .await
    })
    .await
}

#[tauri::command]
pub async fn transfer_objects_tracked(
    src_connection_id: String,
    src_bucket: String,
    dst_connection_id: String,
    dst_bucket: String,
    objects: Vec<ObjectTransfer>,
    move_source: bool,
    transfer_id: String,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<()> {
    // Register before any asynchronous preparation. Progress events are
    // informational only, including the final notification after cleanup.
    run_tracked(
        app,
        &state,
        transfer_id,
        0,
        move |app, id, summary| async move {
            let state = app.state::<AppState>();
            let (src, dst) = {
                let connections = state.connections.lock().await;
                let resolve = |key: &str| {
                    connections
                        .get(key)
                        .map(ConnectionLike::from)
                        .ok_or_else(|| Error::NotFound(format!("connection '{key}'")))
                };
                (resolve(&src_connection_id)?, resolve(&dst_connection_id)?)
            };
            let same_bucket = src_bucket == dst_bucket
                && (src_connection_id == dst_connection_id
                    || endpoint_identity(src.endpoint.as_deref())
                        == endpoint_identity(dst.endpoint.as_deref()));
            let _slot = UPLOAD_SLOTS
                .acquire()
                .await
                .expect("upload semaphore is never closed");
            let source = S3Client::from_connection(&src).await?;
            let other;
            let destination = if src_connection_id == dst_connection_id
                && src.provider == "aws"
                && src.endpoint.as_deref().is_none_or(str::is_empty)
            {
                CopyDestination::SameClient
            } else {
                other = S3Client::from_connection(&dst).await?;
                CopyDestination::ViaDisk(&other)
            };
            let mode = if move_source {
                TransferMode::Move(&summary)
            } else {
                TransferMode::Copy
            };
            source
                .transfer_objects(
                    &src_bucket,
                    destination,
                    &dst_bucket,
                    objects,
                    mode,
                    same_bucket,
                    |loaded, total| emit(&app, &id, "running", loaded, total, None),
                )
                .await
        },
    )
    .await
}

#[tauri::command]
pub async fn cancel_transfer(transfer_id: String, state: State<'_, AppState>) -> Result<()> {
    if let Some(handle) = state.transfers.lock().await.get(&transfer_id) {
        handle.abort();
    }
    Ok(())
}

/// Delete the reviewed snapshot. Never re-list a folder after confirmation.
#[tauri::command]
pub async fn delete_tracked(
    connection_id: String,
    bucket: String,
    objects: Vec<ReviewedObject>,
    transfer_id: String,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<()> {
    let total = objects.len() as u64;
    run_tracked(
        app,
        &state,
        transfer_id,
        total,
        move |app, id, _| async move {
            let conn = app
                .state::<AppState>()
                .get_connection(&connection_id)
                .await?;
            let client = S3Client::from_connection(&ConnectionLike::from(&conn)).await?;
            let aws = conn.provider == "aws" && conn.endpoint.as_deref().is_none_or(str::is_empty);
            client
                .delete_reviewed(&bucket, &objects, aws, |loaded| {
                    emit(&app, &id, "running", loaded, total, None);
                })
                .await?;
            Ok(total)
        },
    )
    .await
}

/// Match the destination picker's alias check, including default ports and
/// DNS names with a trailing dot. Base paths stay case-sensitive.
fn endpoint_identity(endpoint: Option<&str>) -> String {
    let raw = endpoint.unwrap_or_default().trim();
    let Ok(mut parsed) = url::Url::parse(raw) else {
        return raw.trim_end_matches('/').to_owned();
    };
    if let Some(host) = parsed.domain().and_then(|host| host.strip_suffix('.')) {
        let host = host.to_owned();
        let _ = parsed.set_host(Some(&host));
    }
    format!(
        "{}{}",
        parsed.origin().ascii_serialization(),
        parsed.path().trim_end_matches('/')
    )
}

#[test]
fn profiles_can_alias_storage_despite_different_endpoint_strings() {
    assert_eq!(endpoint_identity(None), endpoint_identity(Some("   ")));
    assert_eq!(
        endpoint_identity(Some("https://STORE.invalid.:443/path///")),
        endpoint_identity(Some("https://store.invalid/path"))
    );
    assert_ne!(
        endpoint_identity(Some("https://store.invalid/PATH")),
        endpoint_identity(Some("https://store.invalid/path"))
    );
}
