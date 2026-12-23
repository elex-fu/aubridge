//! Real HTTP on both legs. Hold A at its headers so every concurrent dispatch
//! has to choose a route before A can influence any later health checks.
use axum::{http::StatusCode, response::IntoResponse, Router};
use gateway::{app, state::GatewayState};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{net::TcpListener, sync::watch, task::JoinSet, time::timeout};

const SSE: &str = include_str!("../../translate/tests/fixtures/chat_tool_call.sse");
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}
async fn serve(router: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    base
}

#[derive(Default)]
struct Traffic {
    primary: AtomicUsize,
    backup: AtomicUsize,
    release: watch::Sender<bool>,
}
impl Traffic {
    async fn reached(&self, n: usize) {
        timeout(Duration::from_secs(5), async {
            while self.primary.load(Ordering::SeqCst) + self.backup.load(Ordering::SeqCst) < n {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("some requests failed to reach an upstream");
    }
}
struct Rig {
    traffic: Arc<Traffic>,
    state: Arc<GatewayState>,
    url: String,
}
impl Rig {
    async fn new(fail: bool, backup: bool) -> Self {
        let traffic = Arc::new(Traffic::default());
        let mut providers = BTreeMap::new();
        for id in if backup { vec!["a", "b"] } else { vec!["a"] } {
            let t = traffic.clone();
            let base = serve(Router::new().fallback(move || {
                let t = t.clone();
                async move {
                    if id == "a" {
                        t.primary.fetch_add(1, Ordering::SeqCst);
                        t.release
                            .subscribe()
                            .wait_for(|ready| *ready)
                            .await
                            .unwrap();
                        if fail {
                            return (StatusCode::SERVICE_UNAVAILABLE, "unavailable")
                                .into_response();
                        }
                    } else {
                        t.backup.fetch_add(1, Ordering::SeqCst);
                    }
                    ([("content-type", "text/event-stream")], SSE).into_response()
                }
            }))
            .await;
            providers.insert(
                id.to_string(),
                serde_json::from_value(serde_json::json!({
                    "id":id,"version":"1","provider":{"base":base,"auth":"bearer"},
                    "free_models":["m"],"permissions":{"net":["127.0.0.1"],"store_key":false}
                }))
                .unwrap(),
            );
        }
        let state = Arc::new(GatewayState::from_manifests(providers, "aubridge"));
        let url = format!("{}/v1/messages", serve(app(state.clone())).await);
        Self {
            traffic,
            state,
            url,
        }
    }
    fn trip(&self, age: u64) {
        for _ in 0..5 {
            self.state.apply_breaker_failure("a", now() - age);
        }
    }
    fn requests(&self, n: usize) -> JoinSet<(u16, String, String)> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        let mut set = JoinSet::new();
        for _ in 0..n {
            let url = self.url.clone();
            let client = client.clone();
            set.spawn(async move {
                let r = client
                    .post(url)
                    .bearer_auth("aubridge")
                    .json(&serde_json::json!({
                        "model":"m", "max_tokens":100, "stream":true,
                        "messages":[{"role":"user","content":"weather?"}]
                    }))
                    .send()
                    .await
                    .unwrap();
                let header = |key: &str| {
                    r.headers()
                        .get(key)
                        .map_or("", |s| s.to_str().unwrap())
                        .to_string()
                };
                let result = (
                    r.status().as_u16(),
                    header("x-aubridge-provider"),
                    header("retry-after"),
                );
                let body = r.text().await.unwrap();
                if result.0 == 200 {
                    assert!(body.contains("message_stop"), "{body}");
                }
                result
            });
        }
        set
    }
    async fn one(&self) -> (u16, String, String) {
        self.requests(1).join_next().await.unwrap().unwrap()
    }
}

#[tokio::test]
async fn only_one_recovery_probe_per_source_during_outage() {
    const BURST: usize = 16;
    let rig = Rig::new(true, true).await;
    rig.trip(31);
    let mut jobs = rig.requests(BURST);
    rig.traffic.reached(BURST).await;
    let probes = rig.traffic.primary.load(Ordering::SeqCst);
    rig.traffic.release.send_replace(true);
    let mut successes = 0;
    while let Some(result) = jobs.join_next().await {
        let (status, source, _) = result.unwrap();
        assert_eq!((status, source), (200, "b".into()));
        successes += 1;
    }
    eprintln!("requests={BURST} primary_probes={probes} backup_successes={successes}");
    assert_eq!(successes, BURST);
    assert_eq!(probes, 1);
    assert!(rig.state.snapshot()[0].breaker.open_until.unwrap() > now());
}

#[tokio::test]
async fn pre_outage_completions_cannot_close_the_circuit() {
    let rig = Rig::new(false, false).await;
    let mut jobs = rig.requests(2);
    rig.traffic.reached(2).await;
    rig.trip(0);
    rig.traffic.release.send_replace(true);
    while let Some(result) = jobs.join_next().await {
        assert_eq!(result.unwrap().0, 200);
    }
    let breaker = &rig.state.snapshot()[0].breaker;
    assert_eq!(breaker.half_wins, 0);
    assert!(breaker.open_until.is_some());
}

#[tokio::test]
async fn recovery_still_requires_two_complete_successes() {
    let rig = Rig::new(false, false).await;
    rig.trip(31);
    rig.traffic.release.send_replace(true);
    assert_eq!(rig.one().await.0, 200);
    assert_eq!(rig.state.snapshot()[0].breaker.half_wins, 1);
    assert_eq!(rig.one().await.0, 200);
    assert_eq!(rig.state.snapshot()[0].breaker.open_until, None);
}

#[tokio::test]
async fn only_source_reports_bounded_wait_without_duplicate_dispatch() {
    let rig = Rig::new(false, false).await;
    rig.trip(0);
    let (status, _, wait) = rig.one().await;
    assert_eq!(status, 503);
    assert!((1..=30).contains(&wait.parse::<u64>().unwrap()));
    assert_eq!(rig.traffic.primary.load(Ordering::SeqCst), 0);
    let rig = Rig::new(false, false).await;
    rig.trip(31);
    let mut first = rig.requests(1);
    rig.traffic.reached(1).await;
    let (status, _, wait) = timeout(Duration::from_secs(3), rig.one()).await.unwrap();
    assert_eq!(status, 503);
    assert_eq!(wait, "1");
    rig.traffic.release.send_replace(true);
    assert_eq!(first.join_next().await.unwrap().unwrap().0, 200);
    assert_eq!(rig.traffic.primary.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_refused_socket_is_not_retried_for_every_model() {
    let closed = tokio::net::TcpSocket::new_v4().unwrap();
    closed.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let manifest=serde_json::from_value(serde_json::json!({
        "id":"a","version":"1","provider":{"base":format!("http://{}",closed.local_addr().unwrap()),"auth":"bearer"},
        "free_models":["m1","m2","m3"],"permissions":{"net":["127.0.0.1"],"store_key":false}
    })).unwrap();
    let state = Arc::new(GatewayState::from_manifests(
        BTreeMap::from([("a".into(), manifest)]),
        "aubridge",
    ));
    let base = serve(app(state.clone())).await;
    let response=reqwest::Client::builder().no_proxy().build().unwrap()
        .post(format!("{base}/v1/messages")).bearer_auth("aubridge")
        .json(&serde_json::json!({"model":"aubridge","stream":false,"max_tokens":100,"messages":[{"role":"user","content":"weather?"}]})).send().await.unwrap();
    assert_eq!(response.status(), 502);
    assert_eq!(state.snapshot()[0].breaker.fail_streak, 1);
}

#[tokio::test]
async fn open_circuit_has_an_explicit_retry_hint_in_chat_and_messages() {
    let rig = Rig::new(false, false).await;
    rig.trip(0);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let legacy = client
        .post(&rig.url)
        .bearer_auth("aubridge")
        .json(&serde_json::json!({
            "model":"m","messages":[{"role":"user","content":"test"}],"max_tokens":10
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(legacy.status(), 200);
    assert!(legacy.headers().contains_key("retry-after"));
    let error = legacy.text().await.unwrap();
    assert!(error.contains("event: error") && error.contains("message_stop"));
    for path in ["messages", "chat/completions"] {
        let r=client.post(rig.url.replace("messages",path)).bearer_auth("aubridge")
            .json(&serde_json::json!({"model":"m","messages":[{"role":"user","content":"test"}],"max_tokens":10,"stream":true})).send().await.unwrap();
        assert_eq!(r.status(), 503);
        assert!((1..=30).contains(
            &r.headers()["retry-after"]
                .to_str()
                .unwrap()
                .parse::<u64>()
                .unwrap()
        ));
        let body = r.json::<serde_json::Value>().await.unwrap();
        assert_eq!(body["error"]["type"], "overloaded_error");
        if path == "chat/completions" {
            assert_eq!(body["error"]["code"], "provider_recovering");
        }
    }
    assert_eq!(rig.traffic.primary.load(Ordering::SeqCst), 0);
}
