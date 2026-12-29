use std::{collections::BTreeMap, error::Error, fmt};

use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::Serialize;

use crate::{client_budget::Policy, Ledger};
use manifest::client_budget::ManualApp;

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
    pub expires_at: Option<i64>,
    pub paused: bool,
    pub free_only: bool,
    pub archived: bool,
    pub allowed_models: Option<Vec<String>>,
}

impl ClientConnection {
    pub fn active_at(&self, now: i64) -> bool {
        !self.paused && self.disabled_at.is_none() && self.expires_at.is_none_or(|ts| now < ts)
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProfileTarget {
    pub id: String,
    pub expected_revision: i64,
    pub expected_budget_revision: u64,
}

pub struct CopyClientProtection<'a> {
    pub source_id: &'a str,
    pub source_revision: i64,
    pub source_budget_revision: u64,
    pub target_id: &'a str,
    pub target_name: &'a str,
    pub target_hash: &'a str,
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
    /// A reconnect replaces exactly this revision; None reserves a new connection.
    pub expected_revision: Option<i64>,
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
        (8, 3) => {
            read_mode(tx)?;
            tx.prepare("SELECT free_only,archived,allowed_models,expires_at,paused FROM client_connections LIMIT 0")?;
            tx.prepare("SELECT expected_revision FROM pending_client_migrations LIMIT 0")?;
            return super::client_budget::check_schema(tx);
        }
        (7, 3) => {
            read_mode(tx)?;
            tx.prepare("SELECT free_only,archived,allowed_models,expires_at,paused FROM client_connections LIMIT 0")?;
            super::client_budget::check_schema(tx)?;
            return migrate_pending_reconnect(tx);
        }
        (6, 3) => {
            read_mode(tx)?;
            tx.prepare("SELECT free_only,archived,allowed_models,expires_at FROM client_connections LIMIT 0")?;
            super::client_budget::check_schema(tx)?;
            return migrate_pause(tx);
        }
        (5, 3) => {
            read_mode(tx)?;
            tx.prepare("SELECT free_only,archived,allowed_models FROM client_connections LIMIT 0")?;
            super::client_budget::check_schema(tx)?;
            return migrate_expiry(tx);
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
        ALTER TABLE client_connections ADD COLUMN allowed_models TEXT; PRAGMA user_version=5;")?;
    migrate_expiry(tx)
}

fn migrate_expiry(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "ALTER TABLE client_connections ADD COLUMN expires_at INTEGER
        CHECK(expires_at IS NULL OR (kind='generic' AND expires_at > 0));
        PRAGMA user_version=6;",
    )?;
    migrate_pause(tx)
}

fn migrate_pause(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "ALTER TABLE client_connections ADD COLUMN paused INTEGER NOT NULL DEFAULT 0
        CHECK (paused IN (0,1) AND (paused=0 OR (kind='generic' AND disabled_at IS NULL)));
        PRAGMA user_version=7;",
    )?;
    migrate_pending_reconnect(tx)
}

fn migrate_pending_reconnect(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "ALTER TABLE pending_client_migrations ADD COLUMN expected_revision INTEGER
        CHECK(expected_revision IS NULL OR expected_revision >= 1);
        PRAGMA user_version=8;",
    )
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
        expires_at: row.get("expires_at")?,
        paused: row.get("paused")?,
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

fn transaction_time(tx: &Transaction<'_>, as_of: Option<i64>) -> rusqlite::Result<i64> {
    tx.query_row("SELECT COALESCE(?1,unixepoch())", [as_of], |row| row.get(0))
}

fn insert_protected_client(
    tx: &Transaction<'_>,
    app: &ManualApp,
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
    if app.disabled || !app.valid() || app.expires_at.is_some_and(|ts| now >= ts) {
        return Err(ClientConnectionError::Conflict);
    }
    let inserted = tx.execute(
        "INSERT INTO client_connections (id, name, kind, revision, credential_hash, created_at, free_only, archived, allowed_models, expires_at, paused)
               SELECT ?1, ?2, 'generic', 1, ?3, ?4, ?5, ?6, ?7, ?8, ?9
               WHERE NOT EXISTS (SELECT 1 FROM pending_client_migrations
                                  WHERE id=?1 OR credential_hash=?3)",
        params![id, app.name, hash, now, app.free_only, app.archived, models, app.expires_at, app.paused],
    )?;
    if inserted != 1 {
        return Err(ClientConnectionError::Conflict);
    }
    if policy != &Policy::default() {
        let encoded = serde_json::to_string(policy).map_err(|_| rusqlite::Error::InvalidQuery)?;
        tx.execute(
            "INSERT INTO client_budget_config(client,revision,policy) VALUES(?1,1,?2)",
            params![id, encoded],
        )?;
    }
    get_connection(tx, id)
}

fn decode_policy(encoded: Option<String>) -> rusqlite::Result<Policy> {
    let policy: Policy = encoded
        .map(|json| serde_json::from_str(&json).map_err(|_| rusqlite::Error::InvalidQuery))
        .transpose()?
        .unwrap_or_default();
    if !policy.valid() {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(policy)
}

fn reviewed_policy(
    conn: &Connection,
    id: &str,
    expected_revision: u64,
) -> Result<Policy, ClientConnectionError> {
    let (revision, encoded) = conn
        .query_row(
            "SELECT revision,policy FROM client_budget_config WHERE client=?1",
            [id],
            |row| Ok((row.get::<_, u64>(0)?, Some(row.get::<_, String>(1)?))),
        )
        .optional()?
        .unwrap_or((0, None));
    if revision != expected_revision {
        return Err(ClientConnectionError::Conflict);
    }
    Ok(decode_policy(encoded)?)
}

enum ScopeEdit<'a> {
    Models(Option<&'a [String]>),
    Cost(bool),
}

impl Ledger {
    /// Use the ID sent on the chosen route, not an upstream snapshot name or
    /// the group requested by the client. Fall back for old receipts.
    pub fn recent_client_models(
        &self,
        since: u64,
    ) -> rusqlite::Result<Vec<(String, String, String)>> {
        let mut stmt = self.conn.prepare(
            "SELECT DISTINCT client_id, provider, coalesce((
                SELECT json_extract(a.value, '$.requested_model')
                FROM json_each(CASE WHEN json_valid(attempts) THEN attempts ELSE '[]' END) a
                WHERE CASE WHEN a.type='object' THEN
                  json_extract(a.value,'$.chosen')=1 AND json_extract(a.value,'$.id')=decisions.provider
                  AND json_type(a.value,'$.requested_model')='text' END LIMIT 1
              ), served_model)
             FROM decisions WHERE ts >= ?1 AND outcome='ok' AND client_id IS NOT NULL
             AND provider IS NOT NULL AND served_model IS NOT NULL
             AND request_path IS NOT '/v1/aubridge/verify-model'",
        )?;
        let rows = stmt.query_map([since], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        rows.collect()
    }

    /// One indexed lookup per registered grant, including disabled grants. Usage rows,
    /// verification probes and model-list reads do not establish an app message receipt.
    pub fn latest_client_receipts(
        &self,
    ) -> rusqlite::Result<BTreeMap<String, ClientReceiptSummary>> {
        let mut stmt = self.conn.prepare(
            "SELECT c.id, d.request_id, d.ts, d.outcome, d.provider, d.served_model
             FROM client_connections AS c JOIN decisions AS d ON d.rowid = (
               SELECT rowid FROM decisions WHERE client_id = c.id AND request_id IS NOT NULL
               AND request_path IS NOT '/v1/aubridge/verify-model'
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
        self.connection_policies(true)
    }

    pub fn connection_policies(
        &self,
        manual_only: bool,
    ) -> rusqlite::Result<Vec<(ClientConnection, crate::client_budget::Policy)>> {
        let mut stmt=self.conn.prepare("SELECT c.id,c.name,c.kind,c.revision,c.created_at,c.rotated_at,c.disabled_at,c.free_only,c.archived,c.allowed_models,c.expires_at,c.paused,b.policy
          FROM client_connections c LEFT JOIN client_budget_config b ON c.id=b.client WHERE (NOT ?1 OR c.kind='generic') ORDER BY c.id")?;
        let rows = stmt.query_map([manual_only], |row| {
            Ok((metadata(row)?, decode_policy(row.get("policy")?)?))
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
        self.create_client_with_expiry(id, name, hash, now, None, None)
    }

    pub fn create_client_with_expiry(
        &mut self,
        id: &str,
        name: &str,
        hash: &str,
        now: i64,
        expires_at: Option<i64>,
        initial_daily_calls: Option<u64>,
    ) -> Result<ClientConnection, ClientConnectionError> {
        self.create_protected_client(
            &manifest::client_budget::ManualApp {
                id: id.into(),
                name: name.into(),
                disabled: false,
                paused: false,
                free_only: false,
                archived: false,
                allowed_models: None,
                expires_at,
                policy: crate::client_budget::Policy {
                    daily_calls: initial_daily_calls,
                    ..Default::default()
                },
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
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let connection = insert_protected_client(&tx, app, hash, now)?;
        tx.commit()?;
        Ok(connection)
    }

    /// Copy the source's reviewed protection. A new connection starts its own usage history.
    pub fn copy_client_protection(
        &mut self,
        request: CopyClientProtection<'_>,
        as_of: Option<i64>,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = transaction_time(&tx, as_of)?;
        let source = get_connection(&tx, request.source_id)?;
        if source.kind != "generic"
            || !source.active_at(now)
            || source.revision != request.source_revision
        {
            return Err(ClientConnectionError::Conflict);
        }
        let policy = reviewed_policy(&tx, request.source_id, request.source_budget_revision)?;
        let app = ManualApp {
            id: request.target_id.into(),
            name: request.target_name.into(),
            disabled: false,
            paused: false,
            archived: false,
            free_only: source.free_only,
            expires_at: source.expires_at,
            allowed_models: source.allowed_models,
            policy,
        };
        let connection = insert_protected_client(&tx, &app, request.target_hash, now)?;
        tx.commit()?;
        Ok(connection)
    }

    /// Apply only the reviewed fields. An error on any target rolls back all previous rows.
    pub fn apply_client_profile(
        &mut self,
        targets: &[ProfileTarget],
        policy: Option<&Policy>,
        scope: Option<(bool, Option<&[String]>)>,
    ) -> Result<Vec<ClientConnection>, ClientConnectionError> {
        let mut ids = std::collections::BTreeSet::new();
        if !(1..=100).contains(&targets.len())
            || targets.iter().any(|t| !ids.insert(&t.id))
            || (scope.is_none() && policy.is_none())
            || policy.is_some_and(|p| !p.valid())
            || scope.is_some_and(|(_, m)| !manifest::client_budget::valid_models(m))
        {
            return Err(ClientConnectionError::Conflict);
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = transaction_time(&tx, None)?;
        let mut changed = Vec::new();
        for target in targets {
            let id = &target.id;
            let row = get_connection(&tx, id)?;
            if row.kind != "generic"
                || row.archived
                || !row.active_at(now)
                || row.revision != target.expected_revision
            {
                return Err(ClientConnectionError::Conflict);
            }
            let previous = reviewed_policy(&tx, id, target.expected_budget_revision)?;
            let budget = policy.filter(|p| **p != previous);
            let (free, models) = scope.unwrap_or((row.free_only, row.allowed_models.as_deref()));
            if let Some(p) = budget {
                let encoded =
                    serde_json::to_string(p).map_err(|_| rusqlite::Error::InvalidQuery)?;
                tx.execute(
                    "INSERT INTO client_budget_config(client,revision,policy) VALUES(?1,1,?2)
                    ON CONFLICT(client) DO UPDATE SET revision=revision+1,policy=excluded.policy",
                    params![id, encoded],
                )?;
            } else if row.free_only == free && row.allowed_models.as_deref() == models {
                continue;
            }
            let encoded = models
                .map(serde_json::to_string)
                .transpose()
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            tx.execute(
                "UPDATE client_connections SET free_only=?2,allowed_models=?3,
                    revision=revision+1 WHERE id=?1",
                params![id, free, encoded],
            )?;
            changed.push(get_connection(&tx, id)?);
        }
        tx.commit()?;
        Ok(changed)
    }

    /// Pausing suspends admissions while keeping the verifier and its accounting identity.
    pub fn set_client_paused(
        &mut self,
        id: &str,
        expected_revision: i64,
        paused: bool,
        now: i64,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = get_connection(&tx, id)?;
        if current.kind != "generic"
            || current.disabled_at.is_some()
            || current.expires_at.is_some_and(|end| end <= now)
            || current.revision != expected_revision
        {
            return Err(ClientConnectionError::Conflict);
        }
        if current.paused == paused {
            return Ok(current);
        }
        tx.execute(
            "UPDATE client_connections SET paused=?2, revision=revision+1 WHERE id=?1",
            params![id, paused],
        )?;
        let changed = get_connection(&tx, id)?;
        tx.commit()?;
        Ok(changed)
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
        self.set_client_scope(id, revision, ScopeEdit::Models(models), None)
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
        self.mutate_reviewed_client(id, expected_revision, new_hash, Some(now), None)
    }

    pub fn rotate_client_reviewed(
        &mut self,
        id: &str,
        expected_revision: i64,
        new_hash: &str,
        as_of: Option<i64>,
        expected_budget_revision: Option<u64>,
    ) -> Result<ClientConnection, ClientConnectionError> {
        self.mutate_reviewed_client(
            id,
            expected_revision,
            Some(new_hash),
            as_of,
            expected_budget_revision,
        )
    }

    fn mutate_reviewed_client(
        &mut self,
        id: &str,
        expected_revision: i64,
        new_hash: Option<&str>,
        as_of: Option<i64>,
        expected_budget_revision: Option<u64>,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = transaction_time(&tx, as_of)?;
        let current = get_connection(&tx, id)?;
        if current.disabled_at.is_some()
            && new_hash.is_none()
            && (expected_revision == current.revision
                || Some(expected_revision) == current.revision.checked_sub(1))
        {
            tx.commit()?;
            return Ok(current);
        }
        if current.disabled_at.is_some()
            || current.revision != expected_revision
            || (new_hash.is_some() && !current.active_at(now))
        {
            return Err(ClientConnectionError::Conflict);
        }
        if let Some(revision) = expected_budget_revision {
            reviewed_policy(&tx, id, revision)?;
        }
        let updated = tx.execute(
            "UPDATE client_connections SET revision=revision+1, credential_hash=?3,
               rotated_at=CASE WHEN ?3 IS NOT NULL THEN ?4 ELSE rotated_at END,
               disabled_at=CASE WHEN ?3 IS NULL THEN ?4 ELSE NULL END, paused=0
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
        self.set_client_scope(id, expected_revision, ScopeEdit::Cost(free_only), None)
    }

    fn set_client_scope(
        &mut self,
        id: &str,
        revision: i64,
        edit: ScopeEdit<'_>,
        as_of: Option<i64>,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Take the clock reading after obtaining the write lock.
        let now = transaction_time(&tx, as_of)?;
        let current = get_connection(&tx, id)?;
        if current.revision != revision || !current.active_at(now) {
            return Err(ClientConnectionError::Conflict);
        }
        match edit {
            ScopeEdit::Models(models) => {
                if current.kind != "generic" || !manifest::client_budget::valid_models(models) {
                    return Err(ClientConnectionError::Conflict);
                }
                if current.allowed_models.as_deref() == models {
                    return Ok(current);
                }
                let json = models
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|_| rusqlite::Error::InvalidQuery)?;
                tx.execute(
                    "UPDATE client_connections SET allowed_models=?2,revision=revision+1 WHERE id=?1",
                    params![id, json],
                )?;
            }
            ScopeEdit::Cost(free_only) => {
                if current.free_only == free_only {
                    return Ok(current);
                }
                tx.execute(
                    "UPDATE client_connections SET free_only=?2,revision=revision+1 WHERE id=?1",
                    params![id, free_only],
                )?;
            }
        }
        let updated = get_connection(&tx, id)?;
        tx.commit()?;
        Ok(updated)
    }

    pub fn pending_client_migrations(&self) -> rusqlite::Result<Vec<PendingClientMigration>> {
        let mut stmt = self.conn.prepare(
            "SELECT id,kind,name,credential_hash,expected_revision FROM pending_client_migrations ORDER BY kind",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(PendingClientMigration {
                id: r.get(0)?,
                kind: r.get(1)?,
                name: r.get(2)?,
                secret_hash: r.get(3)?,
                expected_revision: r.get(4)?,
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
        self.reserve_agent(
            &PendingClientMigration {
                id: id.into(),
                kind: kind.into(),
                name: name.into(),
                secret_hash: new_hash.into(),
                expected_revision: None,
            },
            expected_pending_hash,
            true,
            0,
        )
    }

    /// A fresh install always writes a registered key, even in strict mode.
    /// Legacy migrations remain restricted to compatibility mode.
    pub fn stage_agent_install(
        &mut self,
        grant: &PendingClientMigration,
        expected_pending_hash: Option<&str>,
        now: i64,
    ) -> Result<(), ClientConnectionError> {
        self.reserve_agent(grant, expected_pending_hash, false, now)
    }

    fn reserve_agent(
        &mut self,
        grant: &PendingClientMigration,
        expected_pending_hash: Option<&str>,
        legacy: bool,
        now: i64,
    ) -> Result<(), ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if read_mode(&tx)? != "compat" && legacy {
            return Err(ClientConnectionError::Conflict);
        }
        let PendingClientMigration {
            id,
            kind,
            name,
            secret_hash: new_hash,
            expected_revision,
        } = grant;
        if let Some(revision) = expected_revision {
            let current = get_connection(&tx, id)?;
            if current.kind != *kind
                || current.revision != *revision
                || !current.active_at(now)
                || current.archived
            {
                return Err(ClientConnectionError::Conflict);
            }
        }
        let collides: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM client_connections
                WHERE credential_hash=?3 OR ((id=?1 OR kind=?2)
                  AND NOT (id=?1 AND kind=?2 AND ?4 IS NOT NULL)))",
            params![id, kind, new_hash, expected_revision],
            |r| r.get(0),
        )?;
        if collides {
            return Err(ClientConnectionError::Conflict);
        }
        match expected_pending_hash {
            None => {
                tx.execute(
                    "INSERT INTO pending_client_migrations(id,kind,name,credential_hash,expected_revision)
                       VALUES(?1,?2,?3,?4,?5)",
                    params![id, kind, name, new_hash, expected_revision],
                )?;
            }
            Some(expected) => {
                let updated = tx.execute(
                    "UPDATE pending_client_migrations SET credential_hash=?4
                       WHERE id=?1 AND kind=?2 AND credential_hash=?3 AND expected_revision IS ?5",
                    params![id, kind, expected, new_hash, expected_revision],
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
        if read_mode(&tx)? != "compat" {
            return Err(ClientConnectionError::Conflict);
        }
        Self::publish_agent(tx, id, expected_hash, now, false)
    }

    pub fn finish_agent_install(
        &mut self,
        id: &str,
        expected_hash: &str,
        now: i64,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        read_mode(&tx)?;
        Self::publish_agent(tx, id, expected_hash, now, true)
    }

    fn publish_agent(
        tx: Transaction<'_>,
        id: &str,
        expected_hash: &str,
        now: i64,
        allow_reconnect: bool,
    ) -> Result<ClientConnection, ClientConnectionError> {
        let (kind, revision): (String, Option<i64>) = tx
            .query_row(
                "SELECT kind,expected_revision FROM pending_client_migrations
                 WHERE id=?1 AND credential_hash=?2",
                params![id, expected_hash],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or(ClientConnectionError::Conflict)?;
        let changed = if let Some(revision) = revision {
            if !allow_reconnect {
                return Err(ClientConnectionError::Conflict);
            }
            let current = get_connection(&tx, id)?;
            if current.kind != kind
                || current.revision != revision
                || !current.active_at(now)
                || current.archived
            {
                return Err(ClientConnectionError::Conflict);
            }
            tx.execute(
                "UPDATE client_connections SET credential_hash=?4,revision=revision+1,rotated_at=?5
                 WHERE id=?1 AND kind=?2 AND revision=?3 AND disabled_at IS NULL
                   AND paused=0 AND archived=0 AND (expires_at IS NULL OR expires_at>?5)",
                params![id, kind, revision, expected_hash, now],
            )?
        } else {
            tx.execute(
                "INSERT INTO client_connections(id,kind,name,revision,created_at,credential_hash)
                    SELECT id,kind,name,1,?3,credential_hash FROM pending_client_migrations
                    WHERE id=?1 AND credential_hash=?2 AND expected_revision IS NULL",
                params![id, expected_hash, now],
            )?
        };
        if changed != 1 {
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
#[path = "client_protection_tests.rs"]
mod protection_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn batch_requires_both_revisions_and_preserves_credentials() {
        let mut db = Ledger::open_personal(":memory:").unwrap();
        let mut targets = vec![];
        for (i, id) in ["one", "two"].into_iter().enumerate() {
            db.create_client(id, id, &format!("{i:064x}"), 1).unwrap();
            targets.push(ProfileTarget {
                id: id.into(),
                expected_revision: 1,
                expected_budget_revision: 0,
            });
        }
        let p = Policy {
            weekly_calls: Some(10),
            ..Default::default()
        };
        let m = vec!["sonnet".to_owned()];
        let scope = Some((true, Some(m.as_slice())));
        targets[1].expected_budget_revision = 1;
        assert!(db.apply_client_profile(&targets, Some(&p), scope).is_err());
        assert!(db
            .manual_client_policies()
            .unwrap()
            .iter()
            .all(|(c, p)| c.revision == 1 && *p == Policy::default()));
        targets[1].expected_budget_revision = 0;
        let before = db.client_records().unwrap();
        let after = db.apply_client_profile(&targets, Some(&p), scope).unwrap();
        assert_eq!(after.len(), 2);
        for (i, record) in db.client_records().unwrap().iter().enumerate() {
            assert_eq!(record.secret_hash, before[i].secret_hash);
            assert!(record.connection.free_only);
            assert_eq!(record.connection.allowed_models.as_ref(), Some(&m));
            targets[i].expected_revision = 2;
            targets[i].expected_budget_revision = 1;
        }
        assert!(db
            .apply_client_profile(&targets, Some(&p), None)
            .unwrap()
            .is_empty());
        assert!(db
            .apply_client_profile(&targets, None, Some((false, None)))
            .is_ok());
        assert!(db
            .manual_client_policies()
            .unwrap()
            .iter()
            .all(|(c, policy)| !c.free_only && *policy == p));
    }

    pub(super) fn with_database(f: impl FnOnce(&std::path::Path)) {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let root = std::env::temp_dir().join(format!(
            "aubridge-client-connections-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::create_dir(&root).unwrap();
        f(&root.join("ledger.sqlite"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn fresh_install_requires_verified_readback_and_keeps_legacy_migration_locked() {
        with_database(|path| {
            let mut db = Ledger::open_personal(path).unwrap();
            let grant = PendingClientMigration {
                id: "first".into(),
                kind: "codex".into(),
                name: "Codex".into(),
                secret_hash: "a".repeat(64),
                expected_revision: None,
            };
            assert!(db
                .stage_client_migration("first", "codex", "Codex", &grant.secret_hash, None)
                .is_err());
            db.stage_agent_install(&grant, None, 9).unwrap();
            drop(db);
            let mut db = Ledger::open_personal(path).unwrap();
            assert!(db
                .finish_client_migration("first", &grant.secret_hash, 10)
                .is_err());
            assert!(db
                .finish_agent_install("first", &"b".repeat(64), 10)
                .is_err());
            assert!(db.client_records().unwrap().is_empty());
            assert_eq!(db.pending_client_migrations().unwrap().len(), 1);
            let connection = db
                .finish_agent_install("first", &grant.secret_hash, 10)
                .unwrap();
            assert_eq!(connection.kind, "codex");
            assert_eq!(db.client_mode().unwrap(), "registered");
            assert!(db.pending_client_migrations().unwrap().is_empty());
            assert!(db.stage_agent_install(&grant, None, 11).is_err());
        });
    }

    fn installed_codex(db: &mut Ledger) -> ClientConnection {
        let grant = PendingClientMigration {
            id: "tool".into(),
            kind: "codex".into(),
            name: "Codex".into(),
            secret_hash: "a".repeat(64),
            expected_revision: None,
        };
        db.stage_agent_install(&grant, None, 1).unwrap();
        db.finish_agent_install(&grant.id, &grant.secret_hash, 1)
            .unwrap()
    }

    fn reconnect_grant(connection: &ClientConnection) -> PendingClientMigration {
        PendingClientMigration {
            id: connection.id.clone(),
            kind: connection.kind.clone(),
            name: connection.name.clone(),
            secret_hash: "b".repeat(64),
            expected_revision: Some(connection.revision),
        }
    }

    #[test]
    fn reconnect_reservation_survives_reopen_and_keeps_identity_scope_and_usage() {
        with_database(|path| {
            let mut db = Ledger::open_personal(path).unwrap();
            let initial = installed_codex(&mut db);
            let before = db
                .set_client_cost_scope(&initial.id, initial.revision, true)
                .unwrap();
            let policy = Policy {
                daily_calls: Some(12),
                ..Default::default()
            };
            db.conn
                .execute(
                    "INSERT INTO client_budget_config VALUES('tool',3,?1)",
                    [serde_json::to_string(&policy).unwrap()],
                )
                .unwrap();
            db.conn
                .execute(
                    "INSERT INTO client_budget_daily VALUES('tool',0,2,32,0,0,0,2)",
                    [],
                )
                .unwrap();
            let grant = reconnect_grant(&before);
            db.stage_agent_install(&grant, None, 3).unwrap();
            assert_eq!(
                db.client_records().unwrap()[0].secret_hash,
                Some("a".repeat(64))
            );
            drop(db);

            let mut db = Ledger::open_personal(path).unwrap();
            let pending = db.pending_client_migrations().unwrap().pop().unwrap();
            assert_eq!(pending.id, before.id);
            assert_eq!(pending.expected_revision, Some(before.revision));
            let restored = db
                .finish_agent_install(&grant.id, &grant.secret_hash, 5)
                .unwrap();
            let mut expected = before;
            expected.revision += 1;
            expected.rotated_at = Some(5);
            assert_eq!(restored, expected);
            assert!(db.pending_client_migrations().unwrap().is_empty());
            assert!(matches!(
                db.finish_agent_install(&grant.id, &grant.secret_hash, 6),
                Err(ClientConnectionError::Conflict)
            ));
            let budget = db.client_budget(&grant.id, 6).unwrap();
            assert_eq!(budget.policy, policy);
            assert_eq!(
                (budget.revision, budget.day.calls, budget.day.tokens),
                (3, 2, 32)
            );
            drop(db);

            let db = Ledger::open_personal(path).unwrap();
            let records = db.client_records().unwrap();
            assert_eq!(records.len(), 1);
            assert_eq!(records[0].connection, expected);
            assert_eq!(
                records[0].secret_hash.as_deref(),
                Some(grant.secret_hash.as_str())
            );
            assert!(db.pending_client_migrations().unwrap().is_empty());
        });
    }

    #[test]
    fn reconnect_publish_and_pending_deletion_are_one_commit() {
        let mut db = Ledger::open(":memory:").unwrap();
        let initial = installed_codex(&mut db);
        let grant = reconnect_grant(&initial);
        db.stage_agent_install(&grant, None, 2).unwrap();
        assert!(matches!(
            db.finish_client_migration(&grant.id, &grant.secret_hash, 3),
            Err(ClientConnectionError::Conflict)
        ));
        db.conn.execute_batch(
            "CREATE TEMP TRIGGER reject_pending_delete BEFORE DELETE ON pending_client_migrations
             BEGIN SELECT RAISE(ABORT,'simulated commit failure'); END;",
        ).unwrap();
        assert!(db
            .finish_agent_install(&grant.id, &grant.secret_hash, 3)
            .is_err());
        let record = db.client_records().unwrap().pop().unwrap();
        assert_eq!(record.connection, initial);
        assert_eq!(record.secret_hash, Some("a".repeat(64)));
        assert_eq!(db.pending_client_migrations().unwrap().len(), 1);
        db.conn
            .execute_batch("DROP TRIGGER reject_pending_delete")
            .unwrap();
        assert!(db
            .finish_agent_install(&grant.id, &grant.secret_hash, 4)
            .is_ok());
        assert_eq!(db.client_records().unwrap().len(), 1);
        assert!(db.pending_client_migrations().unwrap().is_empty());
    }

    #[test]
    fn reconnect_does_not_consume_changed_or_revoked_authorization() {
        for change in ["scope", "disabled", "archived"] {
            let mut db = Ledger::open_personal(":memory:").unwrap();
            let initial = installed_codex(&mut db);
            let grant = reconnect_grant(&initial);
            db.stage_agent_install(&grant, None, 2).unwrap();
            let changed = match change {
                "scope" => db.set_client_cost_scope(&initial.id, initial.revision, true),
                "disabled" => db.mutate_client(&initial.id, initial.revision, None, 3),
                _ => db.archive_client(&initial.id, initial.revision, true),
            }
            .unwrap();
            assert!(matches!(
                db.finish_agent_install(&grant.id, &grant.secret_hash, 4),
                Err(ClientConnectionError::Conflict)
            ));
            let fresh = reconnect_grant(&changed);
            assert!(matches!(
                db.stage_agent_install(&fresh, Some(&grant.secret_hash), 4),
                Err(ClientConnectionError::Conflict)
            ));
            assert_eq!(db.client_records().unwrap()[0].connection, changed);
            assert_eq!(
                db.pending_client_migrations().unwrap()[0].expected_revision,
                Some(initial.revision)
            );
            if change != "scope" {
                db.discard_client_migration(&grant.id, &grant.secret_hash)
                    .unwrap();
                assert!(matches!(
                    db.stage_agent_install(&fresh, None, 5),
                    Err(ClientConnectionError::Conflict)
                ));
            }
        }
    }

    #[test]
    fn reconnect_reservation_requires_exact_kind_revision_and_unclaimed_verifier() {
        let mut db = Ledger::open_personal(":memory:").unwrap();
        let initial = installed_codex(&mut db);
        let mut grant = reconnect_grant(&initial);
        grant.kind = "gemini".into();
        assert!(matches!(
            db.stage_agent_install(&grant, None, 2),
            Err(ClientConnectionError::Conflict)
        ));
        grant.kind = initial.kind.clone();
        grant.expected_revision = Some(initial.revision + 1);
        assert!(matches!(
            db.stage_agent_install(&grant, None, 2),
            Err(ClientConnectionError::Conflict)
        ));
        grant.expected_revision = Some(initial.revision);
        grant.secret_hash = "a".repeat(64);
        assert!(matches!(
            db.stage_agent_install(&grant, None, 2),
            Err(ClientConnectionError::Conflict)
        ));
        grant.secret_hash = "b".repeat(64);
        db.create_client("manual", "Manual", &grant.secret_hash, 2)
            .unwrap();
        assert!(matches!(
            db.stage_agent_install(&grant, None, 2),
            Err(ClientConnectionError::Conflict)
        ));
        grant.secret_hash = "c".repeat(64);
        let other = PendingClientMigration {
            id: "other".into(),
            kind: "gemini".into(),
            name: "Gemini".into(),
            secret_hash: grant.secret_hash.clone(),
            expected_revision: None,
        };
        db.stage_agent_install(&other, None, 2).unwrap();
        assert!(matches!(
            db.stage_agent_install(&grant, None, 2),
            Err(ClientConnectionError::Conflict)
        ));
        grant.secret_hash = "d".repeat(64);
        db.stage_agent_install(&grant, None, 2).unwrap();
        let previous = grant.secret_hash.clone();
        grant.secret_hash = "e".repeat(64);
        assert!(matches!(
            db.stage_agent_install(&grant, Some(&"f".repeat(64)), 2),
            Err(ClientConnectionError::Conflict)
        ));
        db.stage_agent_install(&grant, Some(&previous), 2).unwrap();
        assert!(matches!(
            db.finish_agent_install(&grant.id, &previous, 3),
            Err(ClientConnectionError::Conflict)
        ));
        db.finish_agent_install(&grant.id, &grant.secret_hash, 3)
            .unwrap();
    }

    #[test]
    fn version_seven_keeps_pending_installs_and_rejects_future_or_incomplete_schema() {
        with_database(|path| {
            let mut db = Ledger::open_personal(path).unwrap();
            let grant = PendingClientMigration {
                id: "old-pending".into(),
                kind: "codex".into(),
                name: "Codex".into(),
                secret_hash: "a".repeat(64),
                expected_revision: None,
            };
            db.stage_agent_install(&grant, None, 1).unwrap();
            db.conn.execute_batch(
                "ALTER TABLE pending_client_migrations DROP COLUMN expected_revision; PRAGMA user_version=7;",
            ).unwrap();
            drop(db);
            let mut db = Ledger::open_personal(path).unwrap();
            assert_eq!(
                db.conn
                    .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                    .unwrap(),
                8
            );
            let pending = db.pending_client_migrations().unwrap().pop().unwrap();
            assert_eq!(pending.expected_revision, None);
            assert_eq!(pending.secret_hash, grant.secret_hash);
            db.finish_agent_install(&pending.id, &pending.secret_hash, 2)
                .unwrap();
            db.conn.pragma_update(None, "user_version", 9).unwrap();
            drop(db);
            assert!(Ledger::open_personal(path).is_err());
            let corrupt = Connection::open(path).unwrap();
            corrupt.execute_batch(
                "PRAGMA user_version=8; ALTER TABLE pending_client_migrations DROP COLUMN expected_revision;",
            ).unwrap();
            drop(corrupt);
            assert!(Ledger::open_personal(path).is_err());
        });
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
    fn deadlines_survive_rotation_and_restart_and_do_not_prevent_disabling_expired_keys() {
        with_database(|path| {
            let mut db = Ledger::open_personal(path).unwrap();
            let a = db
                .create_client_with_expiry(
                    "a",
                    "Temporary",
                    &"a".repeat(64),
                    100,
                    Some(102),
                    Some(1),
                )
                .unwrap();
            assert!(a.active_at(101));
            assert!(!a.active_at(102));
            let rotated = db
                .mutate_client("a", a.revision, Some(&"b".repeat(64)), 101)
                .unwrap();
            assert_eq!(rotated.expires_at, a.expires_at);
            drop(db);

            let mut db = Ledger::open_personal(path).unwrap();
            let (connection, policy) = db.manual_client_policies().unwrap().pop().unwrap();
            assert_eq!(connection, rotated);
            assert_eq!(policy.daily_calls, Some(1));
            assert!(db
                .mutate_client("a", connection.revision, Some(&"c".repeat(64)), 102)
                .is_err());
            assert!(db.set_client_budget("a", 1, &policy, 102).is_err());
            assert_eq!(
                db.client_records().unwrap()[0].secret_hash.as_deref(),
                Some("b".repeat(64).as_str())
            );
            let disabled = db
                .mutate_client("a", connection.revision, None, 103)
                .unwrap();
            assert_eq!(disabled.expires_at, Some(102));
            assert!(!disabled.active_at(101));
            assert!(db.client_records().unwrap()[0].secret_hash.is_none());
            assert!(db
                .create_client_with_expiry(
                    "expired",
                    "Restored",
                    &"e".repeat(64),
                    102,
                    Some(102),
                    None
                )
                .is_err());
        });
    }

    #[test]
    fn model_and_cost_scope_edits_stop_at_the_deadline_but_organization_stays_available() {
        let mut db = Ledger::open_personal(":memory:").unwrap();
        let deadline = 123_456_789;
        let grant = db
            .create_client_with_expiry(
                "trial",
                "Trial",
                &"d".repeat(64),
                deadline - 2,
                Some(deadline),
                None,
            )
            .unwrap();
        let models = vec!["sonnet".into()];
        let before = db
            .set_client_scope(
                "trial",
                grant.revision,
                ScopeEdit::Models(Some(&models)),
                Some(deadline - 1),
            )
            .unwrap();
        let before = db
            .set_client_scope(
                "trial",
                before.revision,
                ScopeEdit::Cost(true),
                Some(deadline - 1),
            )
            .unwrap();
        for now in [deadline, deadline + 1] {
            assert!(matches!(
                db.set_client_scope("trial", before.revision, ScopeEdit::Models(None), Some(now)),
                Err(ClientConnectionError::Conflict)
            ));
            assert!(matches!(
                db.set_client_scope("trial", before.revision, ScopeEdit::Cost(false), Some(now)),
                Err(ClientConnectionError::Conflict)
            ));
        }
        assert!(matches!(
            db.set_client_models("trial", before.revision, None),
            Err(ClientConnectionError::Conflict)
        ));
        assert!(matches!(
            db.set_client_cost_scope("trial", before.revision, false),
            Err(ClientConnectionError::Conflict)
        ));
        assert_eq!(db.client_records().unwrap()[0].connection, before);
        let renamed = db
            .rename_client("trial", before.revision, "Expired trial")
            .unwrap();
        let archived = db.archive_client("trial", renamed.revision, true).unwrap();
        assert!(db
            .mutate_client("trial", archived.revision, None, deadline + 1)
            .unwrap()
            .disabled_at
            .is_some());
    }

    #[test]
    fn v5_existing_grants_remain_long_lived_after_upgrade() {
        with_database(|path| {
            let mut db = Ledger::open_personal(path).unwrap();
            let old = db
                .create_client("existing", "Existing", &"f".repeat(64), 50)
                .unwrap();
            db.conn
                .execute_batch(
                    "ALTER TABLE pending_client_migrations DROP COLUMN expected_revision;
                     ALTER TABLE client_connections DROP COLUMN paused;
                     ALTER TABLE client_connections DROP COLUMN expires_at; PRAGMA user_version=5;",
                )
                .unwrap();
            drop(db);
            let db = Ledger::open_personal(path).unwrap();
            let record = db.client_records().unwrap().pop().unwrap();
            assert_eq!(record.connection, old);
            assert!(record.connection.active_at(i64::MAX));
            assert_eq!(record.secret_hash, Some("f".repeat(64)));
            assert!(
                crate::client_auth_requirements(path.parent().unwrap())
                    .unwrap()
                    .expiry
            );
        });
    }

    #[test]
    fn initial_protection_failure_rolls_back_credential_creation() {
        let mut db = Ledger::open_personal(":memory:").unwrap();
        let mut app = manifest::client_budget::ManualApp {
            id: "a".into(),
            name: "Chat".into(),
            disabled: false,
            paused: false,
            free_only: false,
            archived: false,
            allowed_models: Some(vec!["aubridge".into()]),
            expires_at: Some(30),
            policy: manifest::client_budget::Policy {
                daily_calls: Some(0),
                ..Default::default()
            },
        };
        let verifier = "a".repeat(64);
        assert!(matches!(
            db.create_protected_client(&app, &verifier, 1),
            Err(ClientConnectionError::Conflict)
        ));
        assert!(db.client_records().unwrap().is_empty());
        app.allowed_models = Some(vec!["model-one".into()]);
        db.conn
            .execute_batch(
                "CREATE TRIGGER stop_initial_budget BEFORE INSERT ON client_budget_config
            BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END",
            )
            .unwrap();
        assert!(db.create_protected_client(&app, &verifier, 1).is_err());
        assert!(db.client_records().unwrap().is_empty());
        db.conn
            .execute_batch("DROP TRIGGER stop_initial_budget")
            .unwrap();
        let result = db.create_protected_client(&app, &verifier, 1).unwrap();
        assert_eq!(result.revision, 1);
        assert_eq!(result.allowed_models, app.allowed_models);
        assert_eq!(
            db.client_budget("a", 1).unwrap().block.unwrap().code,
            "client-call-limit"
        );
    }

    #[test]
    fn paused_grants_keep_their_verifier_and_usage_across_restart_and_explicit_resume() {
        with_database(|path| {
            let mut db = Ledger::open_personal(path).unwrap();
            let hash = "a".repeat(64);
            let grant = db
                .create_client_with_expiry("a", "Chat", &hash, 1, Some(50), Some(2))
                .unwrap();
            assert!(db.begin_client_request("a", "first", 2).unwrap().is_none());
            db.settle_client_budget("first", true, false, &[]).unwrap();
            let paused = db.set_client_paused("a", grant.revision, true, 3).unwrap();
            assert!(paused.paused && !paused.active_at(3));
            assert!(db
                .mutate_client("a", paused.revision, Some(&"b".repeat(64)), 4)
                .is_err());
            assert!(db.set_client_paused("a", grant.revision, false, 4).is_err());
            assert_eq!(
                db.set_client_paused("a", paused.revision, true, 4).unwrap(),
                paused
            );
            drop(db);
            let mut db = Ledger::open_personal(path).unwrap();
            let record = db.client_records().unwrap().pop().unwrap();
            assert_eq!(record.connection, paused);
            assert_eq!(record.secret_hash.as_ref(), Some(&hash));
            assert_eq!(db.client_budget("a", 4).unwrap().day.calls, 1);
            let resumed = db
                .set_client_paused("a", paused.revision, false, 4)
                .unwrap();
            assert!(resumed.active_at(4));
            assert_eq!(
                db.client_records().unwrap()[0].secret_hash.as_ref(),
                Some(&hash)
            );
            assert_eq!(
                db.client_budget("a", 4).unwrap().day.remaining_calls,
                Some(1)
            );
            let paused = db
                .set_client_paused("a", resumed.revision, true, 49)
                .unwrap();
            assert!(db
                .set_client_paused("a", paused.revision, false, 50)
                .is_err());
            let disabled = db.mutate_client("a", paused.revision, None, 51).unwrap();
            assert!(!disabled.paused && disabled.disabled_at.is_some());
            assert!(db
                .set_client_paused("a", disabled.revision, false, 52)
                .is_err());
            assert!(db.client_records().unwrap()[0].secret_hash.is_none());
        });
    }

    #[test]
    fn restored_paused_grants_remain_suspended_and_v6_grants_keep_their_original_deadline() {
        with_database(|path| {
            let mut db = Ledger::open_personal(path).unwrap();
            let previous = db
                .create_client_with_expiry(
                    "existing",
                    "Existing",
                    &"f".repeat(64),
                    50,
                    Some(90),
                    None,
                )
                .unwrap();
            db.conn
                .execute_batch(
                    "ALTER TABLE pending_client_migrations DROP COLUMN expected_revision;
                     ALTER TABLE client_connections DROP COLUMN paused; PRAGMA user_version=6;",
                )
                .unwrap();
            drop(db);
            let mut db = Ledger::open_personal(path).unwrap();
            assert_eq!(db.client_records().unwrap()[0].connection, previous);
            assert!(
                crate::client_auth_requirements(path.parent().unwrap())
                    .unwrap()
                    .pause
            );
            let archived:manifest::client_budget::ManualApp=serde_json::from_value(serde_json::json!({
                "id":"restored","name":"Restored", "free_only":true, "disabled":false,"paused":true,
                "expires_at":90,"allowed_models":["model-one"],"policy":{"daily_calls":1,"stop_at_tokens":false}
            })).unwrap();
            let grant = db
                .create_protected_client(&archived, &"e".repeat(64), 60)
                .unwrap();
            assert!(grant.paused && !grant.active_at(60));
            let (public_info, policy) = db.manual_client_policies().unwrap().pop().unwrap();
            assert_eq!(public_info, grant);
            assert_eq!(policy.daily_calls, Some(1));
            assert_eq!(grant.allowed_models, archived.allowed_models);
            assert_eq!(grant.expires_at, Some(90));
            let resumed = db
                .set_client_paused("restored", grant.revision, false, 61)
                .unwrap();
            assert!(resumed.active_at(61));
            assert!(!resumed.active_at(90));
            let disabled = db
                .mutate_client("restored", resumed.revision, None, 62)
                .unwrap();
            assert!(matches!(
                db.set_client_paused("restored", disabled.revision, false, 63),
                Err(ClientConnectionError::Conflict)
            ));
        });
    }

    #[test]
    fn v4_registered_connections_keep_verifier_limits_and_usage_on_upgrade() {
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
                8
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
    fn recent_models_use_actual_chosen_target_and_ignore_probes() {
        with_database(|path| {
            let mut db = Ledger::open_personal(path).unwrap();
            db.create_client("a", "Chat", &"a".repeat(64), 1).unwrap();
            let record = |id: &str, ts: u64, model: &str, outcome: &str, path: &str| {
                crate::CompletedRequest{
                decision:crate::DecisionRecord{
                    client_id:Some("a".into()),request_id:Some(id.into()),ts,model:"aubridge".into(),
                    request_path:Some(path.into()),outcome:outcome.into(),provider:"chosen".into(),
                    served_model:Some("v123".into()),
                    attempts:serde_json::json!([{"chosen":false,"id":"other","requested_model":"wrong"},
                        {"chosen":true,"id":"chosen","requested_model":model}]).to_string(),
                    ..Default::default()
                },usage:vec![]
            }
            };
            db.record_requests(&[
                record("old", 1, "expired", "ok", "/v1/messages"),
                record("call", 4, "current", "ok", "/v1/messages"),
                record("failure", 5, "other", "failed", "/v1/messages"),
                record("probe", 6, "checked", "ok", "/v1/aubridge/verify-model"),
            ])
            .unwrap();
            assert_eq!(
                db.recent_client_models(3).unwrap(),
                vec![("a".into(), "chosen".into(), "current".into())]
            );
            assert_eq!(
                db.latest_client_receipts().unwrap()["a"].request_id,
                "failure"
            );
            db.clear_request_history(&[]).unwrap();
            assert!(db.recent_client_models(3).unwrap().is_empty());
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
            assert!(matches!(
                db.copy_client_protection(
                    CopyClientProtection {
                        source_id: "tool",
                        source_revision: activated.revision,
                        source_budget_revision: 0,
                        target_id: "copy",
                        target_name: "Copy",
                        target_hash: &"e".repeat(64),
                    },
                    Some(3)
                ),
                Err(ClientConnectionError::Conflict)
            ));
            assert!(matches!(
                db.set_client_paused("tool", activated.revision, true, 3),
                Err(ClientConnectionError::Conflict)
            ));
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
