use super::*;
use ledger::client_budget::Policy;

pub(super) async fn read(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> Response {
    let editable = match state.client_connections.read() {
        Ok(registry) => registry
            .connections
            .get(&id)
            .is_some_and(|c| c.disabled_at.is_none()),
        Err(_) => return unavailable(),
    };
    let Some(ledger) = state.ledger.as_ref() else {
        return unavailable();
    };
    let Ok(db) = ledger.lock() else {
        return unavailable();
    };
    match db.client_budget(&id, crate::upstream::unix_now()) {
        Ok(report) => {
            #[derive(serde::Serialize)]
            struct BudgetView {
                #[serde(flatten)]
                report: ledger::client_budget::Report,
                editable: bool,
            }
            (
                [("cache-control", "no-store")],
                Json(BudgetView { report, editable }),
            )
                .into_response()
        }
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
pub(super) struct Edit {
    expected_revision: u64,
    policy: Policy,
}

pub(super) async fn update(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(edit): Json<Edit>,
) -> Response {
    if !edit.policy.valid() {
        return error(StatusCode::BAD_REQUEST, "invalid-client-budget");
    }
    let Some(ledger) = state.ledger.as_ref() else {
        return unavailable();
    };
    let Ok(mut db) = ledger.lock() else {
        return unavailable();
    };
    match db.set_client_budget(
        &id,
        edit.expected_revision,
        &edit.policy,
        crate::upstream::unix_now(),
    ) {
        Ok(data) => ([("cache-control", "no-store")], Json(data)).into_response(),
        Err(ClientConnectionError::Conflict) => {
            error(StatusCode::CONFLICT, "client-budget-changed")
        }
        Err(ClientConnectionError::NotFound) => {
            error(StatusCode::NOT_FOUND, "client-connection-not-found")
        }
        Err(_) => unavailable(),
    }
}
