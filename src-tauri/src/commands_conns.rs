use std::future::Future;
use tauri::State;

use crate::connections::{self, Connection, ConnectionInput};
use crate::error::Result;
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

#[derive(serde::Serialize)]
#[serde(untagged)]
pub enum ConnectionTest {
    Listed { count: usize },
    Probed { buckets: Vec<BucketProbe> },
}

#[derive(serde::Serialize)]
pub struct BucketProbe {
    name: String,
    error: Option<String>,
}

// Reuse only the saved secret. The endpoint, access key, region and filter
// must come from this draft, even when editing an existing profile.
async fn resolve_draft(
    mut input: ConnectionInput,
    id: Option<&str>,
    state: &AppState,
) -> Result<ConnectionInput> {
    if input.secret_access_key.is_empty() {
        if let Some(id) = id {
            input.secret_access_key = state.get_connection(id).await?.secret_access_key;
        }
    }
    connections::validate_input(&input)?;
    Ok(input)
}

async fn probe_buckets<F: Future<Output = Result<()>>>(
    names: Vec<String>,
    probe: impl Fn(String) -> F,
) -> Vec<BucketProbe> {
    let mut buckets = Vec::with_capacity(names.len());
    for name in names {
        let error = probe(name.clone()).await.err().map(|e| e.to_string());
        buckets.push(BucketProbe { name, error });
    }
    buckets
}

#[tauri::command]
pub async fn test_connection(
    input: ConnectionInput,
    id: Option<String>,
    state: State<'_, AppState>,
) -> Result<ConnectionTest> {
    let draft = resolve_draft(input, id.as_deref(), &state).await?;
    let names =
        connections::parse_bucket_filter(draft.bucket_filter.as_deref().unwrap_or_default());
    let client = crate::s3::S3Client::from_connection(&crate::s3::ConnectionLike {
        provider: draft.provider,
        endpoint: draft.endpoint,
        region: draft.region,
        access_key_id: draft.access_key_id,
        secret_access_key: draft.secret_access_key,
    })
    .await?;

    if names.is_empty() {
        let count = client.list_buckets().await?.len();
        return Ok(ConnectionTest::Listed { count });
    }
    // Scoped keys may not be able to list the account. Check every named
    // bucket independently, reading only the first page of each.
    let client = &client;
    let buckets = probe_buckets(names, |name| async move {
        client.list_objects(&name, "", None).await.map(|_| ())
    })
    .await;
    Ok(ConnectionTest::Probed { buckets })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::Error;
    use std::collections::HashMap;
    use tokio::sync::Mutex;

    #[tokio::test]
    async fn test_draft_reuses_only_the_secret_without_mutating_the_profile() {
        let saved = Connection {
            id: "c1".into(),
            name: "Original".into(),
            provider: "aws".into(),
            endpoint: None,
            region: "us-east-1".into(),
            access_key_id: "old-key".into(),
            secret_access_key: "stored".into(),
            bucket_filter: None,
        };
        let state = AppState {
            connections: Mutex::new(HashMap::from([(saved.id.clone(), saved.into())])),
            transfers: Mutex::default(),
            pending_moves: Default::default(),
        };
        let mut input = ConnectionInput {
            name: "Draft".into(),
            provider: "custom".into(),
            endpoint: Some("https://storage.example.com".into()),
            region: "eu-west-1".into(),
            access_key_id: "new-key".into(),
            secret_access_key: String::new(),
            bucket_filter: Some("a,b".into()),
        };
        assert!(resolve_draft(input.clone(), None, &state).await.is_err());
        assert!(resolve_draft(input.clone(), Some("missing"), &state)
            .await
            .is_err());
        let draft = resolve_draft(input.clone(), Some("c1"), &state)
            .await
            .unwrap();
        assert_eq!(draft.secret_access_key, "stored");
        assert_eq!(draft.endpoint, input.endpoint);
        assert_eq!(draft.region, input.region);
        assert_eq!(draft.bucket_filter, input.bucket_filter);
        assert_eq!(draft.access_key_id, input.access_key_id);

        input.secret_access_key = "replacement".into();
        let draft = resolve_draft(input.clone(), Some("c1"), &state)
            .await
            .unwrap();
        assert_eq!(draft.secret_access_key, "replacement");
        input.endpoint = None;
        assert!(resolve_draft(input, Some("c1"), &state).await.is_err());
        let saved = state.get_connection("c1").await.unwrap();
        assert_eq!(saved.name, "Original");
        assert_eq!(saved.secret_access_key, "stored");
        assert!(saved.endpoint.is_none());
    }

    #[tokio::test]
    async fn probe_reports_successes_and_failures_in_input_order() {
        let names = connections::parse_bucket_filter("one, blocked, three");
        let buckets = probe_buckets(names, |name| async move {
            if name == "blocked" {
                return Err(Error::S3("AccessDenied".into()));
            }
            Ok(())
        })
        .await;
        assert_eq!(
            serde_json::to_value(ConnectionTest::Probed { buckets }).unwrap(),
            serde_json::json!({"buckets": [
                {"name":"one","error":null},
                {"name":"blocked","error":"S3 error: AccessDenied"},
                {"name":"three","error":null}
            ]})
        );
    }
}
