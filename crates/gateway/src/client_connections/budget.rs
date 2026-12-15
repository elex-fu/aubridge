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
            .is_some_and(|c| c.active_at(crate::upstream::unix_now() as i64)),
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
    policy: serde_json::Value,
    expected_call_limit: Option<ledger::client_budget::CallLimitSnapshot>,
}

pub(super) async fn update(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(edit): Json<Edit>,
) -> Response {
    let includes_weekly_calls = edit.policy.get("weekly_calls").is_some();
    let includes_weekly_tokens = edit.policy.get("weekly_tokens").is_some();
    let Ok(policy) = serde_json::from_value::<Policy>(edit.policy) else {
        return error(StatusCode::BAD_REQUEST, "invalid-client-budget");
    };
    if !policy.valid() {
        return error(StatusCode::BAD_REQUEST, "invalid-client-budget");
    }
    let Some(ledger) = state.ledger.as_ref() else {
        return unavailable();
    };
    let Ok(mut db) = ledger.lock() else {
        return unavailable();
    };
    match db.set_client_budget_if_current(
        &id,
        edit.expected_revision,
        &policy,
        // Older forms omit weekly fields. Only an explicit null may remove a saved limit.
        ledger::client_budget::BudgetEditGuard {
            snapshot: edit.expected_call_limit.as_ref(),
            preserve_weekly_calls: !includes_weekly_calls,
            preserve_weekly_tokens: !includes_weekly_tokens,
        },
        crate::upstream::unix_now,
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
