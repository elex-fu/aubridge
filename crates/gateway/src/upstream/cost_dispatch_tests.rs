use super::*;
use crate::usage_policy::UsagePolicy;
use credentials::usage_policy::{
    connection_identity, CostIntent, SubscriptionAuthorization, SubscriptionBasis,
};
use std::collections::BTreeMap;
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Waker};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::sync::Notify;

const BODY: &str = r#"{"model":"kimi-k3","max_tokens":8,"stream":false,"messages":[{"role":"user","content":"test"}]}"#;

// Kimi keeps its audited URL. All transport attempts end at a loopback CONNECT proxy.
async fn fixture(ids: &[&str]) -> (Arc<GatewayState>, TcpListener, HeaderMap) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = reqwest::Proxy::all(format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(proxy)
        .build()
        .unwrap();
    let mut policy = UsagePolicy {
        cost_intent: Some(CostIntent::FreeThenSubscription),
        ..Default::default()
    };
    let mut manifests = BTreeMap::new();
    let mut keys = BTreeMap::new();
    for id in ids {
        let mut manifest = registry::kimi_code();
        manifest.id = id.to_string();
        policy
            .subscription_authorizations
            .push(SubscriptionAuthorization {
                provider: manifest.id.clone(),
                basis: SubscriptionBasis::UserDeclared,
                connection_identity: connection_identity(&manifest),
            });
        keys.insert(manifest.id.clone(), "fixture".into());
        manifests.insert(manifest.id.clone(), manifest);
    }
    let mut ledger = ledger::Ledger::open_personal(":memory:").unwrap();
    ledger
        .create_client("registered-fixture", "fixture", &"a".repeat(64), 1)
        .unwrap();
    let state = GatewayState::with_keys(manifests, "fixture", keys)
        .with_client(client)
        .with_ledger(ledger);
    *state.usage_policy.write().unwrap() = policy;
    let mut headers = HeaderMap::new();
    headers.insert(
        crate::diagnostics::REQUEST_ID,
        HeaderValue::from_static("fixture-request"),
    );
    headers.insert(
        crate::diagnostics::CLIENT_ID,
        HeaderValue::from_static("registered-fixture"),
    );
    (Arc::new(state), listener, headers)
}

#[tokio::test]
async fn registered_caller_without_policy_can_estimate_locally() {
    let (state, listener, headers) = fixture(&["first"]).await;
    *state.usage_policy.write().unwrap() = UsagePolicy::default();
    let request = serde_json::from_str(BODY).unwrap();
    let messages_count = count_tokens(&state, &request, &headers, BODY).await;
    let google = translate::gemini_input::GeminiInput::parse(
        "kimi-k3",
        "countTokens",
        r#"{"contents":[{"parts":[{"text":"test"}]}]}"#,
    )
    .unwrap();
    let gemini_count = count_gemini(&state, &google, &headers);
    for response in [messages_count, gemini_count] {
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["estimated"],
            true
        );
    }
    assert!(std::pin::pin!(listener.accept())
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
        .is_pending());
}

#[tokio::test]
async fn cleared_policy_prevents_first_registered_dispatch_after_capacity_wait() {
    let (state, listener, headers) = fixture(&["first"]).await;
    let slot = state
        .subscription_slot("first", ProviderKind::Subscription)
        .unwrap();
    let permits = slot.available_permits() as u32;
    let held = slot.acquire_many_owned(permits).await.unwrap();
    let request = serde_json::from_str(BODY).unwrap();
    let mut response = Box::pin(forward_input(
        state.clone(),
        &request,
        &headers,
        Input::Messages(BODY),
    ));
    // Drive admission and route selection up to the occupied subscription slot.
    assert!(response
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
        .is_pending());
    *state.usage_policy.write().unwrap() = UsagePolicy::default();
    drop(held);
    let response = tokio::time::timeout(Duration::from_secs(2), response)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(std::pin::pin!(listener.accept())
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
        .is_pending());
}

#[tokio::test]
async fn tightened_policy_prevents_registered_fallback_after_first_failure() {
    let (state, listener, headers) = fixture(&["first", "second"]).await;
    let request = serde_json::from_str(BODY).unwrap();
    let plan = route_plan::plan(
        &state,
        &request,
        &headers,
        unix_now(),
        false,
        false,
        |_, _| None,
    );
    assert_eq!(
        plan.ordered.len(),
        2,
        "both subscriptions must initially qualify"
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let recorder = tokio::spawn({
        let (calls, started, release) = (calls.clone(), started.clone(), release.clone());
        async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    started.notify_one();
                    release.notified().await;
                }
                let _ = socket
                    .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
                    .await;
            }
        }
    });
    let transaction = forward_input(state.clone(), &request, &headers, Input::Messages(BODY));
    let tighten = async {
        started.notified().await;
        state.usage_policy.write().unwrap().cost_intent = Some(CostIntent::ConfirmedFreeOnly);
        release.notify_one();
    };
    let (response, ()) = tokio::time::timeout(Duration::from_secs(4), async {
        tokio::join!(transaction, tighten)
    })
    .await
    .unwrap();
    recorder.abort();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn oauth_refresh_cannot_replay_after_cost_policy_tightens() {
    use axum::{routing::post, Router};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let auth =
        std::env::temp_dir().join(format!("aubridge-replay-cost-{}.json", std::process::id()));
    std::fs::write(&auth, r#"{"tokens":{"access_token":"fixture-a","refresh_token":"fixture-r","account_id":"fixture"}}"#).unwrap();
    let channel = crate::chatgpt::ChatGptChannel::new(auth.clone(), auth.with_extension("toml"))
        .with_responses_base(base.clone())
        .with_token_endpoint(format!("{base}/refresh"));
    let mut manifest = registry::chatgpt();
    manifest.provider.base = base;
    manifest.permissions.net = vec!["127.0.0.1".into()];
    manifest.free_models = vec!["replay-model".into()];
    let state = Arc::new(
        GatewayState::from_manifests(BTreeMap::from([(manifest.id.clone(), manifest)]), "fixture")
            .with_codex_channel(channel)
            .with_client(reqwest::Client::builder().no_proxy().build().unwrap()),
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route("/responses", post({
        let calls = calls.clone();
        let state = state.clone();
        let auth = auth.clone();
        move || async move {
            calls.fetch_add(1, Ordering::SeqCst);
            // Simulate another CLI refreshing the same account while the old
            // bearer is in flight. 401 recovery will pick up the new snapshot.
            std::fs::write(&auth, r#"{"tokens":{"access_token":"fixture-b","refresh_token":"fixture-r2","account_id":"fixture"}}"#).unwrap();
            state.usage_policy.write().unwrap().cost_intent = Some(CostIntent::ConfirmedFreeOnly);
            StatusCode::UNAUTHORIZED
        }
    }));
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    // A compatibility caller can make the first call before setting a policy.
    let body = BODY.replace("kimi-k3", "replay-model");
    let request = serde_json::from_str(&body).unwrap();
    let result = forward_input(
        state.clone(),
        &request,
        &HeaderMap::new(),
        Input::Messages(&body),
    )
    .await;
    server.abort();
    std::fs::remove_file(auth).unwrap();
    assert_ne!(result.status(), StatusCode::OK);
    assert_eq!(
        state.cost_policy().cost_intent,
        Some(CostIntent::ConfirmedFreeOnly)
    );
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "the 401 must not cause another model call"
    );
}

#[tokio::test]
async fn application_scope_tightened_while_waiting_for_subscription_blocks_dispatch() {
    let (state, listener, headers) = fixture(&["first"]).await;
    let slot = state
        .subscription_slot("first", ProviderKind::Subscription)
        .unwrap();
    let permits = slot.available_permits() as u32;
    let held = slot.acquire_many_owned(permits).await.unwrap();
    let request = serde_json::from_str(BODY).unwrap();
    let mut response = Box::pin(forward_input(
        state.clone(),
        &request,
        &headers,
        Input::Messages(BODY),
    ));
    assert!(response
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
        .is_pending());

    let management = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = management.local_addr().unwrap();
    let app = crate::app(state);
    let server = tokio::spawn(async move { axum::serve(management, app).await.unwrap() });
    let res = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .post(format!(
            "http://{address}/admin/client-connections/registered-fixture/cost-scope"
        ))
        .bearer_auth("fixture-admin")
        .json(&serde_json::json!({"expected_revision":1,"free_only":true}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    server.abort();
    drop(held);

    let response = tokio::time::timeout(Duration::from_secs(2), response)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let body = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .unwrap();
    assert!(std::str::from_utf8(&body)
        .unwrap()
        .contains(CLIENT_FREE_ONLY));
    assert!(std::pin::pin!(listener.accept())
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
        .is_pending());
}
