use crate::connections::Connection;
use serde::Serialize;
use std::sync::{Arc, Weak};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::error::{Error, Result};
use crate::s3::{
    ConnectionLike, CopyDestination, MoveSummary, ObjectTransfer, PendingCleanup, ReviewedObject,
    S3Client, TransferMode,
};
use crate::state::AppState;

const TRANSFER_EVENT: &str = "transfer://progress";

// Enforce a shared limit even for callers outside the main window's queue.
static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

pub struct PendingMove {
    source: Weak<Connection>,
    destination: Weak<Connection>,
    src_bucket: String,
    dst_bucket: String,
    cleanup: PendingCleanup,
}

#[derive(Clone, Serialize)]
struct TransferProgress<'a> {
    id: &'a str,
    loaded: u64,
    total: u64,
}

fn emit(app: &AppHandle, id: &str, loaded: u64, total: u64) {
    let _ = app.emit(TRANSFER_EVENT, TransferProgress { id, loaded, total });
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferOutcome {
    status: &'static str,
    loaded: u64,
    total: u64,
    error: Option<String>,
    cleanup_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    saved_path: Option<String>,
}

/// Progress events can arrive late or be missed. Return the final status
/// with the command, after the task has exited and released its slot.
async fn run_tracked<F, Fut>(
    app: AppHandle,
    state: &AppState,
    transfer_id: String,
    delete_count: u64,
    f: F,
) -> Result<TransferOutcome>
where
    F: FnOnce(AppHandle, String, Arc<MoveSummary>) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = Result<(u64, Option<String>)>> + Send + 'static,
{
    let id_for_task = transfer_id.clone();
    let summary = Arc::new(MoveSummary::default());
    let task_summary = summary.clone();
    let handle = {
        let mut transfers = state.transfers.lock().await;
        if transfers.contains_key(&transfer_id) {
            return Err(Error::Other("Transfer already running".into()));
        }
        let handle = tokio::spawn(async move {
            emit(&app, &id_for_task, 0, delete_count);
            let _slot = SLOTS
                .acquire()
                .await
                .expect("transfer semaphore is never closed");
            f(app, id_for_task, task_summary).await
        });
        transfers.insert(transfer_id.clone(), handle.abort_handle());
        handle
    };

    let res = handle.await;
    state.transfers.lock().await.remove(&transfer_id);

    let (status, loaded, saved_path, error) = match res {
        Ok(Ok((loaded, path))) => ("done", loaded, path, None),
        Ok(Err(e)) => ("failed", 0, None, Some(e.to_string())),
        Err(e) if e.is_cancelled() => ("cancelled", 0, None, summary.interrupted()),
        Err(e) => ("failed", 0, None, Some(e.to_string())),
    };
    // Only delete jobs supply an object count. Other jobs report bytes.
    let loaded = if delete_count > 0 {
        summary.removed() as u64
    } else {
        loaded
    };
    let cleanup_id =
        if status == "failed" && state.pending_moves.lock().await.contains_key(&transfer_id) {
            Some(transfer_id)
        } else {
            None
        };
    Ok(TransferOutcome {
        status,
        loaded,
        total: loaded.max(delete_count),
        error,
        cleanup_id,
        saved_path,
    })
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
) -> Result<TransferOutcome> {
    run_tracked(app, &state, transfer_id, 0, move |app, id, _| async move {
        let conn = app
            .state::<AppState>()
            .get_connection(&connection_id)
            .await?;
        let client = S3Client::from_connection(&ConnectionLike::from(&conn)).await?;
        let total = tokio::fs::metadata(&local_path).await?.len();
        emit(&app, &id, 0, total);
        let (uploaded, _) = client
            .upload_file_with_progress(&bucket, &key, &local_path, None, |loaded| {
                emit(&app, &id, loaded, loaded.max(total));
            })
            .await?;
        Ok((uploaded, None))
    })
    .await
}

#[tauri::command]
pub fn snapshot_download_target(local_path: String) -> Result<String> {
    Ok(crate::downloads::snapshot_target(&local_path)?)
}

#[tauri::command]
pub async fn download_file_tracked(
    connection_id: String,
    bucket: String,
    key: String,
    local_path: String,
    download_root: Option<String>,
    save_snapshot: Option<String>,
    transfer_id: String,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<TransferOutcome> {
    // Bind the Save approval to this file before waiting for a worker.
    // Bulk downloads open their files only once they have a slot.
    let single = if download_root.is_none() {
        Some(crate::downloads::Download::start_checked(
            &local_path,
            None,
            save_snapshot.as_deref(),
        )?)
    } else {
        None
    };
    run_tracked(app, &state, transfer_id, 0, move |app, id, _| async move {
        let conn = app
            .state::<AppState>()
            .get_connection(&connection_id)
            .await?;
        let destination = match single {
            Some(download) => download,
            None => crate::downloads::Download::start(&local_path, download_root.as_deref())?,
        };
        let client = S3Client::from_connection(&ConnectionLike::from(&conn)).await?;
        client
            .download_with_progress(&bucket, &key, destination, |loaded, total| {
                emit(&app, &id, loaded, total)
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
) -> Result<TransferOutcome> {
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
                        .cloned()
                        .ok_or_else(|| Error::NotFound(format!("connection '{key}'")))
                };
                (resolve(&src_connection_id)?, resolve(&dst_connection_id)?)
            };
            let same_bucket = src_bucket == dst_bucket
                && (src_connection_id == dst_connection_id
                    || endpoint_identity(src.endpoint.as_deref())
                        == endpoint_identity(dst.endpoint.as_deref()));
            let source = S3Client::from_connection(&ConnectionLike::from(src.as_ref())).await?;
            let other;
            let destination = if src_connection_id == dst_connection_id
                && src.provider == "aws"
                && src.endpoint.as_deref().is_none_or(str::is_empty)
            {
                CopyDestination::SameClient
            } else {
                other = S3Client::from_connection(&ConnectionLike::from(dst.as_ref())).await?;
                CopyDestination::ViaDisk(&other)
            };
            let mode = if move_source {
                TransferMode::Move(&summary)
            } else {
                TransferMode::Copy
            };
            let result = source
                .transfer_objects(
                    &src_bucket,
                    destination,
                    &dst_bucket,
                    objects,
                    mode,
                    same_bucket,
                    |loaded, total| emit(&app, &id, loaded, total),
                )
                .await;
            if let Some(cleanup) = summary.take_pending() {
                state.pending_moves.lock().await.insert(
                    id,
                    PendingMove {
                        source: Arc::downgrade(&src),
                        destination: Arc::downgrade(&dst),
                        src_bucket,
                        dst_bucket,
                        cleanup,
                    },
                );
            }
            result.map(|bytes| (bytes, None))
        },
    )
    .await
}

#[tauri::command]
pub async fn discard_move_cleanup(cleanup_id: String, state: State<'_, AppState>) -> Result<()> {
    state.pending_moves.lock().await.remove(&cleanup_id);
    Ok(())
}

#[tauri::command]
pub async fn retry_move_cleanup_tracked(
    cleanup_id: String,
    transfer_id: String,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<TransferOutcome> {
    // Claim the receipt once, even if cancellation arrives before the task
    // gets a slot. Only unconfirmed deletions can yield a fresh receipt.
    let pending = state
        .pending_moves
        .lock()
        .await
        .remove(&cleanup_id)
        .ok_or_else(|| {
            Error::Other("Cleanup is no longer available. Review both locations.".into())
        })?;
    run_tracked(
        app,
        &state,
        transfer_id,
        0,
        move |app, id, summary| async move {
            let state = app.state::<AppState>();
            let (src, dst) = {
                let connections = state.connections.lock().await;
                let current = |profile: &Weak<Connection>| {
                    profile
                        .upgrade()
                        .filter(|c| connections.get(&c.id).is_some_and(|p| Arc::ptr_eq(c, p)))
                        .ok_or_else(|| {
                            Error::Other(
                                "Connection settings changed. Review both locations.".into(),
                            )
                        })
                };
                (current(&pending.source)?, current(&pending.destination)?)
            };
            let source = S3Client::from_connection(&ConnectionLike::from(src.as_ref())).await?;
            let dest = S3Client::from_connection(&ConnectionLike::from(dst.as_ref())).await?;
            let result = source
                .finish_move(
                    &pending.src_bucket,
                    &dest,
                    &pending.dst_bucket,
                    pending.cleanup,
                    Some(&summary),
                )
                .await;
            if let Some(cleanup) = summary.take_pending() {
                state
                    .pending_moves
                    .lock()
                    .await
                    .insert(id, PendingMove { cleanup, ..pending });
            }
            result.map(|bytes| (bytes, None))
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
) -> Result<TransferOutcome> {
    let total = objects.len() as u64;
    run_tracked(
        app,
        &state,
        transfer_id,
        total,
        move |app, id, summary| async move {
            let conn = app
                .state::<AppState>()
                .get_connection(&connection_id)
                .await?;
            let client = S3Client::from_connection(&ConnectionLike::from(&conn)).await?;
            let aws = conn.provider == "aws" && conn.endpoint.as_deref().is_none_or(str::is_empty);
            client
                .delete_reviewed(&bucket, &objects, aws, |loaded| {
                    summary.record_removed(loaded as usize);
                    emit(&app, &id, loaded, total);
                })
                .await?;
            Ok((total, None))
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
