use std::collections::HashMap;
use std::path::PathBuf;
use tokio::sync::Mutex;
use tokio::task::AbortHandle;

use crate::connections::{self, Connection, ConnectionInput, ConnectionStore};
use crate::error::{Error, Result};

pub struct AppState {
    pub connections: Mutex<HashMap<String, Connection>>,
    #[allow(dead_code)]
    pub data_dir: PathBuf,
    /// In-flight transfers keyed by transfer id. Used by the transfer queue
    /// to cancel running uploads/downloads/copies.
    pub transfers: Mutex<HashMap<String, AbortHandle>>,
}

fn connections_to_map(with_secrets: Vec<Connection>) -> HashMap<String, Connection> {
    with_secrets
        .into_iter()
        .map(|c| (c.id.clone(), c))
        .collect()
}

impl AppState {
    pub fn new() -> Result<(Self, Option<&'static str>)> {
        let data_dir = connections::data_dir();
        let (list, warning) = ConnectionStore::open().load()?;
        let state = Self {
            connections: Mutex::new(connections_to_map(list)),
            data_dir,
            transfers: Mutex::new(HashMap::new()),
        };
        Ok((state, warning))
    }

    // Serialize the entire read/modify/write of both stores. Update the cache
    // only after a verified commit, without a fallible post-commit reload.
    pub async fn save_connection(
        &self,
        id: Option<String>,
        input: ConnectionInput,
    ) -> Result<Connection> {
        let mut connections = self.connections.lock().await;
        let conn = ConnectionStore::open().save(id, input)?;
        connections.insert(conn.id.clone(), conn.clone());
        Ok(conn)
    }

    pub async fn delete_connection(&self, id: &str) -> Result<()> {
        let mut connections = self.connections.lock().await;
        ConnectionStore::open().delete(id)?;
        connections.remove(id);
        Ok(())
    }

    pub async fn get_connection(&self, id: &str) -> Result<Connection> {
        let guard = self.connections.lock().await;
        guard
            .get(id)
            .cloned()
            .ok_or_else(|| Error::NotFound(format!("connection '{}'", id)))
    }
}

#[cfg(test)]
mod tests {
    use super::{connections_to_map, AppState};
    use crate::connections::Connection;
    use tokio::sync::Mutex;

    fn conn(id: &str, name: &str) -> Connection {
        Connection {
            id: id.into(),
            name: name.into(),
            provider: "aws".into(),
            endpoint: None,
            region: "us-east-1".into(),
            access_key_id: "AKIA".into(),
            secret_access_key: "secret".into(),
            bucket_filter: None,
        }
    }

    #[test]
    fn connections_to_map_keeps_last_entry_for_duplicate_ids() {
        let map = connections_to_map(vec![conn("c1", "Old"), conn("c1", "New")]);
        assert_eq!(map.len(), 1);
        assert_eq!(map.get("c1").map(|c| c.name.as_str()), Some("New"));
    }

    #[tokio::test]
    async fn get_connection_returns_cloned_connection() {
        let state = AppState {
            connections: Mutex::new(connections_to_map(vec![conn("c1", "Primary")])),
            data_dir: std::env::temp_dir(),
            transfers: Mutex::new(std::collections::HashMap::new()),
        };

        let got = state
            .get_connection("c1")
            .await
            .expect("connection should exist");
        assert_eq!(got.id, "c1");
        assert_eq!(got.name, "Primary");
    }

    #[tokio::test]
    async fn get_connection_reports_not_found_with_connection_context() {
        let state = AppState {
            connections: Mutex::new(std::collections::HashMap::new()),
            data_dir: std::env::temp_dir(),
            transfers: Mutex::new(std::collections::HashMap::new()),
        };

        let err = state
            .get_connection("missing")
            .await
            .expect_err("should return not found");
        assert!(err.to_string().contains("connection 'missing'"));
    }
}
