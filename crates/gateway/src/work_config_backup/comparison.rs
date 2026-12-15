use super::{err, manual_intents, BTreeMap, ManualApp, Value};
use serde::Serialize;

#[derive(Serialize, PartialEq)]
pub(super) struct AppImpact {
    disposition: &'static str,
    local: Option<ManualApp>,
    other_same_name: usize,
    other_ids: Vec<String>,
}

pub(super) fn app_metadata(
    connection: ledger::ClientConnection,
    policy: manifest::client_budget::Policy,
) -> ManualApp {
    ManualApp {
        id: connection.id,
        name: connection.name,
        disabled: connection.disabled_at.is_some(),
        paused: connection.paused,
        free_only: connection.free_only,
        archived: connection.archived,
        allowed_models: connection.allowed_models,
        expires_at: connection.expires_at,
        policy,
    }
}

pub(super) fn compare_apps(
    db: &ledger::Ledger,
    document: &Value,
    archive_apps: &[ManualApp],
) -> Result<BTreeMap<String, AppImpact>, String> {
    let mut local: BTreeMap<_, _> = manual_intents(document)?
        .into_iter()
        .map(|(id, app)| (id, ("intent", app)))
        .collect();
    for (row, policy) in db.connection_policies(false).map_err(err)? {
        let kind = if row.kind == "generic" {
            "connection"
        } else {
            "managed"
        };
        local.insert(row.id.clone(), (kind, app_metadata(row, policy)));
    }
    let mut names = BTreeMap::<&str, Vec<&str>>::new();
    for (id, (_, app)) in &local {
        names.entry(&app.name).or_default().push(id);
    }
    let mut result = BTreeMap::new();
    for app in archive_apps {
        let here = local.get(&app.id);
        let matches = names
            .get(app.name.as_str())
            .map(Vec::as_slice)
            .unwrap_or_default();
        let local_same_name = here.is_some_and(|(_, current)| current.name == app.name);
        result.insert(
            app.id.clone(),
            AppImpact {
                disposition: here.map_or("new", |(kind, _)| kind),
                local: here.map(|(_, current)| current.clone()),
                other_same_name: matches.len() - usize::from(local_same_name),
                other_ids: matches
                    .iter()
                    .copied()
                    .filter(|id| *id != app.id)
                    .take(3)
                    .map(str::to_owned)
                    .collect(),
            },
        );
    }
    Ok(result)
}
