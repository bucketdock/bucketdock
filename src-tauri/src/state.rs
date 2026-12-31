use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Mutex;
use tokio::task::AbortHandle;

use crate::connections::{Connection, ConnectionInput, ConnectionStore};
use crate::error::{Error, Result};

pub struct AppState {
    pub connections: Mutex<HashMap<String, Arc<Connection>>>,
    pub connections_loaded: bool,
    pub pending_moves: Mutex<HashMap<String, crate::commands_transfers::PendingMove>>,
    /// In-flight transfers keyed by transfer id. Used by the transfer queue
    /// to cancel running uploads/downloads/copies.
    pub transfers: Mutex<HashMap<String, AbortHandle>>,
}

impl AppState {
    pub fn new() -> (Self, Option<&'static str>) {
        Self::from_connections(ConnectionStore::open().and_then(|mut store| store.load()))
    }

    pub(crate) fn from_connections(
        loaded: Result<(Vec<Connection>, Option<&'static str>)>,
    ) -> (Self, Option<&'static str>) {
        // The app shell shows load failures. Only recoverable Keychain warnings
        // need a native dialog alongside the loaded profiles.
        let connections_loaded = loaded.is_ok();
        let (list, warning) = loaded.unwrap_or_default();
        let connections = list
            .into_iter()
            .map(|c| (c.id.clone(), Arc::new(c)))
            .collect();
        let state = Self {
            connections: Mutex::new(connections),
            connections_loaded,
            transfers: Mutex::new(HashMap::new()),
            pending_moves: Mutex::default(),
        };
        (state, warning)
    }

    pub async fn list_connections(&self) -> Result<Vec<Connection>> {
        if !self.connections_loaded {
            return Err(Error::Other("Could not load connections.json".into()));
        }
        let connections = self.connections.lock().await;
        Ok(connections.values().map(|c| c.as_ref().clone()).collect())
    }

    // Serialize the entire read/modify/write of both stores. Update the cache
    // only after a verified commit, without a fallible post-commit reload.
    pub async fn save_connection(
        &self,
        id: Option<String>,
        input: ConnectionInput,
    ) -> Result<Connection> {
        let mut connections = self.connections.lock().await;
        let conn = ConnectionStore::open()?.save(id, input)?;
        connections.insert(conn.id.clone(), Arc::new(conn.clone()));
        Ok(conn)
    }

    pub async fn delete_connection(&self, id: &str) -> Result<()> {
        let mut connections = self.connections.lock().await;
        ConnectionStore::open()?.delete(id)?;
        connections.remove(id);
        Ok(())
    }

    pub async fn get_connection(&self, id: &str) -> Result<Connection> {
        let guard = self.connections.lock().await;
        guard
            .get(id)
            .map(|entry| entry.as_ref().clone())
            .ok_or_else(|| Error::NotFound(format!("connection '{}'", id)))
    }
}

#[cfg(test)]
mod tests {
    use super::AppState;
    use crate::connections::Connection;
    use crate::error::Error;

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

    #[tokio::test]
    async fn unreadable_settings_reject_listing_without_a_duplicate_dialog() {
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        let (state, warning) = AppState::from_connections(Err(Error::Io(denied)));
        assert!(warning.is_none());
        assert!(!state.connections_loaded);
        let error = state.list_connections().await.unwrap_err();
        assert!(error.to_string().contains("connections.json"));
    }

    #[tokio::test]
    async fn empty_settings_allow_onboarding() {
        for warning in [None, Some("Keychain unavailable")] {
            let (state, reported) = AppState::from_connections(Ok((Vec::new(), warning)));
            assert_eq!(reported, warning);
            assert!(state.connections_loaded);
            assert!(state.list_connections().await.unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn keychain_warning_keeps_available_connections() {
        let loaded = Ok((vec![conn("c1", "Primary")], Some("Migration failed")));
        let (state, warning) = AppState::from_connections(loaded);
        assert_eq!(warning, Some("Migration failed"));
        let list = state.list_connections().await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "c1");
        let got = state
            .get_connection("c1")
            .await
            .expect("connection should exist");
        assert_eq!(got.id, "c1");
        assert_eq!(got.name, "Primary");
    }

    #[tokio::test]
    async fn get_connection_reports_not_found_with_connection_context() {
        let (state, _) = AppState::from_connections(Ok((Vec::new(), None)));
        let err = state
            .get_connection("missing")
            .await
            .expect_err("should return not found");
        assert!(err.to_string().contains("connection 'missing'"));
    }
}
