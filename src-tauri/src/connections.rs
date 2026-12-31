use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use crate::error::{Error, Result};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Connection {
    pub id: String,
    pub name: String,
    /// "aws" | "r2" | "hetzner" | "custom"
    pub provider: String,
    pub endpoint: Option<String>,
    pub region: String,
    pub access_key_id: String,
    #[serde(skip)]
    pub secret_access_key: String,
    pub bucket_filter: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionInput {
    pub name: String,
    pub provider: String,
    pub endpoint: Option<String>,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub bucket_filter: Option<String>,
}

fn metadata_path() -> Result<PathBuf> {
    let dir = dirs::data_dir()
        .ok_or_else(|| Error::Other("Could not locate Application Support.".into()))?;
    Ok(dir.join("BucketDock").join("connections.json"))
}

pub fn keychain_service() -> &'static str {
    "com.bucketdock.app"
}

/// Single keychain account that holds *all* connection secrets as a JSON map
/// keyed by connection id. Storing them together means the user only gets one
/// macOS keychain authorization prompt per app launch instead of one per
/// connection (or one per call if "Always Allow" is not chosen).
pub fn keychain_bundle_account() -> &'static str {
    "bucketdock://secrets-v2"
}

type Secrets = HashMap<String, String>;

// Kept only in the existing Keychain bundle until metadata publication. The
// on-disk revision is a random identifier, never the secret or a hash of it.
const PENDING: &str = "bucketdock://pending-change-v1";

#[derive(Serialize, Deserialize)]
struct PendingChange {
    id: String,
    previous_secret: Option<String>,
    revision: Option<String>,
}

pub trait Keychain {
    fn read_bundle(&self) -> Result<Secrets>;
    fn write_bundle(&mut self, secrets: &Secrets) -> Result<()>;
    fn read_legacy(&self, id: &str) -> Result<Option<String>>;
    fn delete_legacy(&mut self, id: &str) -> Result<()>;
}

pub struct SystemKeychain;

fn entry(account: &str) -> Result<keyring::Entry> {
    keyring::Entry::new(keychain_service(), account).map_err(|e| Error::Keyring(e.to_string()))
}

fn read_password(account: &str) -> Result<Option<String>> {
    match entry(account)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(Error::Keyring(e.to_string())),
    }
}

impl Keychain for SystemKeychain {
    fn read_bundle(&self) -> Result<Secrets> {
        match read_password(keychain_bundle_account())? {
            Some(s) if !s.is_empty() => serde_json::from_str(&s)
                .map_err(|e| Error::Keyring(format!("failed to parse stored secrets: {}", e))),
            _ => Ok(Secrets::new()),
        }
    }

    fn write_bundle(&mut self, secrets: &Secrets) -> Result<()> {
        entry(keychain_bundle_account())?
            .set_password(&serde_json::to_string(secrets)?)
            .map_err(|e| Error::Keyring(e.to_string()))
    }

    fn read_legacy(&self, id: &str) -> Result<Option<String>> {
        read_password(id)
    }

    fn delete_legacy(&mut self, id: &str) -> Result<()> {
        match entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(Error::Keyring(e.to_string())),
        }
    }
}

// Keep the recovery revision on disk only. Older files lack this field.
#[derive(Deserialize, Serialize)]
struct StoredConnection {
    #[serde(flatten)]
    connection: Connection,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_revision: Option<String>,
}

fn load_metadata_from(path: &Path) -> Result<Vec<StoredConnection>> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        // Preserve existing links when their target is temporarily unavailable.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !path.is_symlink() => {
            return Ok(Vec::new());
        }
        Err(e) => return Err(e.into()),
    };
    let list: Vec<StoredConnection> = serde_json::from_str(&content)?;
    // Every profile must identify exactly one secret. Ambiguous IDs would
    // let editing one row change a different profile's credentials.
    let mut ids = HashSet::new();
    for row in &list {
        let id = row.connection.id.as_str();
        if id.trim().is_empty()
            || id == keychain_bundle_account()
            || id == PENDING
            || !ids.insert(id)
        {
            return Err(Error::Other(
                "Invalid or duplicate connection identifier.".into(),
            ));
        }
    }
    Ok(list)
}

pub struct ConnectionStore<K = SystemKeychain> {
    path: PathBuf,
    keychain: K,
}

impl ConnectionStore {
    pub fn open() -> Result<Self> {
        let store = Self {
            path: metadata_path()?,
            keychain: SystemKeychain,
        };
        std::fs::create_dir_all(store.directory()?)?;
        Ok(store)
    }
}

impl<K: Keychain> ConnectionStore<K> {
    fn directory(&self) -> Result<&Path> {
        self.path
            .parent()
            .ok_or_else(|| Error::Other("Invalid connection settings path.".into()))
    }

    // Both the app and development builds use this directory. Lock a stable
    // inode so a second instance cannot recover an in-progress transaction
    // while the first instance atomically replaces connections.json.
    fn lock_directory(&self) -> Result<std::fs::File> {
        let dir = std::fs::File::open(self.directory()?)?;
        dir.lock()?;
        Ok(dir)
    }

    pub fn load(&mut self) -> Result<(Vec<Connection>, Option<&'static str>)> {
        let _lock = self.lock_directory()?;
        let rows = load_metadata_from(&self.path)?;
        let recovered = self.recover(&rows);
        let mut list: Vec<Connection> = rows.into_iter().map(|row| row.connection).collect();
        let Ok((previous, mut warning)) = recovered else {
            return Ok((list, Some(
                "BucketDock could not read saved secrets. Check Keychain access and reopen the app.",
            )));
        };
        let mut bundle = previous.clone();
        let mut migrated = Vec::new();
        for conn in &mut list {
            if let Some(secret) = bundle.get(&conn.id) {
                conn.secret_access_key.clone_from(secret);
                continue;
            }
            match self.keychain.read_legacy(&conn.id) {
                Ok(Some(secret)) => {
                    conn.secret_access_key = secret.clone();
                    bundle.insert(conn.id.clone(), secret);
                    migrated.push(conn.id.clone());
                }
                Ok(None) => {}
                Err(_) => {
                    warning = Some(
                        "Some older secrets could not be read. Check Keychain access and reopen the app.",
                    );
                }
            }
        }

        // Migration is optional at startup. Keep using the loaded values and
        // retry next launch if the bundle cannot be written.
        if warning.is_none() && !migrated.is_empty() {
            if self.replace_bundle(&previous, &bundle).is_ok() {
                for id in migrated {
                    if self.keychain.delete_legacy(&id).is_err() {
                        warning = Some(
                            "Saved secrets were verified, but some old Keychain entries could not be removed.",
                        );
                    }
                }
            } else {
                warning = Some(
                    "BucketDock could not verify the Keychain migration. Older entries were kept. \
                     Check Keychain access and your saved connections before restarting.",
                );
            }
        }
        Ok((list, warning))
    }

    // A crash or failed rollback may leave a transition in Keychain. The
    // atomic rename of connections.json decides which value belongs to the
    // visible profile, even for an edit that changed only its secret.
    fn recover(&mut self, list: &[StoredConnection]) -> Result<(Secrets, Option<&'static str>)> {
        let mut secrets = self.keychain.read_bundle()?;
        let Some(value) = secrets.remove(PENDING) else {
            return Ok((secrets, None));
        };
        let change: PendingChange = serde_json::from_str(&value)
            .map_err(|_| Error::Keyring("Invalid credential recovery record.".into()))?;
        let row = list.iter().find(|row| row.connection.id == change.id);
        let committed = match change.revision {
            Some(revision) => row.and_then(|r| r.credential_revision.as_ref()) == Some(&revision),
            None => row.is_none(), // Deletion is published when the profile disappears.
        };
        if !committed {
            match change.previous_secret {
                Some(secret) => {
                    secrets.insert(change.id, secret);
                }
                None => {
                    secrets.remove(&change.id);
                }
            }
        }
        let warning = self.finish_change(&secrets).err().map(|_| {
            "BucketDock recovered the saved credentials but could not finish Keychain cleanup. \
             Check Keychain access and reopen the app."
        });
        Ok((secrets, warning))
    }

    fn secrets_for_edit(&mut self, list: &[StoredConnection]) -> Result<Secrets> {
        let (secrets, warning) = self.recover(list)?;
        if let Some(message) = warning {
            return Err(Error::Keyring(message.into()));
        }
        Ok(secrets)
    }

    fn verify_bundle(&self, expected: &Secrets) -> Result<()> {
        if self.keychain.read_bundle()? != *expected {
            return Err(Error::Keyring("Could not verify the saved credentials.".into()));
        }
        Ok(())
    }

    fn replace_bundle(&mut self, previous: &Secrets, next: &Secrets) -> Result<()> {
        // An error may arrive after Keychain applied the write. Only skip
        // rollback if a fresh read confirms the original bundle is untouched.
        if let Err(error) = self.keychain.write_bundle(next) {
            if self.verify_bundle(previous).is_ok() {
                return Err(error);
            }
            return Err(self.rollback(previous, error));
        }
        if let Err(error) = self.verify_bundle(next) {
            return Err(self.rollback(previous, error));
        }
        Ok(())
    }

    fn finish_change(&mut self, expected: &Secrets) -> Result<()> {
        // Cleanup and rollback are complete if readback proves the intended
        // state, including when the write reported a late error.
        let _ = self.keychain.write_bundle(expected);
        self.verify_bundle(expected)
    }

    fn rollback(&mut self, previous: &Secrets, cause: Error) -> Error {
        if self.finish_change(previous).is_err() {
            return Error::Keyring(format!(
                "Could not restore the previous Keychain secrets. Check your saved connections \
                 before continuing. Original error was {cause}"
            ));
        }
        cause
    }

    // A prior migration may have failed. Secure a verified rollback copy
    // before retiring the legacy credential or editing the profile.
    fn migrate_legacy(&mut self, previous: &mut Secrets, id: &str, secret: String) -> Result<()> {
        let mut migrated = previous.clone();
        migrated.insert(id.into(), secret);
        self.replace_bundle(previous, &migrated)?;
        *previous = migrated;
        Ok(())
    }

    pub fn save(&mut self, id: Option<String>, mut input: ConnectionInput) -> Result<Connection> {
        let reuse_secret = id.is_some() && input.secret_access_key.is_empty();
        if !reuse_secret {
            validate_input(&input)?;
        }
        let _lock = self.lock_directory()?;
        let mut list = load_metadata_from(&self.path)?;
        let position = match &id {
            Some(id) => Some(
                list.iter()
                    .position(|row| &row.connection.id == id)
                    .ok_or_else(|| Error::NotFound(id.clone()))?,
            ),
            None => None,
        };
        let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let mut previous = self.secrets_for_edit(&list)?;
        let legacy = if position.is_some() && !previous.contains_key(&id) {
            self.keychain.read_legacy(&id)?
        } else {
            None
        };
        if reuse_secret {
            input.secret_access_key = previous
                .get(&id)
                .or(legacy.as_ref())
                .cloned()
                .unwrap_or_default();
            validate_input(&input)?;
        }
        if let Some(secret) = legacy {
            self.migrate_legacy(&mut previous, &id, secret)?;
            self.keychain.delete_legacy(&id)?;
        }

        let conn = Connection {
            id,
            name: input.name,
            provider: input.provider,
            endpoint: input.endpoint,
            region: input.region,
            access_key_id: input.access_key_id,
            secret_access_key: input.secret_access_key,
            bucket_filter: input.bucket_filter,
        };
        let changed = previous.get(&conn.id) != Some(&conn.secret_access_key);
        let row = StoredConnection {
            connection: conn.clone(),
            credential_revision: changed.then(|| uuid::Uuid::new_v4().to_string()),
        };
        match position {
            Some(pos) => list[pos] = row,
            None => list.push(row),
        }
        let mut next = previous.clone();
        next.insert(conn.id.clone(), conn.secret_access_key.clone());
        self.commit(&list, &conn.id, &previous, &next)?;
        Ok(conn)
    }

    pub fn delete(&mut self, id: &str) -> Result<()> {
        let _lock = self.lock_directory()?;
        let mut list = load_metadata_from(&self.path)?;
        let position = list
            .iter()
            .position(|row| row.connection.id == id)
            .ok_or_else(|| Error::NotFound(id.into()))?;
        let mut previous = self.secrets_for_edit(&list)?;
        list.remove(position);
        if !previous.contains_key(id) {
            if let Some(secret) = self.keychain.read_legacy(id)? {
                self.migrate_legacy(&mut previous, id, secret)?;
            }
        }
        self.keychain.delete_legacy(id)?;
        let mut next = previous.clone();
        next.remove(id);
        self.commit(&list, id, &previous, &next)
    }

    fn commit(
        &mut self,
        list: &[StoredConnection],
        id: &str,
        previous: &Secrets,
        next: &Secrets,
    ) -> Result<()> {
        // A private, same-directory file keeps the previous metadata intact
        // until publication. Connection.secret_access_key is skipped by serde.
        let mut staged = tempfile::NamedTempFile::new_in(self.directory()?)?;
        let changed = next != previous;
        serde_json::to_writer_pretty(&mut staged, list)?;
        staged.as_file().sync_all()?;

        if changed {
            let change = PendingChange {
                id: id.into(),
                previous_secret: previous.get(id).cloned(),
                revision: list
                    .iter()
                    .find(|row| row.connection.id == id)
                    .and_then(|row| row.credential_revision.clone()),
            };
            let mut pending = next.clone();
            pending.insert(PENDING.into(), serde_json::to_string(&change)?);
            self.replace_bundle(previous, &pending)?;
        }
        if let Err(e) = staged.persist(&self.path) {
            let error = Error::Io(e.error);
            return Err(if changed {
                self.rollback(previous, error)
            } else {
                error
            });
        }
        // The metadata is already live. An unsuccessful cleanup is retried
        // from the record on the next launch or edit, never rolled back here.
        if changed && self.finish_change(next).is_err() {
            log::warn!("Keychain cleanup pending after saving connection settings.");
        }
        Ok(())
    }
}

/// Parse a free-form bucket filter into a list of bucket names. Accepts
/// commas, spaces, semicolons or newlines as separators. Empty entries are
/// dropped, and surrounding whitespace is trimmed.
pub fn parse_bucket_filter(raw: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    raw.split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .filter(|name| !name.is_empty() && seen.insert(*name))
        .map(str::to_owned)
        .collect()
}

// R2 signs requests against the account host. Bucket paths, public URLs and
// virtual-hosted bucket endpoints cannot be used with path-style addressing.
fn is_r2_account_endpoint(endpoint: &str) -> bool {
    // Older saved profiles can have mixed-case hosts. The editor normalizes
    // these on save, but Test on the sidebar uses the original URL.
    let host = endpoint
        .strip_suffix('/')
        .unwrap_or(endpoint)
        .to_ascii_lowercase();
    let Some(account) = host
        .strip_prefix("https://")
        .and_then(|host| host.strip_suffix(".r2.cloudflarestorage.com"))
    else {
        return false;
    };
    let id = account
        .strip_suffix(".eu")
        .or_else(|| account.strip_suffix(".fedramp"))
        .unwrap_or(account);
    !id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric())
}

/// Validate a connection input and return a user-facing error if anything is
/// missing or obviously wrong. Catches mistakes locally before we even try to
/// hit the network.
pub fn validate_input(input: &ConnectionInput) -> Result<()> {
    if input.name.trim().is_empty() {
        return Err(Error::Other("Connection name is required.".into()));
    }
    if input.access_key_id.trim().is_empty() {
        return Err(Error::Other("Access Key ID is required.".into()));
    }
    if input.secret_access_key.trim().is_empty() {
        return Err(Error::Other(
            "Secret Access Key is required (it is stored in the macOS Keychain).".into(),
        ));
    }
    if input.region.trim().is_empty() {
        return Err(Error::Other("Region is required.".into()));
    }
    match input.provider.as_str() {
        "aws" | "r2" | "hetzner" | "custom" => {}
        other => {
            return Err(Error::Other(format!(
                "Unknown provider '{}'. Use aws, r2, hetzner or custom.",
                other
            )));
        }
    }
    if matches!(input.provider.as_str(), "r2" | "hetzner" | "custom") {
        let ep = input.endpoint.as_deref().unwrap_or("").trim();
        if ep.is_empty() {
            return Err(Error::Other(
                "Endpoint URL is required for this provider.".into(),
            ));
        }
        if input.provider == "r2" && !is_r2_account_endpoint(ep) {
            return Err(Error::Other(
                "Enter the HTTPS R2 account endpoint without a bucket name or path.".into(),
            ));
        }
        if !(ep.starts_with("http://") || ep.starts_with("https://")) {
            return Err(Error::Other(
                "Endpoint must start with http:// or https://".into(),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bucket_filter_with_mixed_separators() {
        let parsed = parse_bucket_filter("alpha, beta;gamma\n delta\tepsilon,alpha");
        assert_eq!(parsed, vec!["alpha", "beta", "gamma", "delta", "epsilon"]);
    }

    #[test]
    fn empty_bucket_filter_returns_empty_vec() {
        assert!(parse_bucket_filter("").is_empty());
        assert!(parse_bucket_filter("   ,, ; \n  ").is_empty());
    }

    #[test]
    fn keychain_service_is_app_bundle_id() {
        // Keep the keychain entry under our bundle ID so we don't collide
        // with anything else and so users can find it in Keychain Access.
        assert_eq!(keychain_service(), "com.bucketdock.app");
    }

    #[test]
    fn keychain_bundle_account_is_versioned() {
        // The bundled account name carries an explicit "v2" suffix so future
        // schema changes can migrate forward without colliding with the
        // legacy per-id entries that older builds wrote.
        let acct = keychain_bundle_account();
        assert!(acct.contains("v2"), "expected v2 in bundle account: {}", acct);
    }

    #[test]
    fn metadata_path_is_under_data_dir() {
        let p = metadata_path().unwrap();
        assert!(p.ends_with("connections.json"));
        assert!(p.parent().unwrap().ends_with("BucketDock"));
    }

    fn input(provider: &str) -> ConnectionInput {
        ConnectionInput {
            name: "test".into(),
            provider: provider.into(),
            endpoint: Some("https://example.com".into()),
            region: "us-east-1".into(),
            access_key_id: "AKIA0000".into(),
            secret_access_key: "secret".into(),
            bucket_filter: None,
        }
    }

    #[test]
    fn validate_passes_for_aws() {
        let mut i = input("aws");
        i.endpoint = None;
        validate_input(&i).expect("aws without endpoint should be valid");
    }

    #[test]
    fn validate_rejects_empty_name() {
        let mut i = input("aws");
        i.name = "  ".into();
        assert!(validate_input(&i).is_err());
    }

    #[test]
    fn validate_rejects_missing_secret() {
        let mut i = input("aws");
        i.secret_access_key = "".into();
        let err = validate_input(&i).unwrap_err().to_string();
        assert!(err.contains("Secret Access Key"));
    }

    #[test]
    fn validate_rejects_unknown_provider() {
        let i = input("gcp");
        let err = validate_input(&i).unwrap_err().to_string();
        assert!(err.contains("Unknown provider"));
    }

    #[test]
    fn validate_requires_endpoint_for_r2() {
        let mut i = input("r2");
        i.endpoint = None;
        assert!(validate_input(&i).is_err());
        for invalid in [
            "not-a-url",
            "https://example.com",
            "https://abcd.r2.cloudflarestorage.com/bucket",
            "https://bucket.abcd.r2.cloudflarestorage.com",
            "https://abcd.r2.cloudflarestorage.com.example.com",
            "http://abcd.r2.cloudflarestorage.com",
            "https://abcd@other.r2.cloudflarestorage.com",
        ] {
            i.endpoint = Some(invalid.into());
            assert!(validate_input(&i).is_err(), "{invalid}");
        }
        for valid in [
            "https://abcd.r2.cloudflarestorage.com",
            "https://abcd.eu.r2.cloudflarestorage.com/",
            "https://abcd.fedramp.r2.cloudflarestorage.com",
            "https://ABCD.EU.R2.cloudflarestorage.com",
        ] {
            i.endpoint = Some(valid.into());
            validate_input(&i).expect("R2 account endpoint should be accepted");
        }
    }

    #[test]
    fn validate_requires_endpoint_for_custom() {
        let mut i = input("custom");
        i.endpoint = None;
        assert!(validate_input(&i).is_err());
    }

    #[test]
    fn validate_requires_endpoint_for_hetzner() {
        let mut i = input("hetzner");
        i.endpoint = None;
        assert!(validate_input(&i).is_err());
        i.endpoint = Some("https://fsn1.your-objectstorage.com".into());
        validate_input(&i).expect("https endpoint should be accepted");
    }

    #[derive(Default)]
    struct FakeKeychain {
        bundle: Secrets,
        legacy: Secrets,
        writes: usize,
        fail_write: Option<usize>,
        error_after_write: Option<usize>,
        interrupt_after_write: Option<usize>,
        lost_write: Option<usize>,
        fail_read_after: Option<usize>,
        fail_cleanup: bool,
    }

    impl FakeKeychain {
        fn fail_next_write(&mut self) {
            self.fail_write = Some(self.writes + 1);
        }
    }

    impl Keychain for FakeKeychain {
        fn read_bundle(&self) -> Result<Secrets> {
            if self.fail_read_after == Some(self.writes) {
                return Err(Error::Keyring("read failed".into()));
            }
            Ok(self.bundle.clone())
        }

        fn write_bundle(&mut self, secrets: &Secrets) -> Result<()> {
            self.writes += 1;
            if self.fail_write == Some(self.writes) {
                return Err(Error::Keyring("write failed".into()));
            }
            if self.lost_write != Some(self.writes) {
                self.bundle = secrets.clone();
            }
            if self.error_after_write == Some(self.writes) {
                return Err(Error::Keyring("late write error".into()));
            }
            if self.interrupt_after_write == Some(self.writes) {
                panic!("interrupted after Keychain commit");
            }
            Ok(())
        }

        fn read_legacy(&self, id: &str) -> Result<Option<String>> {
            Ok(self.legacy.get(id).cloned())
        }

        fn delete_legacy(&mut self, id: &str) -> Result<()> {
            if self.fail_cleanup {
                return Err(Error::Keyring("cleanup failed".into()));
            }
            self.legacy.remove(id);
            Ok(())
        }
    }

    fn store(dir: &tempfile::TempDir) -> ConnectionStore<FakeKeychain> {
        ConnectionStore {
            path: dir.path().join("connections.json"),
            keychain: FakeKeychain::default(),
        }
    }

    #[test]
    fn another_instance_cannot_recover_during_an_active_commit() {
        let dir = tempfile::tempdir().unwrap();
        let lock = store(&dir).lock_directory().unwrap();
        let other = std::fs::File::open(dir.path()).unwrap();
        assert!(matches!(other.try_lock(), Err(std::fs::TryLockError::WouldBlock)));
        drop(lock);
        other.try_lock().unwrap();
    }

    #[test]
    fn save_load_metadata_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        assert!(store.load().unwrap().0.is_empty());
        let mut draft = input("aws");
        draft.bucket_filter = Some("a,b".into());
        draft.secret_access_key = "must-not-be-serialized".into();
        let conn = store.save(None, draft.clone()).unwrap();
        let raw = std::fs::read_to_string(&store.path).unwrap();
        assert!(!raw.contains("must-not-be-serialized"));
        assert!(!raw.contains("secret_access_key"));
        let ipc = serde_json::to_string(&conn).unwrap();
        assert!(!ipc.contains("must-not-be-serialized"));
        assert!(!ipc.contains("credential_revision"));

        draft.secret_access_key.clear();
        draft.name = "renamed".into();
        store.save(Some(conn.id.clone()), draft).unwrap();
        let (reloaded, warning) = store.load().unwrap();
        assert!(warning.is_none());
        assert_eq!(reloaded.len(), 1);
        assert_eq!(reloaded[0].name, "renamed");
        assert_eq!(reloaded[0].bucket_filter.as_deref(), Some("a,b"));
        assert_eq!(reloaded[0].secret_access_key, "must-not-be-serialized");
        assert_eq!(
            store.keychain.writes, 2,
            "blank edit should reuse the secret"
        );
        store.delete(&conn.id).unwrap();
        assert!(store.load().unwrap().0.is_empty());
        assert!(store.keychain.bundle.is_empty());
    }

    #[test]
    fn ambiguous_or_invalid_metadata_cannot_change_saved_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        let mut duplicate = conn.clone();
        duplicate.access_key_id = "another-account".into();
        let original_bundle = store.keychain.bundle.clone();
        let writes = store.keychain.writes;
        let mut reserved = conn.clone();
        reserved.id = keychain_bundle_account().into();
        for invalid in [
            serde_json::to_string(&[&conn, &duplicate]).unwrap(),
            serde_json::to_string(&[reserved]).unwrap(),
            "truncated".into(),
        ] {
            std::fs::write(&store.path, &invalid).unwrap();
            assert!(store.load().is_err());
            assert!(store.save(None, input("aws")).is_err());
            assert!(store.save(Some(conn.id.clone()), input("custom")).is_err());
            assert!(store.delete(&conn.id).is_err());
            assert_eq!(std::fs::read_to_string(&store.path).unwrap(), invalid);
            assert_eq!(store.keychain.bundle, original_bundle);
            assert_eq!(store.keychain.writes, writes);
        }
    }

    #[tokio::test]
    async fn startup_rejects_truncated_settings_and_recovers_after_repair() {
        use crate::state::AppState;

        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let saved = store.save(None, input("aws")).unwrap();
        let original = std::fs::read(&store.path).unwrap();

        std::fs::write(&store.path, "[").unwrap();
        let (state, _) = AppState::from_connections(store.load());
        assert!(state.list_connections().await.is_err());
        assert_eq!(std::fs::read_to_string(&store.path).unwrap(), "[");

        std::fs::write(&store.path, original).unwrap();
        let (reopened, _) = AppState::from_connections(store.load());
        let list = reopened.list_connections().await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, saved.id);
    }

    #[cfg(unix)]
    #[test]
    fn missing_link_target_is_preserved_when_adding_a_profile() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        std::os::unix::fs::symlink(dir.path().join("unavailable"), &store.path).unwrap();
        assert!(store.load().is_err());
        assert!(store.save(None, input("aws")).is_err());
        assert!(store.path.is_symlink());
        assert_eq!(store.keychain.writes, 0);
    }

    #[test]
    fn existing_metadata_without_revisions_loads_and_rotates() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        let legacy = serde_json::to_string(&[&conn]).unwrap();
        assert!(!legacy.contains("credential_revision"));
        std::fs::write(&store.path, legacy).unwrap();
        assert_eq!(store.load().unwrap().0[0].secret_access_key, "secret");

        let mut draft = input("aws");
        draft.secret_access_key = "replacement".into();
        store.save(Some(conn.id.clone()), draft).unwrap();
        assert_eq!(store.keychain.bundle.len(), 1);
        assert_eq!(store.keychain.bundle[&conn.id], "replacement");
        let file = std::fs::read_to_string(&store.path).unwrap();
        assert!(!file.contains("replacement") && !file.contains("secret"));
    }

    #[test]
    fn error_after_applying_write_restores_the_original_pair() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        let mut draft = input("aws");
        draft.access_key_id = "different".into();
        draft.secret_access_key = "replacement".into();
        store.keychain.error_after_write = Some(store.keychain.writes + 1);
        let error = store.save(Some(conn.id), draft).unwrap_err();
        assert!(error.to_string().contains("late write error"));
        assert!(!store.keychain.bundle.contains_key(PENDING));
        let (list, warning) = store.load().unwrap();
        assert!(warning.is_none());
        assert_eq!(list[0].access_key_id, conn.access_key_id);
        assert_eq!(list[0].secret_access_key, "secret");
    }

    #[test]
    fn interrupted_secret_only_edit_recovers_the_original_on_restart() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        let mut draft = input("aws");
        draft.secret_access_key = "replacement".into();
        store.keychain.interrupt_after_write = Some(store.keychain.writes + 1);
        let interrupted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            store.save(Some(conn.id.clone()), draft).unwrap();
        }));
        assert!(interrupted.is_err());
        assert!(store.keychain.bundle.contains_key(PENDING));
        let (list, warning) = store.load().unwrap();
        assert!(warning.is_none());
        assert_eq!(list[0].secret_access_key, "secret");
        assert_eq!(store.keychain.bundle.len(), 1);
        assert_eq!(store.keychain.bundle[&conn.id], "secret");
    }

    #[test]
    fn failed_cleanup_retries_without_undoing_published_rotation_or_delete() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        let mut draft = input("aws");
        draft.secret_access_key = "replacement".into();
        store.keychain.fail_write = Some(store.keychain.writes + 2);
        store.save(Some(conn.id.clone()), draft).unwrap();
        assert!(store.keychain.bundle.contains_key(PENDING));
        store.keychain.fail_next_write();
        let (list, warning) = store.load().unwrap();
        assert!(warning.is_some());
        assert_eq!(list[0].secret_access_key, "replacement");
        assert!(store.load().unwrap().1.is_none());
        assert!(!store.keychain.bundle.contains_key(PENDING));
        store.keychain.fail_write = Some(store.keychain.writes + 2);
        store.delete(&conn.id).unwrap();
        assert!(store.keychain.bundle.contains_key(PENDING));
        assert!(store.load().unwrap().0.is_empty());
        assert!(store.keychain.bundle.is_empty());
    }

    #[test]
    fn rejected_edit_never_replaces_the_saved_secret() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("custom")).unwrap();
        let mut draft = input("custom");
        draft.endpoint = None;
        draft.secret_access_key = "replacement".into();
        assert!(store.save(Some(conn.id), draft).is_err());
        assert_eq!(store.keychain.writes, 2);
        assert_eq!(store.load().unwrap().0[0].secret_access_key, "secret");
    }

    #[test]
    fn unreadable_keychain_warns_without_erasing_the_profile() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        store.keychain.fail_read_after = Some(store.keychain.writes);
        let (list, warning) = store.load().unwrap();
        assert!(warning.is_some());
        assert_eq!(list[0].id, conn.id);
        assert!(list[0].secret_access_key.is_empty());
        assert_eq!(store.keychain.bundle[&conn.id], "secret");
    }

    #[test]
    fn acknowledged_but_lost_write_keeps_legacy_credentials_and_warns() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        store.keychain.legacy = std::mem::take(&mut store.keychain.bundle);
        store.keychain.lost_write = Some(store.keychain.writes + 1);
        let (list, warning) = store.load().unwrap();
        assert!(warning.is_some());
        assert_eq!(list[0].secret_access_key, "secret");
        assert_eq!(store.keychain.legacy[&conn.id], "secret");
        assert!(store.keychain.bundle.is_empty());
    }

    #[test]
    fn failed_readback_rolls_back_secret_before_publishing_an_edit() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        let mut draft = input("aws");
        draft.secret_access_key = "replacement".into();
        draft.name = "replacement".into();
        store.keychain.fail_read_after = Some(store.keychain.writes + 1);
        let err = store.save(Some(conn.id.clone()), draft).unwrap_err();
        assert!(err.to_string().contains("read failed"));
        assert_eq!(store.keychain.bundle[&conn.id], "secret");
        let (list, warning) = store.load().unwrap();
        assert!(warning.is_none());
        assert_eq!(list[0].name, conn.name);
    }

    #[test]
    fn silently_lost_rollback_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        store.keychain.fail_read_after = Some(store.keychain.writes + 1);
        store.keychain.lost_write = Some(store.keychain.writes + 2);
        let err = store.delete(&conn.id).unwrap_err();
        assert!(err.to_string().contains("restore the previous Keychain"));
        assert_eq!(load_metadata_from(&store.path).unwrap()[0].connection.id, conn.id);
        assert_eq!(store.load().unwrap().0[0].secret_access_key, "secret");
        assert!(!store.keychain.bundle.contains_key(PENDING));
    }

    #[test]
    fn rotating_and_deleting_one_secret_preserves_other_profiles() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let first = store.save(None, input("aws")).unwrap();
        let other = store.save(None, input("custom")).unwrap();
        let mut draft = input("aws");
        draft.secret_access_key = "replacement".into();
        store.save(Some(first.id.clone()), draft).unwrap();
        assert_eq!(store.load().unwrap().0[0].secret_access_key, "replacement");
        store.delete(&first.id).unwrap();
        assert_eq!(store.keychain.bundle, Secrets::from([(other.id, "secret".into())]));
    }

    #[test]
    fn failed_keychain_writes_leave_add_edit_and_delete_unpublished() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        store.keychain.fail_next_write();
        assert!(store.save(None, input("aws")).is_err());
        assert!(!store.path.exists());
        assert!(store.keychain.bundle.is_empty());

        let conn = store.save(None, input("aws")).unwrap();
        let mut draft = input("aws");
        draft.name = "replacement".into();
        draft.secret_access_key = "replacement".into();
        store.keychain.fail_next_write();
        assert!(store.save(Some(conn.id.clone()), draft).is_err());
        store.keychain.fail_next_write();
        assert!(store.delete(&conn.id).is_err());
        let (reloaded, warning) = store.load().unwrap();
        assert!(warning.is_none());
        assert_eq!(reloaded[0].name, "test");
        assert_eq!(reloaded[0].secret_access_key, "secret");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn staging_failure_preserves_the_original_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        store.path = dir.path().join("missing").join("connections.json");
        let before = Secrets::from([("id".into(), "secret".into())]);
        store.keychain.bundle = before.clone();
        assert!(store.commit(&[], "id", &before, &Secrets::new()).is_err());
        assert_eq!(store.keychain.writes, 0);
        assert_eq!(store.keychain.bundle, before);
    }

    #[test]
    fn failed_rename_restores_the_bundle_and_reports_a_failed_rollback() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        // A directory at the destination allows staging, but prevents rename.
        std::fs::create_dir(&store.path).unwrap();
        let before = Secrets::from([("id".into(), "original".into())]);
        let after = Secrets::new();
        store.keychain.bundle = before.clone();
        let err = store.commit(&[], "id", &before, &after).unwrap_err();
        assert!(matches!(err, Error::Io(_)));
        assert_eq!(store.keychain.bundle, before);
        assert_eq!(store.keychain.writes, 2);

        store.keychain.fail_write = Some(store.keychain.writes + 2);
        let err = store.commit(&[], "id", &before, &after).unwrap_err();
        assert!(err.to_string().contains("restore the previous Keychain"));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn migration_retains_every_legacy_entry_until_bundle_write_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        store.save(None, input("aws")).unwrap();
        store.save(None, input("custom")).unwrap();
        let originals = std::mem::take(&mut store.keychain.bundle);
        store.keychain.legacy = originals.clone();
        store.keychain.fail_next_write();

        let (list, warning) = store.load().unwrap();
        assert!(warning.is_some());
        assert!(list.iter().all(|conn| conn.secret_access_key == "secret"));
        assert_eq!(store.keychain.legacy, originals);
        assert!(store.keychain.bundle.is_empty());

        assert!(store.load().unwrap().1.is_none());
        assert_eq!(store.keychain.bundle, originals);
        assert!(store.keychain.legacy.is_empty());
    }

    #[test]
    fn blank_edit_only_cleans_up_legacy_secret_after_verified_migration() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        store.keychain.legacy = std::mem::take(&mut store.keychain.bundle);
        let mut draft = input("aws");
        draft.secret_access_key.clear();
        store.keychain.fail_next_write();
        assert!(store.save(Some(conn.id.clone()), draft.clone()).is_err());
        assert_eq!(store.keychain.legacy[&conn.id], "secret");
        store.save(Some(conn.id.clone()), draft).unwrap();
        assert_eq!(store.keychain.bundle[&conn.id], "secret");
        assert!(store.keychain.legacy.is_empty());
    }

    #[test]
    fn failed_legacy_cleanup_during_edit_surfaces_before_publishing_changes() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        store.keychain.legacy = std::mem::take(&mut store.keychain.bundle);
        store.keychain.fail_cleanup = true;
        let mut draft = input("aws");
        draft.name = "replacement".into();
        draft.secret_access_key = "replacement".into();
        let err = store.save(Some(conn.id), draft).unwrap_err();
        assert!(err.to_string().contains("cleanup failed"));
        let (list, _) = store.load().unwrap();
        assert_eq!(list[0].name, conn.name);
        assert_eq!(list[0].secret_access_key, "secret");
    }

    #[test]
    fn failed_legacy_cleanup_keeps_the_profile_and_its_secret() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = store(&dir);
        let conn = store.save(None, input("aws")).unwrap();
        store.keychain.legacy = std::mem::take(&mut store.keychain.bundle);
        store.keychain.fail_cleanup = true;
        assert!(store.delete(&conn.id).is_err());
        assert_eq!(store.keychain.legacy[&conn.id], "secret");
        assert_eq!(store.load().unwrap().0[0].secret_access_key, "secret");
        store.keychain.fail_cleanup = false;
        store.delete(&conn.id).unwrap();
        assert!(store.keychain.legacy.is_empty());
        assert!(store.keychain.bundle.is_empty());
    }
}
