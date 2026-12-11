use std::{collections::BTreeMap, error::Error, fmt};

use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::Serialize;

use crate::Ledger;

/// Public metadata. A connection's verifier never enters serializable responses.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ClientConnection {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub revision: i64,
    pub created_at: i64,
    pub rotated_at: Option<i64>,
    pub disabled_at: Option<i64>,
    pub free_only: bool,
    pub archived: bool,
    pub allowed_models: Option<Vec<String>>,
}

pub struct ClientConnectionRecord {
    pub connection: ClientConnection,
    pub secret_hash: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ClientReceiptSummary {
    pub request_id: String,
    pub ts: i64,
    pub outcome: String,
    pub provider: String,
    pub served_model: Option<String>,
}

/// A reserved verifier for an owned CLI file. Only finished grants enter admission.
pub struct PendingClientMigration {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub secret_hash: String,
}

#[derive(Debug)]
pub enum ClientConnectionError {
    NotFound,
    Conflict,
    Storage(rusqlite::Error),
}

impl fmt::Display for ClientConnectionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound => f.write_str("application connection does not exist"),
            Self::Conflict => f.write_str("application connection conflicts with current state"),
            Self::Storage(error) => write!(f, "application connection storage error: {error}"),
        }
    }
}

impl Error for ClientConnectionError {}

impl From<rusqlite::Error> for ClientConnectionError {
    fn from(error: rusqlite::Error) -> Self {
        match &error {
            rusqlite::Error::SqliteFailure(e, _)
                if matches!(
                    e.extended_code,
                    rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY
                        | rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                ) =>
            {
                Self::Conflict
            }
            _ => Self::Storage(error),
        }
    }
}

const SCHEMA: &str = "
    CREATE TABLE client_auth_mode (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        mode TEXT NOT NULL CHECK(mode IN ('compat', 'registered'))
    );
    CREATE TABLE client_connections (
        id TEXT NOT NULL PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision >= 1),
        created_at INTEGER NOT NULL,
        rotated_at INTEGER,
        disabled_at INTEGER,
        credential_hash TEXT UNIQUE CHECK(credential_hash IS NULL OR
            (length(credential_hash) = 64 AND credential_hash NOT GLOB '*[^0-9a-f]*')),
        CHECK((disabled_at IS NULL) = (credential_hash IS NOT NULL))
    );";

const MIGRATION_SCHEMA: &str = "
    CREATE TABLE pending_client_migrations (
        id TEXT NOT NULL PRIMARY KEY,
        kind TEXT NOT NULL UNIQUE CHECK(kind IN ('claude-code','codex','opencode','gemini')),
        name TEXT NOT NULL,
        credential_hash TEXT NOT NULL UNIQUE CHECK(
            length(credential_hash) = 64 AND credential_hash NOT GLOB '*[^0-9a-f]*')
    );
    CREATE UNIQUE INDEX idx_managed_client_kind ON client_connections(kind)
        WHERE kind IN ('claude-code','codex','opencode','gemini');";

pub(super) fn migrate(tx: &Transaction<'_>, fresh_mode: &str) -> rusqlite::Result<()> {
    let version: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let auth_tables: i64 = tx.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type='table'
           AND name IN ('client_auth_mode','client_connections','pending_client_migrations')",
        [],
        |row| row.get(0),
    )?;
    match (version, auth_tables) {
        (0, 0) => {
            // Check before the legacy tables are created by Ledger::open's migration.
            let upgraded: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table'
                   AND name IN ('usage','decisions','router_state','quota_points'))",
                [],
                |row| row.get(0),
            )?;
            tx.execute_batch(SCHEMA)?;
            tx.execute(
                "INSERT INTO client_auth_mode(singleton, mode) VALUES (1, ?1)",
                [if upgraded { "compat" } else { fresh_mode }],
            )?;
        }
        (1, 2) => {
            read_mode(tx)?;
        }
        (5, 3) => {
            read_mode(tx)?;
            tx.prepare("SELECT free_only,archived,allowed_models FROM client_connections LIMIT 0")?;
            return super::client_budget::check_schema(tx);
        }
        (4, 3) => {
            read_mode(tx)?;
            tx.prepare("SELECT free_only FROM client_connections LIMIT 0")?;
            super::client_budget::check_schema(tx)?;
            return migrate_models(tx);
        }
        (3, 3) => {
            read_mode(tx)?;
            super::client_budget::check_schema(tx)?;
            return migrate_cost_scope(tx);
        }
        (2, 3) => {
            read_mode(tx)?;
            super::client_budget::migrate(tx)?;
            return migrate_cost_scope(tx);
        }
        // A missing table/row or an unknown future schema must never reopen legacy auth.
        _ => return Err(rusqlite::Error::InvalidQuery),
    }
    tx.execute_batch(MIGRATION_SCHEMA)?;
    super::client_budget::migrate(tx)?;
    migrate_cost_scope(tx)
}

fn migrate_cost_scope(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    // A binary that cannot read this scope must refuse to open the ledger.
    tx.execute_batch(
        "ALTER TABLE client_connections ADD COLUMN free_only INTEGER NOT NULL
           DEFAULT 0 CHECK(free_only IN (0,1));
         PRAGMA user_version=4;",
    )?;
    migrate_models(tx)
}
fn migrate_models(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch("ALTER TABLE client_connections ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1));
        ALTER TABLE client_connections ADD COLUMN allowed_models TEXT; PRAGMA user_version=5;")
}

fn read_mode(conn: &Connection) -> rusqlite::Result<String> {
    conn.query_row(
        "SELECT mode FROM client_auth_mode WHERE singleton=1 AND mode IN ('compat','registered')",
        [],
        |row| row.get(0),
    )
}

fn metadata(row: &Row<'_>) -> rusqlite::Result<ClientConnection> {
    let free_only = match row.get::<_, i64>("free_only")? {
        0 => false,
        1 => true,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(ClientConnection {
        id: row.get("id")?,
        name: row.get("name")?,
        kind: row.get("kind")?,
        revision: row.get("revision")?,
        created_at: row.get("created_at")?,
        rotated_at: row.get("rotated_at")?,
        disabled_at: row.get("disabled_at")?,
        free_only,
        archived: row.get("archived")?,
        allowed_models: {
            let raw: Option<String> = row.get("allowed_models")?;
            let list: Option<Vec<String>> = raw
                .map(|v| serde_json::from_str(&v).map_err(|_| rusqlite::Error::InvalidQuery))
                .transpose()?;
            if !manifest::client_budget::valid_models(list.as_deref()) {
                return Err(rusqlite::Error::InvalidQuery);
            }
            list
        },
    })
}

fn get_connection(conn: &Connection, id: &str) -> Result<ClientConnection, ClientConnectionError> {
    conn.query_row(
        "SELECT * FROM client_connections WHERE id=?1",
        [id],
        metadata,
    )
    .optional()?
    .ok_or(ClientConnectionError::NotFound)
}

impl Ledger {
    /// One indexed lookup per registered grant, including disabled grants. Usage rows,
    /// legacy agent labels and model-list reads do not establish a message receipt.
    pub fn latest_client_receipts(
        &self,
    ) -> rusqlite::Result<BTreeMap<String, ClientReceiptSummary>> {
        let mut stmt = self.conn.prepare(
            "SELECT c.id, d.request_id, d.ts, d.outcome, d.provider, d.served_model
             FROM client_connections AS c JOIN decisions AS d ON d.rowid = (
               SELECT rowid FROM decisions WHERE client_id = c.id AND request_id IS NOT NULL
               ORDER BY ts DESC, rowid DESC LIMIT 1)",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                ClientReceiptSummary {
                    request_id: r.get(1)?,
                    ts: r.get(2)?,
                    outcome: r.get(3)?,
                    provider: r.get(4)?,
                    served_model: r.get(5)?,
                },
            ))
        })?;
        rows.collect()
    }

    pub fn client_mode(&self) -> rusqlite::Result<String> {
        read_mode(&self.conn)
    }

    pub fn client_records(&self) -> rusqlite::Result<Vec<ClientConnectionRecord>> {
        let mut stmt = self
            .conn
            .prepare("SELECT * FROM client_connections ORDER BY created_at, id")?;
        let rows = stmt.query_map([], |row| {
            Ok(ClientConnectionRecord {
                connection: metadata(row)?,
                secret_hash: row.get("credential_hash")?,
            })
        })?;
        rows.collect()
    }

    /// Reads no credential verifiers, history or usage counters.
    pub fn manual_client_policies(
        &self,
    ) -> rusqlite::Result<Vec<(ClientConnection, crate::client_budget::Policy)>> {
        let mut stmt=self.conn.prepare("SELECT c.id,c.name,c.kind,c.revision,c.created_at,c.rotated_at,c.disabled_at,c.free_only,c.archived,c.allowed_models,b.policy
          FROM client_connections c LEFT JOIN client_budget_config b ON c.id=b.client WHERE c.kind='generic' ORDER BY c.id")?;
        let rows = stmt.query_map([], |row| {
            let encoded: Option<String> = row.get("policy")?;
            let policy = encoded
                .map(|s| {
                    serde_json::from_str::<crate::client_budget::Policy>(&s)
                        .map_err(|_| rusqlite::Error::InvalidQuery)
                })
                .transpose()?
                .unwrap_or_default();
            if !policy.valid() {
                return Err(rusqlite::Error::InvalidQuery);
            }
            Ok((metadata(row)?, policy))
        })?;
        rows.collect()
    }

    pub fn create_client(
        &mut self,
        id: &str,
        name: &str,
        hash: &str,
        now: i64,
    ) -> Result<ClientConnection, ClientConnectionError> {
        self.create_protected_client(
            &manifest::client_budget::ManualApp {
                id: id.into(),
                name: name.into(),
                disabled: false,
                free_only: false,
                archived: false,
                allowed_models: None,
                policy: Default::default(),
            },
            hash,
            now,
        )
    }

    /// Publish a usable key only after all limits have been committed.
    pub fn create_protected_client(
        &mut self,
        app: &manifest::client_budget::ManualApp,
        hash: &str,
        now: i64,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let id = &app.id;
        let policy = &app.policy;
        let models = app
            .allowed_models
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        if app.disabled || !app.valid() {
            return Err(ClientConnectionError::Conflict);
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let inserted = tx.execute(
            "INSERT INTO client_connections (id, name, kind, revision, credential_hash, created_at, free_only, archived, allowed_models)
               SELECT ?1, ?2, 'generic', 1, ?3, ?4, ?5, ?6, ?7
               WHERE NOT EXISTS (SELECT 1 FROM pending_client_migrations
                                  WHERE id=?1 OR credential_hash=?3)",
            params![id, app.name, hash, now, app.free_only,app.archived,models],
        )?;
        if inserted != 1 {
            return Err(ClientConnectionError::Conflict);
        }
        if policy != &crate::client_budget::Policy::default() {
            let encoded =
                serde_json::to_string(policy).map_err(|_| rusqlite::Error::InvalidQuery)?;
            tx.execute(
                "INSERT INTO client_budget_config(client,revision,policy) VALUES(?1,1,?2)",
                params![id, encoded],
            )?;
        }
        let connection = get_connection(&tx, id)?;
        tx.commit()?;
        Ok(connection)
    }

    pub fn archive_client(
        &mut self,
        id: &str,
        revision: i64,
        archived: bool,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = get_connection(&tx, id)?;
        if row.revision != revision {
            return Err(ClientConnectionError::Conflict);
        }
        if row.archived != archived {
            tx.execute(
                "UPDATE client_connections SET archived=?2,revision=revision+1 WHERE id=?1",
                params![id, archived],
            )?;
        }
        let row = get_connection(&tx, id)?;
        tx.commit()?;
        Ok(row)
    }
    pub fn set_client_models(
        &mut self,
        id: &str,
        revision: i64,
        models: Option<&[String]>,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = get_connection(&tx, id)?;
        if row.kind != "generic"
            || row.disabled_at.is_some()
            || row.revision != revision
            || !manifest::client_budget::valid_models(models)
        {
            return Err(ClientConnectionError::Conflict);
        }
        if row.allowed_models.as_deref() != models {
            let json = models
                .map(serde_json::to_string)
                .transpose()
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            tx.execute(
                "UPDATE client_connections SET allowed_models=?2,revision=revision+1 WHERE id=?1",
                params![id, json],
            )?;
        }
        let row = get_connection(&tx, id)?;
        tx.commit()?;
        Ok(row)
    }
    /// Renaming only changes the label. Rotation, counters and credential verification stay intact.
    pub fn rename_client(
        &mut self,
        id: &str,
        expected_revision: i64,
        name: &str,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = get_connection(&tx, id)?;
        if current.kind != "generic"
            || current.revision != expected_revision
            || name.trim().is_empty()
            || name.chars().count() > 80
            || name.contains(char::is_control)
        {
            return Err(ClientConnectionError::Conflict);
        }
        if current.name != name {
            tx.execute(
                "UPDATE client_connections SET name=?2,revision=revision+1 WHERE id=?1",
                params![id, name],
            )?;
        }
        let updated = get_connection(&tx, id)?;
        tx.commit()?;
        Ok(updated)
    }
    pub fn mutate_client(
        &mut self,
        id: &str,
        expected_revision: i64,
        new_hash: Option<&str>,
        now: i64,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = get_connection(&tx, id)?;
        if current.disabled_at.is_some()
            && new_hash.is_none()
            && (expected_revision == current.revision
                || Some(expected_revision) == current.revision.checked_sub(1))
        {
            tx.commit()?;
            return Ok(current);
        }
        if current.disabled_at.is_some() || current.revision != expected_revision {
            return Err(ClientConnectionError::Conflict);
        }
        let updated = tx.execute(
            "UPDATE client_connections SET revision=revision+1, credential_hash=?3,
               rotated_at=CASE WHEN ?3 IS NOT NULL THEN ?4 ELSE rotated_at END,
               disabled_at=CASE WHEN ?3 IS NULL THEN ?4 ELSE NULL END
             WHERE id=?1 AND revision=?2 AND disabled_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM pending_client_migrations WHERE credential_hash=?3)",
            params![id, expected_revision, new_hash, now],
        )?;
        if updated != 1 {
            return Err(ClientConnectionError::Conflict);
        }
        let connection = get_connection(&tx, id)?;
        tx.commit()?;
        Ok(connection)
    }

    pub fn set_client_cost_scope(
        &mut self,
        id: &str,
        expected_revision: i64,
        free_only: bool,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = get_connection(&tx, id)?;
        if current.disabled_at.is_some() || current.revision != expected_revision {
            return Err(ClientConnectionError::Conflict);
        }
        if current.free_only == free_only {
            return Ok(current);
        }
        tx.execute(
            "UPDATE client_connections SET free_only=?2, revision=revision+1 WHERE id=?1",
            params![id, free_only],
        )?;
        let updated = get_connection(&tx, id)?;
        tx.commit()?;
        Ok(updated)
    }

    pub fn pending_client_migrations(&self) -> rusqlite::Result<Vec<PendingClientMigration>> {
        let mut stmt = self.conn.prepare(
            "SELECT id,kind,name,credential_hash FROM pending_client_migrations ORDER BY kind",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(PendingClientMigration {
                id: r.get(0)?,
                kind: r.get(1)?,
                name: r.get(2)?,
                secret_hash: r.get(3)?,
            })
        })?;
        rows.collect()
    }

    /// Reserve an ID and verifier before touching the CLI file. A still-legacy file can be
    /// retried after a crash by replacing precisely the reservation the caller inspected.
    pub fn stage_client_migration(
        &mut self,
        id: &str,
        kind: &str,
        name: &str,
        new_hash: &str,
        expected_pending_hash: Option<&str>,
    ) -> Result<(), ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if read_mode(&tx)? != "compat" {
            return Err(ClientConnectionError::Conflict);
        }
        let collides: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM client_connections
                            WHERE id=?1 OR kind=?2 OR credential_hash=?3)",
            params![id, kind, new_hash],
            |r| r.get(0),
        )?;
        if collides {
            return Err(ClientConnectionError::Conflict);
        }
        match expected_pending_hash {
            None => {
                tx.execute(
                    "INSERT INTO pending_client_migrations(id,kind,name,credential_hash)
                       VALUES(?1,?2,?3,?4)",
                    params![id, kind, name, new_hash],
                )?;
            }
            Some(expected) => {
                let updated = tx.execute(
                    "UPDATE pending_client_migrations SET credential_hash=?4
                       WHERE id=?1 AND kind=?2 AND credential_hash=?3",
                    params![id, kind, expected, new_hash],
                )?;
                if updated != 1 {
                    return Err(ClientConnectionError::Conflict);
                }
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Publish only the verified file's credential. Clearing its pending reservation is
    /// part of the same commit, so reopening sees exactly one of the two states.
    pub fn finish_client_migration(
        &mut self,
        id: &str,
        expected_hash: &str,
        now: i64,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let inserted = tx.execute(
            "INSERT INTO client_connections(id,kind,name,revision,created_at,credential_hash)
                SELECT id,kind,name,1,?3,credential_hash FROM pending_client_migrations
                WHERE id=?1 AND credential_hash=?2 AND
                    (SELECT mode FROM client_auth_mode WHERE singleton=1)='compat'",
            params![id, expected_hash, now],
        )?;
        if inserted != 1 {
            return Err(ClientConnectionError::Conflict);
        }
        tx.execute("DELETE FROM pending_client_migrations WHERE id=?1", [id])?;
        let connection = get_connection(&tx, id)?;
        tx.commit()?;
        Ok(connection)
    }

    pub fn discard_client_migration(
        &mut self,
        id: &str,
        expected_hash: &str,
    ) -> Result<(), ClientConnectionError> {
        let deleted = self.conn.execute(
            "DELETE FROM pending_client_migrations WHERE id=?1 AND credential_hash=?2",
            params![id, expected_hash],
        )?;
        if deleted != 1 {
            return Err(ClientConnectionError::Conflict);
        }
        Ok(())
    }

    pub fn set_client_mode(
        &mut self,
        expected: &str,
        next: &str,
    ) -> Result<(), ClientConnectionError> {
        if expected != "compat" || next != "registered" {
            return Err(ClientConnectionError::Conflict);
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if tx.execute(
            "UPDATE client_auth_mode SET mode=?1 WHERE singleton=1 AND mode=?2
               AND NOT EXISTS (SELECT 1 FROM pending_client_migrations)",
            params![next, expected],
        )? != 1
            && read_mode(&tx)? != next
        {
            return Err(ClientConnectionError::Conflict);
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn with_database(f: impl FnOnce(&std::path::Path)) {
        let root = std::env::temp_dir().join(format!(
            "aubridge-client-connections-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&root).unwrap();
        f(&root.join("ledger.sqlite"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn version_three_keeps_grants_and_usage_and_persists_application_cost_scope() {
        with_database(|path| {
            let hash = "a".repeat(64);
            let mut legacy = Connection::open(path).unwrap();
            let tx = legacy.transaction().unwrap();
            tx.execute_batch(SCHEMA).unwrap();
            tx.execute_batch(MIGRATION_SCHEMA).unwrap();
            super::super::client_budget::migrate(&tx).unwrap();
            tx.execute("INSERT INTO client_auth_mode VALUES(1,'registered')", [])
                .unwrap();
            tx.execute(
                "INSERT INTO client_connections(id,name,kind,revision,created_at,credential_hash)
                 VALUES('a','Chat','generic',3,1,?1)",
                [&hash],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO client_budget_daily VALUES('a',0,2,32,0,0,0,2)",
                [],
            )
            .unwrap();
            tx.commit().unwrap();
            drop(legacy);

            let mut db = Ledger::open_personal(path).unwrap();
            let before = db.client_records().unwrap().pop().unwrap();
            assert!(!before.connection.free_only);
            assert_eq!(before.secret_hash.as_deref(), Some(hash.as_str()));
            assert_eq!(db.client_budgets(60).unwrap()["a"].day.tokens, 32);
            let changed = db.set_client_cost_scope("a", 3, true).unwrap();
            assert_eq!(changed.revision, 4);
            assert!(db.set_client_cost_scope("a", 3, false).is_err());
            assert_eq!(db.client_records().unwrap()[0].secret_hash, Some(hash));
            let rotated = db
                .mutate_client("a", changed.revision, Some(&"b".repeat(64)), 60)
                .unwrap();
            assert!(rotated.free_only);
            drop(db);

            let mut db = Ledger::open_personal(path).unwrap();
            assert!(db.client_records().unwrap()[0].connection.free_only);
            assert_eq!(db.client_budget("a", 61).unwrap().day.calls, 2);
            let disabled = db.mutate_client("a", rotated.revision, None, 61).unwrap();
            assert!(db
                .set_client_cost_scope("a", disabled.revision, false)
                .is_err());
        });
    }

    #[test]
    fn v4_registered_connections_keep_verifier_limits_and_usage_on_v5() {
        with_database(|path| {
            let hash = "e".repeat(64);
            let mut old = Connection::open(path).unwrap();
            let tx = old.transaction().unwrap();
            tx.execute_batch(SCHEMA).unwrap();
            tx.execute_batch(MIGRATION_SCHEMA).unwrap();
            super::super::client_budget::migrate(&tx).unwrap();
            tx.execute_batch("ALTER TABLE client_connections ADD COLUMN free_only INTEGER NOT NULL DEFAULT 0 CHECK(free_only IN (0,1)); PRAGMA user_version=4; INSERT INTO client_auth_mode VALUES(1,'registered');").unwrap();
            tx.execute("INSERT INTO client_connections(id,name,kind,revision,created_at,credential_hash,free_only) VALUES('app','Notes','generic',3,1,?1,1)",[&hash]).unwrap();
            let policy = manifest::client_budget::Policy {
                daily_calls: Some(2),
                ..Default::default()
            };
            tx.execute(
                "INSERT INTO client_budget_config(client,revision,policy) VALUES('app',7,?1)",
                [serde_json::to_string(&policy).unwrap()],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO client_budget_daily VALUES('app',0,1,16,0,0,0,1)",
                [],
            )
            .unwrap();
            tx.commit().unwrap();
            drop(old);
            let db = Ledger::open_personal(path).unwrap();
            assert_eq!(
                db.conn
                    .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                    .unwrap(),
                5
            );
            let row = db.client_records().unwrap().pop().unwrap();
            assert_eq!(row.secret_hash, Some(hash));
            assert_eq!(row.connection.revision, 3);
            assert!(
                row.connection.free_only
                    && !row.connection.archived
                    && row.connection.allowed_models.is_none()
            );
            let budget = db.client_budget("app", 61).unwrap();
            assert_eq!(
                (
                    budget.revision,
                    budget.policy.daily_calls,
                    budget.day.calls,
                    budget.day.tokens
                ),
                (7, Some(2), 1, 16)
            );
        });
    }

    #[test]
    fn latest_client_receipts_follow_authenticated_id_and_clear_with_history() {
        with_database(|path| {
            let mut db = Ledger::open_personal(path).unwrap();
            db.create_client("a", "Chat", &"a".repeat(64), 1).unwrap();
            db.create_client("b", "Chat", &"b".repeat(64), 1).unwrap();
            db.create_client("unused", "Chat", &"c".repeat(64), 1)
                .unwrap();
            let request =
                |client: Option<&str>, id: &str, ts, outcome: &str| crate::CompletedRequest {
                    decision: crate::DecisionRecord {
                        client_id: client.map(str::to_owned),
                        request_id: Some(id.into()),
                        ts,
                        agent: "a".into(),
                        outcome: outcome.into(),
                        attempts: "[]".into(),
                        ..Default::default()
                    },
                    usage: vec![],
                };
            db.record_requests(&[
                request(Some("a"), "a1", 2, "ok"),
                request(Some("a"), "a2", 2, "no-candidate"),
                request(Some("b"), "b1", 3, "ok"),
                request(None, "legacy", 4, "ok"),
            ])
            .unwrap();
            db.mutate_client("a", 1, None, 5).unwrap();
            let rows = db.latest_client_receipts().unwrap();
            assert_eq!(rows.len(), 2);
            assert_eq!(
                (&rows["a"].request_id[..], &rows["a"].outcome[..]),
                ("a2", "no-candidate")
            );
            assert_eq!(rows["b"].request_id, "b1");
            db.clear_request_history(&[]).unwrap();
            assert!(db.latest_client_receipts().unwrap().is_empty());
        });
    }

    #[test]
    fn staged_wiring_is_recoverable_and_blocks_mode_switch_until_verified() {
        with_database(|path| {
            // The v1 schema already holds independent application grants.
            let v1 = Connection::open(path).unwrap();
            v1.execute_batch(SCHEMA).unwrap();
            v1.execute("INSERT INTO client_auth_mode VALUES(1,'compat')", [])
                .unwrap();
            v1.execute(
                "INSERT INTO client_connections(id,kind,name,revision,created_at,credential_hash)
                 VALUES('manual','generic','Manual',1,1,?1)",
                ["c".repeat(64)],
            )
            .unwrap();
            v1.pragma_update(None, "user_version", 1).unwrap();
            drop(v1);

            let first = "a".repeat(64);
            let target = "b".repeat(64);
            let mut db = Ledger::open_personal(path).unwrap();
            db.stage_client_migration("tool", "codex", "Codex", &first, None)
                .unwrap();
            drop(db);

            let mut db = Ledger::open_personal(path).unwrap();
            assert_eq!(db.client_records().unwrap().len(), 1);
            assert_eq!(
                db.pending_client_migrations().unwrap()[0].secret_hash,
                first
            );
            assert!(matches!(
                db.set_client_mode("compat", "registered"),
                Err(ClientConnectionError::Conflict)
            ));
            assert!(matches!(
                db.create_client("tool", "Another", &target, 1),
                Err(ClientConnectionError::Conflict)
            ));
            assert!(matches!(
                db.stage_client_migration("other", "codex", "Codex", &target, None),
                Err(ClientConnectionError::Conflict)
            ));
            assert!(matches!(
                db.stage_client_migration("tool", "codex", "Codex", &target, Some(&target)),
                Err(ClientConnectionError::Conflict)
            ));
            db.stage_client_migration("tool", "codex", "Codex", &target, Some(&first))
                .unwrap();
            assert!(matches!(
                db.finish_client_migration("tool", &first, 2),
                Err(ClientConnectionError::Conflict)
            ));
            assert!(matches!(
                db.discard_client_migration("tool", &first),
                Err(ClientConnectionError::Conflict)
            ));
            assert!(matches!(
                db.mutate_client("manual", 1, Some(&target), 2),
                Err(ClientConnectionError::Conflict)
            ));
            drop(db);

            let mut db = Ledger::open_personal(path).unwrap();
            let activated = db.finish_client_migration("tool", &target, 3).unwrap();
            assert_eq!(activated.kind, "codex");
            assert!(db.pending_client_migrations().unwrap().is_empty());
            db.mutate_client("tool", activated.revision, None, 4)
                .unwrap();
            assert!(matches!(
                db.stage_client_migration("fresh-id", "codex", "Codex", &first, None),
                Err(ClientConnectionError::Conflict)
            ));
            db.stage_client_migration("other", "gemini", "Gemini", &first, None)
                .unwrap();
            db.discard_client_migration("other", &first).unwrap();
            db.set_client_mode("compat", "registered").unwrap();
            drop(db);

            let mut db = Ledger::open_personal(path).unwrap();
            assert_eq!(db.client_mode().unwrap(), "registered");
            assert!(db.pending_client_migrations().unwrap().is_empty());
            let records = db.client_records().unwrap();
            assert_eq!(records.len(), 2);
            assert!(records.iter().any(|r| r.connection.id == "tool"
                && r.connection.disabled_at.is_some()
                && r.secret_hash.is_none()));
            assert!(matches!(
                db.stage_client_migration("fresh", "gemini", "Gemini", &first, None),
                Err(ClientConnectionError::Conflict)
            ));
        });
    }

    #[test]
    fn mutations_survive_reopen_and_clear_without_reviving_old_verifiers() {
        with_database(|path| {
            let mut db = Ledger::open_personal(path).unwrap();
            assert_eq!(db.client_mode().unwrap(), "registered");
            let hash_a = "a".repeat(64);
            let hash_b = "b".repeat(64);
            let rotated = "c".repeat(64);
            let a = db.create_client("a", "同名", &hash_a, 1).unwrap();
            assert!(matches!(
                db.create_client("a", "重试", &rotated, 1),
                Err(ClientConnectionError::Conflict)
            ));
            assert!(matches!(
                db.create_client("b", "同名", &hash_a, 1),
                Err(ClientConnectionError::Conflict)
            ));
            db.create_client("b", "同名", &hash_b, 1).unwrap();
            assert!(matches!(
                db.mutate_client("missing", 1, None, 1),
                Err(ClientConnectionError::NotFound)
            ));
            let a_rotated = db
                .mutate_client("a", a.revision, Some(&rotated), 2)
                .unwrap();
            assert_eq!(a_rotated.rotated_at, Some(2));
            assert!(matches!(
                db.mutate_client("a", a.revision, None, 2),
                Err(ClientConnectionError::Conflict)
            ));
            let disabled = db.mutate_client("a", a_rotated.revision, None, 3).unwrap();
            assert_eq!(
                db.mutate_client("a", a_rotated.revision, None, 4).unwrap(),
                disabled
            );
            assert!(matches!(
                db.mutate_client("a", disabled.revision, Some(&rotated), 4),
                Err(ClientConnectionError::Conflict)
            ));
            db.clear_request_history(&[]).unwrap();
            drop(db);
            let reopened = Ledger::open(path).unwrap();
            assert_eq!(reopened.client_mode().unwrap(), "registered");
            let records = reopened.client_records().unwrap();
            assert_eq!(records.len(), 2);
            assert_eq!(records[0].connection, disabled);
            assert_eq!(records[0].secret_hash, None);
            assert_eq!(records[1].connection.id, "b");
            assert_eq!(records[1].secret_hash.as_ref(), Some(&hash_b));
            assert!(!serde_json::to_string(&records[1].connection)
                .unwrap()
                .contains(&hash_b));
        });
    }

    #[test]
    fn upgrade_legacy_schema_once_and_reject_incomplete_mode_storage() {
        with_database(|path| {
            let old = Connection::open(path).unwrap();
            old.execute_batch("CREATE TABLE quota_points(provider TEXT,window TEXT,at INTEGER,left REAL,resets_at INTEGER,PRIMARY KEY(provider,window,at))").unwrap();
            drop(old);
            let mut db = Ledger::open_personal(path).unwrap();
            assert_eq!(db.client_mode().unwrap(), "compat");
            db.set_client_mode("compat", "registered").unwrap();
            db.set_client_mode("compat", "registered").unwrap();
            assert!(matches!(
                db.set_client_mode("registered", "compat"),
                Err(ClientConnectionError::Conflict)
            ));
            drop(db);
            let db = Ledger::open_personal(path).unwrap();
            assert_eq!(db.client_mode().unwrap(), "registered");
            db.conn.execute("DELETE FROM client_auth_mode", []).unwrap();
            drop(db);
            assert!(Ledger::open_personal(path).is_err());
            let corrupt = Connection::open(path).unwrap();
            corrupt
                .execute_batch("DROP TABLE client_auth_mode; DROP TABLE client_connections;")
                .unwrap();
            drop(corrupt);
            assert!(Ledger::open(path).is_err());
        });
    }
}
