use serde::Serialize;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::mpsc;

use crate::error::{Error, Result};
use crate::s3::{ConnectionLike, MoveSummary, ObjectTransfer, S3Client, TransferMode};
use crate::state::AppState;

const TRANSFER_EVENT: &str = "transfer://progress";
const DELETE_TRACKED_CHUNK: usize = 500;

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

#[cfg(test)]
fn chunk_count(total_items: usize, chunk_size: usize) -> usize {
    if total_items == 0 {
        0
    } else {
        total_items.div_ceil(chunk_size)
    }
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
        let handle = tokio::spawn(async move { f(app_for_task, id_for_task, task_summary).await });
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
    let conn = state.get_connection(&connection_id).await?;
    let client = S3Client::from_connection(&ConnectionLike::from(&conn)).await?;
    let total = std::fs::metadata(&local_path).map(|m| m.len()).unwrap_or(0);

    emit(&app, &transfer_id, "running", 0, total, None);

    // Bridge sync progress callbacks from the upload task into async events.
    // The `mpsc` channel decouples the upload's blocking-style callback from
    // the Tauri event emitter, which needs `&AppHandle`.
    let (tx, mut rx) = mpsc::unbounded_channel::<u64>();
    let app_for_progress = app.clone();
    let id_for_progress = transfer_id.clone();
    let progress_task = tokio::spawn(async move {
        while let Some(loaded) = rx.recv().await {
            emit(
                &app_for_progress,
                &id_for_progress,
                "running",
                loaded,
                loaded.max(total),
                None,
            );
        }
    });

    let res = run_tracked(
        app.clone(),
        &state,
        transfer_id.clone(),
        total,
        move |_app, _id, _| async move {
            let (uploaded, _) = client
                .upload_file_with_progress(&bucket, &key, &local_path, None, |loaded| {
                    let _ = tx.send(loaded);
                })
                .await?;
            Ok(uploaded)
        },
    )
    .await;

    // Stop the bridge once the task is done.
    progress_task.abort();
    let _ = progress_task.await;
    res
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
        let conn = app
            .state::<AppState>()
            .get_connection(&connection_id)
            .await?;
        // Wait inside the tracked task so queued downloads can be cancelled
        // before opening a client, a directory descriptor or a partial file.
        static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
        let _slot = SLOTS
            .acquire()
            .await
            .expect("download semaphore is never closed");
        let client = S3Client::from_connection(&ConnectionLike::from(&conn)).await?;
        client
            .download_with_progress(
                &bucket,
                &key,
                &local_path,
                download_root.as_deref(),
                |loaded, total| emit(&app, &id, "running", loaded, total, None),
            )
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
            emit(&app, &id, "running", 0, 0, None);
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
                    || src.endpoint.as_deref().map(|ep| ep.trim_end_matches('/'))
                        == dst.endpoint.as_deref().map(|ep| ep.trim_end_matches('/')));
            // A folder copy may enqueue thousands of files. Bound concurrent
            // temporary files and multipart buffers across all destinations.
            static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
            let _slot = SLOTS
                .acquire()
                .await
                .expect("transfer semaphore is never closed");
            let source = S3Client::from_connection(&src).await?;
            let destination = S3Client::from_connection(&dst).await?;
            let mode = if move_source {
                TransferMode::Move(&summary)
            } else {
                TransferMode::Copy
            };
            source
                .transfer_objects(
                    &src_bucket,
                    &destination,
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
    if let Some(handle) = state.transfers.lock().await.remove(&transfer_id) {
        handle.abort();
    }
    Ok(())
}

/// Delete the reviewed snapshot. Never re-list a folder after confirmation.
#[tauri::command]
pub async fn delete_tracked(
    connection_id: String,
    bucket: String,
    keys: Vec<String>,
    transfer_id: String,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<()> {
    let total = keys.len() as u64;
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
            emit(&app, &id, "running", 0, total, None);

            // S3 DeleteObjects accepts up to 1000 keys per call. We chunk
            // smaller than that on purpose so progress events arrive
            // frequently and a cancel takes effect within one round-trip.
            let mut loaded: u64 = 0;
            for chunk in keys.chunks(DELETE_TRACKED_CHUNK) {
                client.delete_objects(&bucket, chunk.to_vec()).await?;
                loaded += chunk.len() as u64;
                emit(&app, &id, "running", loaded, total, None);
            }
            Ok(loaded)
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::{chunk_count, DELETE_TRACKED_CHUNK};

    #[test]
    fn delete_chunk_count_matches_expected_round_trips() {
        assert_eq!(chunk_count(0, DELETE_TRACKED_CHUNK), 0);
        assert_eq!(chunk_count(1, DELETE_TRACKED_CHUNK), 1);
        assert_eq!(chunk_count(500, DELETE_TRACKED_CHUNK), 1);
        assert_eq!(chunk_count(501, DELETE_TRACKED_CHUNK), 2);
        assert_eq!(chunk_count(1500, DELETE_TRACKED_CHUNK), 3);
    }
}
