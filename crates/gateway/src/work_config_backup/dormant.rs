use super::{backup, err, BTreeMap, BTreeSet, PendingRestore, Source, SourceKind, Value};
use serde_json::json;

fn sources(record: &PendingRestore) -> impl Iterator<Item = &Source> {
    record.payload.sources.iter().filter(|source| {
        source.source == SourceKind::Custom && record.payload.paused_providers.contains(&source.id)
    })
}

// Old records contain the entire imported configuration, including the selected apps.
// Only paused custom source definitions, their model choices and dependent groups
// contribute to a dormant restore. Keep distinct definitions for conflict detection on export.
pub(super) fn records(
    document: &Value,
    additional: Option<&PendingRestore>,
) -> Result<Vec<PendingRestore>, String> {
    let stored: Vec<PendingRestore> = document
        .get("dormant_work_config_restores")
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()
        .map_err(err)?
        .unwrap_or_default();
    let mut entries = Vec::new();
    let mut seen = BTreeSet::new();
    for (mut record, new) in stored
        .into_iter()
        .map(|r| (r, false))
        .chain(additional.cloned().map(|r| (r, true)))
    {
        let mut models = BTreeSet::new();
        let mut contributes = false;
        for source in sources(&record) {
            let selection = record.payload.model_selections.get(&source.id);
            let item = json!(["source", source, selection]);
            contributes |= seen.insert(backup::digest(&serde_json::to_vec(&item).map_err(err)?));
            models.extend(source.models.iter().cloned());
        }
        for group in &record.payload.groups {
            if group.members.iter().any(|model| models.contains(model)) {
                let item = json!(["group", group]);
                contributes |=
                    seen.insert(backup::digest(&serde_json::to_vec(&item).map_err(err)?));
            }
        }
        if contributes {
            if new && entries.len() >= 32 {
                return Err("休眠恢复意图数量已达上限，请先处理现有意图".into());
            }
            // Missing sources may share a group with an enabled source. Retain its
            // definition for group references, without marking it as dormant.
            let ids: BTreeSet<_> = sources(&record).map(|source| source.id.clone()).collect();
            record
                .payload
                .groups
                .retain(|g| g.members.iter().any(|m| models.contains(m)));
            let group_models: BTreeSet<_> = record
                .payload
                .groups
                .iter()
                .flat_map(|g| &g.members)
                .collect();
            record.payload.sources.retain(|s| {
                ids.contains(&s.id) || s.models.iter().any(|m| group_models.contains(m))
            });
            record
                .payload
                .paused_providers
                .retain(|id| ids.contains(id));
            record
                .payload
                .model_selections
                .retain(|id, _| ids.contains(id));
            record.payload.manual_apps.clear();
            record.payload.client_wiring.clear();
            record.payload.cost_intent = None;
            record.payload.chatgpt_login_source.clear();
            record.bound_sources.clear();
            record.selected_payload_digest = None;
            entries.push(record);
        }
    }
    Ok(entries)
}

pub(super) fn visible_sources<'a>(
    records: &'a [PendingRestore],
    document: &Value,
) -> Result<Vec<&'a Source>, String> {
    let configured: BTreeSet<_> = document["providers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|provider| provider["id"].as_str())
        .collect();
    let mut visible = BTreeMap::new();
    for source in records.iter().flat_map(sources) {
        if !configured.contains(source.id.as_str()) {
            visible.insert((&source.id, source.identity().map_err(err)?), source);
        }
    }
    Ok(visible.into_values().collect())
}
