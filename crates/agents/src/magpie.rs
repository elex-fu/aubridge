//! Magpie's local provider list. Keep unrelated JSON byte-for-byte, including
//! numbers outside the JS safe integer range. Never stash a copy of the catalog.
use crate::{atomic_create, atomic_write, credential_digest as digest, is_registered_credential};
use jsonc_parser::{common::Ranged, parse_to_ast};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs, io,
    ops::Range,
    path::{Path, PathBuf},
};

const EMPTY: &str = "{\"providers\":[]}\n";
const MAX: u64 = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Add,
    Remove,
    Conflict,
}

#[derive(Serialize)]
pub struct Preview {
    pub action: Action,
    pub path: PathBuf,
    pub provider: String,
    pub base: String,
    pub model: String,
    pub fingerprint: String,
    pub new_file: bool,
}

#[derive(Serialize, Deserialize)]
struct RecoveryState {
    entry_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous_model: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Receipt {
    #[serde(flatten)]
    current: RecoveryState,
    // Recognize either side if interrupted between the two atomic writes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    interrupted: Option<RecoveryState>,
    created: bool,
    was_null: bool,
}

/// Metadata for the owning gateway. The credential stays inside the file adapter.
pub struct Binding {
    pub matches_key: bool,
    pub previous_model: Option<String>,
}

struct Owned {
    entry: Value,
    range: Range<usize>,
    previous_model: Option<String>,
}

pub struct Target<'a> {
    pub config_root: &'a Path,
    pub state_dir: &'a Path,
    pub client_id: &'a str,
    pub model: &'a str,
    pub port: u16,
}

struct Plan {
    preview: Preview,
    owned: Option<Owned>,
    original: String,
    marker: PathBuf,
    range: Range<usize>,
    comma: bool,
    was_null: bool,
    created: bool,
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "unsupported Magpie configuration",
    )
}
fn stale() -> io::Error {
    io::Error::new(io::ErrorKind::AlreadyExists, "Magpie preview changed")
}

fn check_dir(path: &Path) -> io::Result<()> {
    if !path.is_absolute() {
        return Err(invalid());
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        _ => Err(invalid()),
    }
}
fn read(path: &Path) -> io::Result<Option<String>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && meta.len() <= MAX => {
            #[cfg(unix)]
            if std::os::unix::fs::MetadataExt::nlink(&meta) != 1 {
                return Err(invalid());
            }
            fs::read_to_string(path).map(Some)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err(invalid()),
    }
}

impl Target<'_> {
    pub fn preview(&self) -> io::Result<Preview> {
        Ok(self.plan()?.preview)
    }

    fn plan(&self) -> io::Result<Plan> {
        let dir = self.config_root.join("magpie");
        for d in [self.config_root, &dir, self.state_dir] {
            check_dir(d)?;
        }
        let path = dir.join("providers.json");
        let provider = format!("aubridge-{}", &digest(self.client_id)[..12]);
        let marker = self.state_dir.join(format!("magpie-{provider}.json"));
        let proof = read(&marker)?;
        let receipt = proof
            .as_deref()
            .map(serde_json::from_str::<Receipt>)
            .transpose()
            .map_err(|_| invalid())?;
        let file = read(&path)?;
        let new_file = file.is_none();
        let original = file.unwrap_or_else(|| EMPTY.into());
        let doc: Value = serde_json::from_str(&original).map_err(|_| invalid())?;
        let ast = parse_to_ast(&original, &Default::default(), &Default::default())
            .map_err(|_| invalid())?;
        let obj = ast
            .value
            .as_ref()
            .and_then(|v| v.as_object())
            .ok_or_else(invalid)?;
        let mut lists = obj
            .properties
            .iter()
            .filter(|p| p.name.as_str().eq_ignore_ascii_case("providers"));
        let list = lists.next().ok_or_else(invalid)?;
        if lists.next().is_some() || list.name.as_str() != "providers" {
            return Err(invalid());
        }
        let mut base = format!("http://127.0.0.1:{}/v1", self.port);
        let mut model = self.model.to_string();
        let mut action = Action::Add;
        let mut comma = false;
        let mut range = list.value.start()..list.value.end();
        let mut was_null = doc["providers"].is_null();
        let mut created = new_file;
        let mut owned = None;
        if !was_null {
            let elements = &list.value.as_array().ok_or_else(invalid)?.elements;
            let at = elements.last().map_or(list.value.start() + 1, |e| e.end());
            range = at..at;
            comma = !elements.is_empty();
            let mut ids = std::collections::HashSet::new();
            for (i, item) in elements.iter().enumerate() {
                let fields = &item.as_object().ok_or_else(invalid)?.properties;
                let mut names = std::collections::HashSet::new();
                if fields
                    .iter()
                    .any(|p| !names.insert(p.name.as_str().to_ascii_lowercase()))
                {
                    return Err(invalid());
                }
                let entry = &doc["providers"][i];
                let id = entry["id"].as_str().ok_or_else(invalid)?;
                if id.is_empty() || !ids.insert(id.to_ascii_lowercase()) {
                    return Err(invalid());
                }
                if !id.eq_ignore_ascii_case(&provider) {
                    continue;
                }
                action = Action::Conflict;
                let hash = digest(&entry.to_string());
                if let Some((proof, snapshot)) = receipt.as_ref().and_then(|r| {
                    std::iter::once(&r.current)
                        .chain(r.interrupted.iter())
                        .find(|v| v.entry_digest == hash)
                        .map(|v| (r, v))
                }) {
                    owned = Some(Owned {
                        entry: entry.clone(),
                        range: item.start()..item.end(),
                        previous_model: snapshot.previous_model.clone(),
                    });
                    base = entry["chat"].as_str().ok_or_else(invalid)?.to_owned();
                    model = entry["models"][0].as_str().ok_or_else(invalid)?.to_owned();
                    action = Action::Remove;
                    created = proof.created;
                    was_null = proof.was_null && elements.len() == 1;
                    range = if was_null {
                        list.value.start()..list.value.end()
                    } else if i > 0 {
                        elements[i - 1].end()..item.end()
                    } else {
                        item.start()..elements.get(1).map_or(item.end(), |e| e.start())
                    };
                }
            }
        }
        let fingerprint = digest(
            &json!([
                path,
                provider,
                base,
                model,
                new_file,
                digest(&original),
                proof
            ])
            .to_string(),
        );
        let preview = Preview {
            action,
            path,
            provider,
            base,
            model,
            fingerprint,
            new_file,
        };
        Ok(Plan {
            preview,
            owned,
            original,
            marker,
            range,
            comma,
            created,
            was_null,
        })
    }

    pub fn inspect(
        &self,
        accepts: impl FnOnce(&str) -> bool,
    ) -> io::Result<(Preview, Option<Binding>)> {
        let plan = self.plan()?;
        let binding = plan.owned.map(|owned| Binding {
            matches_key: owned.entry["key"].as_str().is_some_and(accepts),
            previous_model: owned.previous_model,
        });
        Ok((plan.preview, binding))
    }

    /// Replace only our entry. A replacement key must be approved by the owning grant.
    /// An undo restores the last model on the current loopback port.
    pub fn repair(
        &self,
        expected: &str,
        undo: bool,
        replacement: Option<&str>,
        accepts: impl FnOnce(&str) -> bool,
    ) -> io::Result<()> {
        let mut plan = self.plan()?;
        let p = &plan.preview;
        let Some(owned) = plan.owned else {
            return Err(stale());
        };
        let base = format!("http://127.0.0.1:{}/v1", self.port);
        let installed = owned.entry["key"].as_str().ok_or_else(invalid)?;
        let key = replacement.unwrap_or(installed);
        if p.action != Action::Remove
            || expected != p.fingerprint
            || !is_registered_credential(key)
            || !accepts(key)
            || (replacement.is_some() && (undo || key == installed))
            || (undo && owned.previous_model.as_deref() != Some(self.model))
            || (replacement.is_none() && p.model == self.model && p.base == base)
            || self.model.trim().is_empty()
            || self.port == 0
        {
            return Err(stale());
        }
        let mut entry = owned.entry;
        let old = RecoveryState {
            entry_digest: digest(&entry.to_string()),
            previous_model: owned.previous_model,
        };
        if let Some(new_key) = replacement {
            entry["key"] = json!(new_key);
        }
        entry["models"] = json!([self.model]);
        entry["chat"] = json!(base);
        let updated = entry.to_string();
        let previous_model = if undo {
            None
        } else if self.model != p.model {
            Some(p.model.clone())
        } else {
            old.previous_model.clone()
        };
        let mut receipt = Receipt {
            current: RecoveryState {
                entry_digest: digest(&updated),
                previous_model,
            },
            interrupted: Some(old),
            created: plan.created,
            was_null: plan.was_null,
        };
        let before = digest(&plan.original);
        plan.original.replace_range(owned.range, &updated);
        if plan.original.len() as u64 > MAX
            || serde_json::from_str::<Value>(&plan.original).is_err()
        {
            return Err(invalid());
        }
        atomic_write(
            &plan.marker,
            &serde_json::to_vec(&receipt).map_err(|_| invalid())?,
        )?;
        if read(&p.path)?.is_none_or(|v| digest(&v) != before) {
            return Err(stale());
        }
        atomic_write(&p.path, plan.original.as_bytes())?;
        // The dual receipt already proves the installed entry. Compact it after
        // publication so even a cleanup failure leaves an undoable installation.
        receipt.interrupted = None;
        if let Ok(bytes) = serde_json::to_vec(&receipt) {
            let _ = atomic_write(&plan.marker, &bytes);
        }
        Ok(())
    }

    /// Serialize gateway writers outside this method. The external app must be closed.
    pub fn apply(&self, action: Action, expected: &str, secret: Option<&str>) -> io::Result<()> {
        let mut plan = self.plan()?;
        let p = &plan.preview;
        if p.fingerprint != expected || p.action != action || action == Action::Conflict {
            return Err(stale());
        }
        let old = digest(&plan.original);
        let marker = match action {
            Action::Add => {
                let key = secret
                    .filter(|s| is_registered_credential(s))
                    .ok_or_else(invalid)?;
                let entry = json!({"id":p.provider,"name":format!("Aubridge {}",&p.provider[9..]),
                    "key":key,"chat":p.base,"baseAPI":"chat","models":[p.model]})
                .to_string();
                let receipt = Receipt {
                    current: RecoveryState {
                        entry_digest: digest(&entry),
                        previous_model: None,
                    },
                    interrupted: None,
                    created: plan.created,
                    was_null: plan.was_null,
                };
                let text = if plan.was_null {
                    format!("[{entry}]")
                } else if plan.comma {
                    format!(",{entry}")
                } else {
                    entry
                };
                plan.original.replace_range(plan.range, &text);
                Some(serde_json::to_vec(&receipt).map_err(|_| invalid())?)
            }
            Action::Remove if secret.is_none() => {
                plan.original
                    .replace_range(plan.range, if plan.was_null { "null" } else { "" });
                None
            }
            _ => return Err(invalid()),
        };
        if plan.original.len() as u64 > MAX
            || serde_json::from_str::<Value>(&plan.original).is_err()
        {
            return Err(invalid());
        }
        // Write only a hash before installing the key. On interruption a missing row
        // is still addable, and a completed installation remains undoable.
        if let Some(bytes) = marker {
            atomic_write(&plan.marker, &bytes)?;
        }
        if p.new_file {
            return atomic_create(&p.path, plan.original.as_bytes());
        }
        if read(&p.path)?.is_none_or(|raw| digest(&raw) != old) {
            return Err(stale());
        }
        if action == Action::Remove && plan.created && plan.original == EMPTY {
            fs::remove_file(&p.path)?;
        } else {
            atomic_write(&p.path, plan.original.as_bytes())?;
        }
        if action == Action::Remove {
            let _ = fs::remove_file(plan.marker);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repair_preserves_credentials_foreign_data_and_one_step_undo() {
        let root = std::env::temp_dir().join(format!("aubridge-repair-{}", std::process::id()));
        let state = root.join("state");
        let mut t = Target {
            config_root: &root,
            state_dir: &state,
            client_id: "repair",
            model: "before",
            port: 9100,
        };
        let key = format!("abk1_{}", "b".repeat(64));
        let p = t.preview().unwrap();
        fs::create_dir_all(p.path.parent().unwrap()).unwrap();
        let original = r#"{"providers":[{"id":"elsewhere","key":"leave me"}],"large":12345678901234567890123456789}"#;
        fs::write(&p.path, original).unwrap();
        t.apply(Action::Add, &t.preview().unwrap().fingerprint, Some(&key))
            .unwrap();
        let first = t.preview().unwrap();
        let marker = state.join(format!("magpie-{}.json", first.provider));
        assert!(!fs::read_to_string(&marker).unwrap().contains(&key));
        t.port = 9200;
        t.model = "next";
        assert!(t
            .repair(&first.fingerprint, false, None, |_| false)
            .is_err());
        assert!(t.repair(&first.fingerprint, true, None, |_| true).is_err());
        t.repair(&first.fingerprint, false, None, |k| k == key)
            .unwrap();
        let (next, proof) = t.inspect(|k| k == key).unwrap();
        assert_eq!(next.model, "next");
        assert_eq!(next.base, "http://127.0.0.1:9200/v1");
        let proof = proof.unwrap();
        assert!(proof.matches_key);
        assert_eq!(proof.previous_model.as_deref(), Some("before"));
        assert!(!fs::read_to_string(&marker).unwrap().contains(&key));
        t.model = "before";
        assert!(t.repair(&first.fingerprint, true, None, |_| true).is_err());
        t.repair(&next.fingerprint, true, None, |k| k == key)
            .unwrap();
        let (undo, proof) = t.inspect(|k| k == key).unwrap();
        assert_eq!(undo.model, "before");
        assert_eq!(undo.base, next.base);
        assert!(proof.unwrap().previous_model.is_none());
        t.apply(Action::Remove, &undo.fingerprint, None).unwrap();
        assert_eq!(fs::read_to_string(&p.path).unwrap(), original);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn preview_roundtrip_and_external_edits() {
        let root = std::env::temp_dir().join(format!("aubridge-magpie-{}", std::process::id()));
        let state = root.join("state");
        let target = Target {
            config_root: &root,
            state_dir: &state,
            client_id: "demo",
            model: "test",
            port: 9876,
        };
        let key = format!("abk1_{}", "a".repeat(64));
        let p = target.preview().unwrap();
        assert!(!p.path.exists());
        target
            .apply(Action::Add, &p.fingerprint, Some(&key))
            .unwrap();
        let back = target.preview().unwrap();
        assert_eq!(back.action, Action::Remove);
        assert!(!serde_json::to_string(&back).unwrap().contains(&key));
        target
            .apply(Action::Remove, &back.fingerprint, None)
            .unwrap();
        assert!(!p.path.exists());
        for raw in [
            r#"{"providers":null}"#,
            r#"{"providers":[ { "id":"other","key":"keep" } ],"custom":12345678901234567890}"#,
        ] {
            fs::write(&p.path, raw).unwrap();
            let preview = target.preview().unwrap();
            fs::write(&p.path, format!("{raw} ")).unwrap();
            assert!(target
                .apply(Action::Add, &preview.fingerprint, Some(&key))
                .is_err());
            let fresh = target.preview().unwrap();
            target
                .apply(Action::Add, &fresh.fingerprint, Some(&key))
                .unwrap();
            let added = fs::read_to_string(&p.path).unwrap();
            fs::write(&p.path, added.replace("test", "changed")).unwrap();
            assert_eq!(target.preview().unwrap().action, Action::Conflict);
            fs::write(&p.path, added).unwrap();
            target
                .apply(Action::Remove, &target.preview().unwrap().fingerprint, None)
                .unwrap();
            assert_eq!(fs::read_to_string(&p.path).unwrap(), format!("{raw} "));
        }
        for bad in [
            "",
            "[]",
            r#"{"providers":[],"providers":[]}"#,
            r#"{"providers":[{"id":"x","id":"y"}]}"#,
        ] {
            fs::write(&p.path, bad).unwrap();
            assert!(target.preview().is_err());
        }
        #[cfg(unix)]
        {
            fs::remove_file(&p.path).unwrap();
            std::os::unix::fs::symlink(root.join("outside"), &p.path).unwrap();
            assert!(target.preview().is_err());
        }
        fs::remove_dir_all(root).unwrap();
    }
}
