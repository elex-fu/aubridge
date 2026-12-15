use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Scope {
    free_only: bool,
    allowed_models: serde_json::Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Batch {
    targets: Vec<ledger::ProfileTarget>,
    scope: Option<Scope>,
    policy: Option<serde_json::Value>,
}

pub(super) async fn apply(
    State(s): State<Arc<GatewayState>>,
    Json(input): Json<Batch>,
) -> Response {
    tokio::task::spawn_blocking(move || change_all(&s, input))
        .await
        .unwrap_or_else(|_| unavailable())
}

fn change_all(state: &GatewayState, input: Batch) -> Response {
    let invalid = || error(StatusCode::BAD_REQUEST, "invalid-client-profile");
    if !(1..=100).contains(&input.targets.len())
        || input.targets.iter().any(|t| !identifier(&t.id))
        || (input.scope.is_none() && input.policy.is_none())
    {
        return invalid();
    }
    let policy = if let Some(raw) = input.policy {
        // Require every nullable limit. A partial payload must never clear omitted protections.
        if raw.as_object().is_none_or(|o| o.len() != 8) {
            return invalid();
        }
        let Ok(p) = serde_json::from_value::<manifest::client_budget::Policy>(raw) else {
            return invalid();
        };
        if !p.valid() {
            return invalid();
        }
        Some(p)
    } else {
        None
    };
    let Ok(_wiring) = state.agents_io.lock() else {
        return unavailable();
    };
    let models;
    let scope = if let Some(scope) = input.scope {
        let Ok(parsed) = serde_json::from_value::<Option<Vec<String>>>(scope.allowed_models) else {
            return invalid();
        };
        models = parsed;
        if let Err(code) = validate_models(state, models.as_deref()) {
            return error(StatusCode::BAD_REQUEST, code);
        }
        Some((scope.free_only, models.as_deref()))
    } else {
        None
    };
    let Some(store) = &state.ledger else {
        return unavailable();
    };
    let Ok(mut ledger) = store.lock() else {
        return unavailable();
    };
    let Ok(mut registry) = state.client_connections.write() else {
        return unavailable();
    };
    if matches!(registry.mode, Mode::Unavailable) {
        return unavailable();
    }
    match ledger.apply_client_profile(&input.targets, policy.as_ref(), scope) {
        Ok(rows) => {
            let count = rows.len();
            for row in rows {
                registry.connections.insert(row.id.clone(), row);
            }
            Json(json!({"changed":count})).into_response()
        }
        Err(ClientConnectionError::Conflict | ClientConnectionError::NotFound) => {
            error(StatusCode::CONFLICT, "client-connection-conflict")
        }
        Err(ClientConnectionError::Storage(_)) => {
            *registry = Registry::load(&ledger);
            unavailable()
        }
    }
}
