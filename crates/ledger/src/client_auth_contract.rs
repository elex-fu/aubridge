use rusqlite::{Connection, OpenFlags};
use std::path::Path;

/// Also embedded in the signed bundle's build information from the checked source.
pub const REGISTERED_AUTH_CONTRACT: &str = include_str!("../client-auth-contract").trim_ascii();
pub const CLIENT_COST_CONTRACT: &str = include_str!("../client-cost-contract").trim_ascii();

pub const CLIENT_MODEL_CONTRACT: &str = include_str!("../client-model-contract").trim_ascii();
pub const CLIENT_EXPIRY_CONTRACT: &str = include_str!("../client-expiry-contract").trim_ascii();
pub const CLIENT_PAUSE_CONTRACT: &str = include_str!("../client-pause-contract").trim_ascii();
pub const CLIENT_WEEKLY_BUDGET_CONTRACT: &str =
    include_str!("../client-weekly-budget-contract").trim_ascii();

#[derive(Default)]
pub struct ClientAuthRequirements {
    pub registered: bool,
    pub cost_scope: bool,
    pub model_scope: bool,
    pub expiry: bool,
    pub pause: bool,
}

/// Install helpers must inspect mode before starting a candidate or its backup.
/// Opening the runtime Ledger here would create/migrate the very file under inspection.
pub fn client_auth_requirements(data_dir: &Path) -> rusqlite::Result<ClientAuthRequirements> {
    let path = data_dir.join("ledger.sqlite");
    match path.symlink_metadata() {
        Ok(metadata) if metadata.is_file() => {}
        Ok(_) => return Err(rusqlite::Error::InvalidQuery),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ClientAuthRequirements::default());
        }
        Err(error) => return Err(rusqlite::Error::ToSqlConversionFailure(Box::new(error))),
    }
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let version: i64 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let tables: i64 = conn.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('client_auth_mode','client_connections')",
        [],
        |row| row.get(0),
    )?;
    if tables == 0 {
        return if version == 0 {
            Ok(ClientAuthRequirements::default())
        } else {
            Err(rusqlite::Error::InvalidQuery)
        };
    }
    if tables != 2 || !(0..=7).contains(&version) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let registered = match conn
        .query_row(
            "SELECT mode FROM client_auth_mode WHERE singleton=1",
            [],
            |row| row.get::<_, String>(0),
        )?
        .as_str()
    {
        "registered" => true,
        "compat" => false,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(ClientAuthRequirements {
        registered,
        cost_scope: version >= 4,
        model_scope: version >= 5,
        expiry: version >= 6,
        pause: version >= 7,
    })
}
