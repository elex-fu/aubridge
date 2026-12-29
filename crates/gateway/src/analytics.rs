//! D59: bounded, local-only analytics; never delegates to dashboard sampling.
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{rejection::QueryRejection, Query};
use axum::http::{HeaderMap, Response, StatusCode};
use axum::response::IntoResponse;
use axum::Json;

use crate::{error_response, security, state::GatewayState};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct AnalyticsQuery {
    start: String,
    end: String,
    compare: Option<String>,
}

pub(crate) async fn read(
    state: Arc<GatewayState>,
    headers: HeaderMap,
    query: Result<Query<AnalyticsQuery>, QueryRejection>,
) -> Response<Body> {
    if !state.is_valid_admin_key(security::caller_key(&headers).as_deref()) {
        return error_response(StatusCode::UNAUTHORIZED, "admin key required");
    }
    let Ok(Query(query)) = query else {
        return error(ledger::AnalyticsError::Invalid);
    };
    if !matches!(query.compare.as_deref(), None | Some("previous")) {
        return error(ledger::AnalyticsError::Invalid);
    }
    match tokio::task::spawn_blocking(move || {
        state.analytics_report(&query.start, &query.end, query.compare.is_some())
    })
    .await
    {
        Ok(Ok(report)) => Json(report).into_response(),
        Ok(Err(failure)) => error(failure),
        Err(_) => error(ledger::AnalyticsError::Storage),
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionsQuery {
    start: String,
    end: String,
    agent: Option<String>,
    session_id: Option<String>,
    before: Option<String>,
    limit: Option<u32>,
}

pub(crate) async fn sessions(
    state: Arc<GatewayState>,
    headers: HeaderMap,
    query: Result<Query<SessionsQuery>, QueryRejection>,
) -> Response<Body> {
    if !state.is_valid_admin_key(security::caller_key(&headers).as_deref()) {
        return error_response(StatusCode::UNAUTHORIZED, "admin key required");
    }
    let Ok(Query(query)) = query else {
        return error(ledger::AnalyticsError::Invalid);
    };
    let before = match query.before.as_deref() {
        Some(value) => match crate::history_cursor(value) {
            Some(cursor) => Some(cursor),
            None => return error(ledger::AnalyticsError::Invalid),
        },
        None => None,
    };
    match tokio::task::spawn_blocking(move || {
        state
            .ledger
            .as_ref()
            .ok_or(ledger::AnalyticsError::Storage)?
            .lock()
            .map_err(|_| ledger::AnalyticsError::Storage)?
            .analytics_sessions(
                &query.start,
                &query.end,
                ledger::AnalyticsSessionFilter {
                    agent: query.agent.as_deref(),
                    session_id: query.session_id.as_deref(),
                    before,
                    limit: query.limit.unwrap_or(20),
                },
                crate::upstream::unix_now(),
            )
    })
    .await
    {
        Ok(Ok(page)) => ([("cache-control", "no-store")], Json(page)).into_response(),
        Ok(Err(failure)) => error(failure),
        Err(_) => error(ledger::AnalyticsError::Storage),
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReceiptsQuery {
    start: String,
    end: String,
    client_id: String,
    outcome: Option<String>,
    failure_reason: Option<String>,
}

pub(crate) async fn app_receipts(
    state: Arc<GatewayState>,
    headers: HeaderMap,
    query: Result<Query<ReceiptsQuery>, QueryRejection>,
) -> Response<Body> {
    if !state.is_valid_admin_key(security::caller_key(&headers).as_deref()) {
        return error_response(StatusCode::UNAUTHORIZED, "admin key required");
    }
    let Ok(Query(query)) = query else {
        return error(ledger::AnalyticsError::Invalid);
    };
    match tokio::task::spawn_blocking(move || {
        state
            .ledger
            .as_ref()
            .ok_or(ledger::AnalyticsError::Storage)?
            .lock()
            .map_err(|_| ledger::AnalyticsError::Storage)?
            .export_app_receipts(
                &query.client_id,
                &query.start,
                &query.end,
                query.outcome.as_deref(),
                query.failure_reason.as_deref(),
                crate::upstream::unix_now(),
            )
    })
    .await
    {
        Ok(Ok(report)) => ([("cache-control", "no-store")], Json(report)).into_response(),
        Ok(Err(failure)) => error(failure),
        Err(_) => error(ledger::AnalyticsError::Storage),
    }
}

pub(crate) fn error(failure: ledger::AnalyticsError) -> Response<Body> {
    match failure {
        ledger::AnalyticsError::Invalid => error_response(
            StatusCode::BAD_REQUEST,
            "invalid analytics interval or query",
        ),
        ledger::AnalyticsError::TooLarge => error_response(
            StatusCode::UNPROCESSABLE_ENTITY,
            "analytics interval exceeds row limit; choose a shorter interval",
        ),
        ledger::AnalyticsError::Storage => error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "local analytics unavailable",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failures_have_distinct_safe_statuses() {
        assert_eq!(
            error(ledger::AnalyticsError::Invalid).status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            error(ledger::AnalyticsError::TooLarge).status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            error(ledger::AnalyticsError::Storage).status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }
}
