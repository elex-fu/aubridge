//! Read-only, scoped suggestions and an explicit single-dispatch capability check.
//! The admin preview cannot run inference. Redemption requires the same app's key.
use super::*;
use crate::diagnostics;
use crate::route_plan::{self, Candidate, PlanPurpose};
use crate::state::ConnectionVersion;
use crate::upstream::unix_now;
use axum::http::HeaderMap;
use manifest::schema::ProviderKind;
use proto::protocol::MessagesRequest;
use serde_json::Value;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(120);
const LIMIT: usize = 128;

#[derive(Default)]
pub(crate) struct Tickets(Mutex<BTreeMap<String, Probe>>);

pub(crate) struct Probe {
    client: String,
    revision: i64,
    budget_revision: u64,
    pub(crate) provider: String,
    pub(crate) kind: ProviderKind,
    pub(crate) model: String,
    tools: bool,
    structured: bool,
    created: Instant,
    version: ConnectionVersion,
    subject: String,
    cli_epoch: Option<Arc<()>>,
}

impl Probe {
    fn current(&self, state: &GatewayState) -> bool {
        self.created.elapsed() < TTL
            && state.is_serving()
            && grant(state, &self.client).is_ok_and(|c| c.revision == self.revision)
            && state.model_permitted(Some(&self.client), &self.model)
            && state.group_of(&self.model).is_none()
            && !state.provider_paused(&self.provider)
    }

    pub(crate) fn check(
        &self,
        state: &GatewayState,
        version: &ConnectionVersion,
        subject: &str,
        epoch: Option<&Arc<()>>,
    ) -> Result<(), &'static str> {
        let same_epoch = match (&self.cli_epoch, epoch) {
            (Some(a), Some(b)) => Arc::ptr_eq(a, b),
            (None, None) => true,
            _ => false,
        };
        // The ledger has admitted this request by now. Its own hold can block
        // subsequent calls, so only compare policy revision at this boundary.
        if self.current(state)
            && Arc::ptr_eq(version, &self.version)
            && self.subject == subject
            && same_epoch
            && budget(state, &self.client).is_ok_and(|b| b.revision == self.budget_revision)
        {
            Ok(())
        } else {
            Err(route_plan::PROVIDER_CHANGED)
        }
    }
}

fn grant(state: &GatewayState, id: &str) -> Result<ClientConnection, &'static str> {
    let registry = state
        .client_connections
        .read()
        .map_err(|_| "registry-unavailable")?;
    if matches!(registry.mode, Mode::Unavailable) {
        return Err("registry-unavailable");
    }
    registry
        .connections
        .get(id)
        .filter(|c| !c.archived && c.active_at(unix_now() as i64))
        .cloned()
        .ok_or("client-inactive")
}
fn budget(state: &GatewayState, id: &str) -> Result<ledger::client_budget::Report, &'static str> {
    state
        .ledger
        .as_ref()
        .and_then(|db| db.lock().ok()?.client_budget(id, unix_now()).ok())
        .ok_or("client-budget-unavailable")
}
fn request(model: &str, tools: bool) -> MessagesRequest {
    let mut value = json!({"model":model,"max_tokens":16,"stream":false,"messages":[{"role":"user","content":"Reply with HELLO only."}]});
    if tools {
        value["max_tokens"] = json!(64);
        value["messages"][0]["content"] =
            json!("Call confirm_ready with code OK. Do not answer in prose.");
        value["tools"] = json!([{"name":"confirm_ready","description":"Report readiness","input_schema":{"type":"object","properties":{"code":{"type":"string","enum":["OK"]}},"required":["code"],"additionalProperties":false}}]);
        value["tool_choice"] = json!({"type":"tool","name":"confirm_ready"});
    }
    serde_json::from_value(value).expect("static verification prompt")
}

fn check_request(model: &str, tools: bool, structured: bool) -> MessagesRequest {
    if !structured {
        return request(model, tools);
    }
    serde_json::from_value(json!({"model":model,"max_tokens":128,"stream":false,
        "messages":[{"role":"user","content":"For the numbers [2, 5, 8], return only a JSON object with exactly two fields: even (the even numbers in input order) and sum (the sum of all input numbers). Do not include markdown or explanations."}]
    })).expect("static structured task")
}

fn chat_id(id: &str) -> bool {
    !id.is_empty()
        && id != crate::AUTO_MODEL
        && !id.starts_with("free/")
        && router::parse_members(id).is_none()
        && !id
            .rsplit('/')
            .next()
            .unwrap_or(id)
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|s| {
                [
                    "embedding",
                    "embeddings",
                    "embed",
                    "rerank",
                    "reranker",
                    "tts",
                    "whisper",
                    "moderation",
                ]
                .iter()
                .any(|t| s.eq_ignore_ascii_case(t))
            })
}

pub(super) struct Advice {
    pub app: ClientConnection,
    pub budget: ledger::client_budget::Report,
    pub choices: Vec<Candidate>,
}
pub(super) fn suggest(
    state: &GatewayState,
    id: &str,
    tools: bool,
    exact: Option<&str>,
) -> Result<Advice, &'static str> {
    let app = grant(state, id)?;
    if !state.is_serving() {
        return Err("gateway-paused");
    }
    let budget = budget(state, id)?;
    if let Some(block) = budget.block {
        return Err(block.code);
    }
    let allowed = |m: &str| {
        chat_id(m)
            && app
                .allowed_models
                .as_ref()
                .is_none_or(|a| a.iter().any(|v| v == m))
            && state.group_of(m).is_none()
    };
    if exact.is_some_and(|m| !allowed(m)) {
        return Err("client-model-denied");
    }
    let plan = route_plan::plan_for(
        state,
        &request(exact.unwrap_or(crate::AUTO_MODEL), tools),
        &HeaderMap::new(),
        unix_now(),
        PlanPurpose::Recommendations(id),
        tools,
        |manifest, model| {
            if let Some(facts) = manifest.model_facts.get(model) {
                let text = |modes: &[String]| {
                    modes.is_empty() || modes.iter().any(|s| s.eq_ignore_ascii_case("text"))
                };
                if !text(&facts.input_modalities)
                    || !text(&facts.output_modalities)
                    || (tools && facts.tools == Some(false))
                {
                    return Some(route_plan::Block::new("capability-mismatch", None));
                }
            }
            if !allowed(model) {
                return Some(route_plan::Block::new("client-model-denied", None));
            }
            (crate::openrouter::applies(manifest) && !crate::catalog::free_id(model))
                .then(|| route_plan::Block::new(crate::openrouter::RESTRICTED, None))
        },
    );
    if let Some(issue) = plan.cost_policy_issue {
        return Err(issue);
    }
    if plan.ordered.is_empty() {
        return Err(if app.free_only {
            "client-free-only"
        } else if tools {
            "no-tool-model"
        } else {
            "no-eligible-model"
        });
    }
    Ok(Advice {
        app,
        budget,
        choices: plan.ordered,
    })
}
/// Resolve a concrete grant-scoped ID for client setup. A user-selected
/// model must still pass the same checks when the preview is committed.
pub(super) fn setup_model(
    state: &GatewayState,
    id: &str,
    preferred: Option<&str>,
) -> Option<String> {
    suggest(state, id, false, preferred)
        .ok()?
        .choices
        .into_iter()
        .next()
        .map(|c| c.model)
}

fn private(value: Value) -> Response {
    (
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(value),
    )
        .into_response()
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub(super) struct Options {
    #[serde(default)]
    tools: bool,
    model: Option<String>,
}
pub(super) async fn list(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(q): Query<Options>,
) -> Response {
    let now = unix_now();
    let result = match suggest(&state, &id, q.tools, q.model.as_deref()) {
        Err(reason) => json!({"client_id":id,"checked_at":now,"block":reason,"choices":[]}),
        Ok(a) => {
            let remaining = [&a.budget.day, &a.budget.week, &a.budget.month]
                .into_iter()
                .filter_map(|w| w.remaining_calls)
                .min();
            let choices: Vec<_> = a
                .choices
                .iter()
                .take(3)
                .map(|c| json!({"model":c.model,"provider":c.manifest.id,"kind":c.manifest.kind}))
                .collect();
            json!({"client_id":id,"revision":a.app.revision,"budget_revision":a.budget.revision,
                "checked_at":now,"free_only":a.app.free_only,"remaining_calls":remaining,
                "choices":choices})
        }
    };
    private(result)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Selection {
    model: String,
    provider: String,
    kind: ProviderKind,
    tools: bool,
    #[serde(default)]
    structured: bool,
    revision: i64,
    budget_revision: u64,
}
fn stale() -> Response {
    error(StatusCode::CONFLICT, "model-check-refresh")
}
pub(super) async fn prepare(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(q): Json<Selection>,
) -> Response {
    if q.structured && q.tools {
        return error(StatusCode::BAD_REQUEST, "invalid-check-task");
    }
    let Ok(a) = suggest(&state, &id, q.tools, Some(&q.model)) else {
        return stale();
    };
    if q.revision != a.app.revision || q.budget_revision != a.budget.revision {
        return stale();
    }
    let Some(c) = a
        .choices
        .iter()
        .find(|c| c.model == q.model && c.manifest.id == q.provider && c.manifest.kind == q.kind)
    else {
        return stale();
    };
    let Ok((_, version)) = state.dispatch_credential(&c.manifest) else {
        return stale();
    };
    let binding = if crate::claude_cli::owns(&c.manifest) {
        state.claude_cli.binding().map(|(s, e)| (s, Some(e)))
    } else {
        state.current_quota_subject(&c.manifest).map(|s| (s, None))
    };
    let Some((subject, cli_epoch)) = binding else {
        return stale();
    };
    let Ok(ticket) = crate::runtime::random_token() else {
        return unavailable();
    };
    let Ok(mut tickets) = state.model_checks.0.lock() else {
        return unavailable();
    };
    tickets.retain(|_, p| p.created.elapsed() < TTL);
    if tickets.len() >= LIMIT {
        return error(StatusCode::TOO_MANY_REQUESTS, "too-many-previews");
    }
    let req = check_request(&q.model, q.tools, q.structured);
    let remaining = [&a.budget.day, &a.budget.week, &a.budget.month]
        .into_iter()
        .filter_map(|w| w.remaining_calls)
        .min();
    let preview = json!({"ticket":ticket,"model":q.model,"provider":q.provider,"kind":q.kind,"tools":q.tools,
        "prompt":req.messages[0].content,"max_tokens":req.max_tokens,"expires_in":TTL.as_secs(),"remaining_calls":remaining,"structured":q.structured});
    tickets.insert(
        ticket,
        Probe {
            client: id,
            revision: q.revision,
            budget_revision: q.budget_revision,
            provider: q.provider,
            kind: q.kind,
            model: q.model,
            tools: q.tools,
            structured: q.structured,
            created: Instant::now(),
            version,
            subject,
            cli_epoch,
        },
    );
    private(preview)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Consent {
    ticket: String,
    confirm: bool,
    allow_subscription: bool,
}
fn passed(value: &Value, tools: bool) -> bool {
    let Some(blocks) = value["content"].as_array() else {
        return false;
    };
    let mut visible = blocks
        .iter()
        .filter(|b| !matches!(b["type"].as_str(), Some("thinking" | "redacted_thinking")));
    let Some(b) = visible.next() else {
        return false;
    };
    if visible.next().is_some() {
        return false;
    }
    if tools {
        value["stop_reason"] == "tool_use"
            && b["type"] == "tool_use"
            && b["name"] == "confirm_ready"
            && b["input"] == json!({"code":"OK"})
    } else {
        value["stop_reason"] == "end_turn"
            && b["type"] == "text"
            && b["text"].as_str().is_some_and(|s| s.trim() == "HELLO")
    }
}

fn structured_passed(value: &Value) -> bool {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Answer {
        even: [i64; 2],
        sum: i64,
    }
    let Some(blocks) = value["content"].as_array() else {
        return false;
    };
    let visible: Vec<_> = blocks
        .iter()
        .filter(|b| !matches!(b["type"].as_str(), Some("thinking" | "redacted_thinking")))
        .collect();
    value["stop_reason"] == "end_turn"
        && visible.len() == 1
        && visible[0]["type"] == "text"
        && visible[0]["text"]
            .as_str()
            .and_then(|s| serde_json::from_str::<Answer>(s).ok())
            .is_some_and(|answer| answer.even == [2, 8] && answer.sum == 15)
}
#[derive(Clone)]
pub(crate) struct CheckEvidence(pub(crate) Value);
impl Probe {
    pub(crate) fn metadata(&self) -> Value {
        json!({"tools":self.tools,"scope":if self.structured {"structured-sample"}else{"basic"}})
    }

    pub(crate) fn evidence(
        &self,
        message: &Value,
        usage: &crate::stream::ReportedUsage,
        protocol: manifest::schema::WireProtocol,
    ) -> CheckEvidence {
        let identity = match usage.model_evidence() {
            "conflict" => "conflict",
            "reported" if usage.model.as_ref() == Some(&self.model) => "same",
            "reported" => "different",
            _ => "unknown",
        };
        let passed = if self.structured {
            structured_passed(message)
        } else {
            passed(message, self.tools)
        };
        CheckEvidence(json!({
            "state": if passed {"verified"}else{"inconclusive"},
            "status":200,"provider":self.provider,"model":self.model,"tools":self.tools,"protocol":protocol,
            "scope":if self.structured {"structured-sample"}else{"basic"},
            "identity":identity,"input_tokens":usage.input_with_cache(protocol),"output_tokens":usage.output,
        }))
    }
}

pub(super) async fn verify(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    Json(input): Json<Consent>,
) -> Response {
    let Some(client) = diagnostics::client_id(&headers) else {
        return error(StatusCode::FORBIDDEN, "app-key-required");
    };
    let probe = {
        let Ok(mut tickets) = state.model_checks.0.lock() else {
            return unavailable();
        };
        let Some(p) = tickets.get(&input.ticket) else {
            return stale();
        };
        if client != p.client
            || !input.confirm
            || (p.kind == ProviderKind::Subscription && !input.allow_subscription)
        {
            return error(StatusCode::FORBIDDEN, "model-check-consent-required");
        }
        tickets.remove(&input.ticket).expect("checked while locked")
    };
    if !probe.current(&state)
        || !budget(&state, client)
            .is_ok_and(|b| b.revision == probe.budget_revision && b.block.is_none())
    {
        return stale();
    }
    // No caller-provided message, tool, continuation, routing or provider headers.
    let mut trusted = HeaderMap::new();
    for key in [
        diagnostics::AGENT,
        diagnostics::CLIENT_ID,
        diagnostics::REQUEST_ID,
        diagnostics::REQUEST_BYTES,
        diagnostics::REQUEST_PATH,
    ] {
        if let Some(v) = headers.get(key) {
            trusted.insert(key, v.clone());
        }
    }
    let req = check_request(&probe.model, probe.tools, probe.structured);
    let body = serde_json::to_string(&req).expect("static verification request");
    let mut response = crate::upstream::verify_model(state, &req, &trusted, &body, &probe).await;
    let value = response.extensions_mut().remove::<CheckEvidence>().map(|proof|proof.0).unwrap_or_else(||json!({
        "state":"failed","status":response.status().as_u16(),"model":probe.model,"provider":probe.provider,"tools":probe.tools
    }));
    diagnostics::recorded(private(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn structured_task_requires_correct_values_and_a_complete_reply() {
        let answer = |text: &str, stop: &str| json!({"content":[{"type":"text","text":text}],"stop_reason":stop});
        assert!(structured_passed(&answer(
            r#"{"sum":15,"even":[2,8]}"#,
            "end_turn"
        )));
        for text in [
            r#"{"sum":10,"even":[2,8]}"#,
            r#"{"sum":15,"even":[8,2]}"#,
            r#"{"sum":15,"even":[2,8],"extra":true}"#,
            r#"{"sum":0,"sum":15,"even":[2,8]}"#,
            "```json\n{}\n```",
            "HELLO",
        ] {
            assert!(!structured_passed(&answer(text, "end_turn")));
        }
        assert!(!structured_passed(&answer(
            r#"{"sum":15,"even":[2,8]}"#,
            "max_tokens"
        )));
        assert_eq!(check_request("m", false, true).max_tokens, 128);
    }
    #[test]
    fn probes_require_a_complete_answer() {
        assert_eq!(request("m", true).max_tokens, 64);
        assert_eq!(request("m", false).max_tokens, 16);
        let mut answer =
            json!({"content":[{"type":"text","text":" HELLO\n"}],"stop_reason":"end_turn"});
        assert!(passed(&answer, false));
        assert!(!passed(&answer, true));
        answer["stop_reason"] = json!("max_tokens");
        assert!(!passed(&answer, false));
        let mut tool = json!({"content":[{"type":"tool_use","name":"confirm_ready","input":{"code":"OK"}}],"stop_reason":"tool_use"});
        assert!(passed(&tool, true));
        tool["content"][0]["input"]["extra"] = json!(true);
        assert!(!passed(&tool, true));
    }
    #[test]
    fn never_suggest_routing_names_or_embedding_endpoints() {
        for m in [
            "aubridge",
            "free/a",
            "owner/text-embedding-3-small",
            "vendor/rerank-3",
            "whisper-1",
        ] {
            assert!(!chat_id(m));
        }
        assert!(chat_id("vendor/model:free"));
    }
}
