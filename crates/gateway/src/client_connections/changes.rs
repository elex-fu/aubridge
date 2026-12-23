//! Keep the latest nonempty diff per source for this gateway session.
//! Never infer removals from a failed, partial, or different-account directory.
use super::*;
use crate::catalog;
use manifest::model::ModelFacts;
use std::collections::BTreeSet;
use std::sync::RwLock;

#[derive(Clone)]
struct Change {
    binding: Option<(String, String)>,
    at: u64,
    rows: BTreeMap<String, &'static str>,
}
#[derive(Default)]
pub(crate) struct Changes(RwLock<BTreeMap<String, Change>>);

fn reduced(old: &ModelFacts, new: &ModelFacts) -> bool {
    let lost = |a, b| a == Some(true) && b == Some(false);
    let smaller = |a: Option<u64>, b| a.zip(b).is_some_and(|(x, y)| x > y);
    lost(old.tools, new.tools)
        || lost(old.image_input, new.image_input)
        || lost(old.reasoning, new.reasoning)
        || smaller(old.output, new.output)
        || smaller(old.context, new.context)
}

impl Changes {
    pub(crate) fn public(&self, old: &[catalog::Model], new: &catalog::Snapshot) {
        let convert = |models: &[catalog::Model]| {
            models
                .iter()
                .map(|m| {
                    let mut f = m.facts.clone();
                    f.tools = Some(m.tools);
                    f.context = m.context;
                    (m.id.clone(), f)
                })
                .collect::<Vec<_>>()
        };
        let before = convert(old);
        let after = convert(&new.models);
        self.record(
            "openrouter",
            None,
            new.fetched_at,
            before.iter().map(|(k, v)| (k.as_str(), v)),
            after.iter().map(|(k, v)| (k.as_str(), v)),
        );
    }
    pub(crate) fn clear(&self, id: &str) {
        self.0.write().expect("model changes lock").remove(id);
    }
    pub(crate) fn record<'a>(
        &self,
        id: &str,
        binding: Option<(&str, &str)>,
        at: u64,
        old: impl Iterator<Item = (&'a str, &'a ModelFacts)>,
        new: impl Iterator<Item = (&'a str, &'a ModelFacts)>,
    ) {
        let old: BTreeMap<_, _> = old.collect();
        let new: BTreeMap<_, _> = new.collect();
        let mut rows = BTreeMap::new();
        for (model, facts) in &old {
            match new.get(model) {
                None => {
                    rows.insert(model.to_string(), "removed");
                }
                Some(after) if reduced(facts, after) => {
                    rows.insert(model.to_string(), "reduced");
                }
                _ => {}
            }
        }
        for model in new.keys().filter(|m| !old.contains_key(*m)) {
            rows.insert(model.to_string(), "added");
        }
        if !rows.is_empty() {
            self.0.write().expect("model changes lock").insert(
                id.to_owned(),
                Change {
                    binding: binding.map(|(b, s)| (b.into(), s.into())),
                    at,
                    rows,
                },
            );
        }
    }
}

pub(super) async fn list(State(state): State<Arc<GatewayState>>) -> Response {
    let now = crate::upstream::unix_now();
    let changes = state
        .model_changes
        .0
        .read()
        .expect("model changes lock")
        .clone();
    let mut visible = Vec::new();
    for (id, change) in changes {
        let Some(manifest) = state.manifest(&id) else {
            continue;
        };
        if let Some((base, subject)) = &change.binding {
            if base != &manifest.provider.base
                || state.current_quota_subject(&manifest).as_ref() != Some(subject)
            {
                continue;
            }
        }
        visible.push((id, change, state.directory_view(&manifest).stale));
    }
    if visible.is_empty() {
        return Json(json!({"changes":[]})).into_response();
    }
    let db = state.clone();
    let history = tokio::task::spawn_blocking(move || {
        db.ledger
            .as_ref()?
            .lock()
            .ok()?
            .recent_client_models(now.saturating_sub(30 * 86400))
            .ok()
    })
    .await
    .ok()
    .flatten();
    let mut recent: BTreeMap<(String, String), BTreeSet<String>> = BTreeMap::new();
    let available = history.is_some();
    for (app, provider, model) in history.unwrap_or_default() {
        recent.entry((provider, model)).or_default().insert(app);
    }
    let apps = {
        let Ok(r) = state.client_connections.read() else {
            return unavailable();
        };
        if matches!(r.mode, Mode::Unavailable) {
            return unavailable();
        }
        r.connections
            .values()
            .filter(|c| !c.archived && c.active_at(now as i64))
            .cloned()
            .collect::<Vec<_>>()
    };
    let models: BTreeSet<_> = state.literal_models().into_iter().collect();
    let mut output = Vec::new();
    for (id, change, stale) in visible {
        for (model, event) in change.rows {
            let used = recent.get(&(id.clone(), model.clone()));
            let affected: Vec<_> = apps
                .iter()
                .filter_map(|app| {
                    let explicit = app
                        .allowed_models
                        .as_ref()
                        .is_some_and(|a| a.contains(&model));
                    let recent = used.is_some_and(|s| s.contains(&app.id));
                    (explicit || recent).then(
                        || json!({"id":app.id,"name":app.name,"explicit":explicit,"recent":recent}),
                    )
                })
                .collect();
            output.push(json!({"provider":id,"at":change.at,"stale":stale,"model":model,"event":event,"configured":models.contains(&model),"apps":affected}));
        }
    }
    output.sort_by_key(|v| {
        (
            v["apps"].as_array().is_none_or(Vec::is_empty),
            v["event"] == "added",
            std::cmp::Reverse(v["at"].as_u64()),
        )
    });
    Json(json!({"changes":output,"history_available":available})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scope_and_downgrades() {
        let log = Changes::default();
        let old = ModelFacts {
            tools: Some(true),
            ..Default::default()
        };
        let new = ModelFacts {
            tools: Some(false),
            ..Default::default()
        };
        let unknown = ModelFacts::default();
        let binding = Some(("local", "account"));
        log.record(
            "p",
            binding,
            1,
            [("a", &old), ("b", &old), ("c", &old)].into_iter(),
            [("a", &new), ("c", &unknown), ("d", &new)].into_iter(),
        );
        log.record(
            "p",
            binding,
            2,
            [("d", &new)].into_iter(),
            [("d", &new)].into_iter(),
        );
        let snapshot = log.0.read().unwrap()["p"].clone();
        assert_eq!(snapshot.at, 1);
        assert_eq!(
            snapshot.rows,
            BTreeMap::from([
                ("a".into(), "reduced"),
                ("b".into(), "removed"),
                ("d".into(), "added")
            ])
        );
        log.clear("p");
        assert!(log.0.read().unwrap().is_empty());
    }
}
