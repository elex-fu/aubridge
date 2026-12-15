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
struct Receipt {
    entry_digest: String,
    created: bool,
    was_null: bool,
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
                if let Some(proof) = receipt
                    .as_ref()
                    .filter(|p| p.entry_digest == digest(&entry.to_string()))
                {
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
            original,
            marker,
            range,
            comma,
            created,
            was_null,
        })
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
                    entry_digest: digest(&entry),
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
