use super::{backup, Archive};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ExportRecord {
    path: PathBuf,
    export_digest: String,
    exported_at: u64,
}
impl ExportRecord {
    pub fn save(config: &Path, path: &Path, digest: &str) -> io::Result<Self> {
        let record = Self {
            path: path.canonicalize()?,
            export_digest: digest.to_owned(),
            exported_at: crate::upstream::unix_now(),
        };
        backup::save_private(
            &config.with_file_name("work-config-last-export.json"),
            &record,
        )?;
        Ok(record)
    }
    pub fn read(config: &Path) -> io::Result<Option<Self>> {
        match backup::load_private::<Self>(&config.with_file_name("work-config-last-export.json")) {
            Ok(record)
                if record.path.is_absolute()
                    && record.export_digest.len() == 64
                    && record.export_digest.bytes().all(|b| b.is_ascii_hexdigit()) =>
            {
                Ok(Some(record))
            }
            Ok(_) => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "本机备份回执无效",
            )),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }
}

fn seconds(time: io::Result<SystemTime>) -> Option<u64> {
    time.ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs())
}

pub(super) fn file_identity(
    config: &Path,
    path: &Path,
    metadata: &std::fs::Metadata,
    digest: &str,
    version: u32,
) -> Value {
    let local = ExportRecord::read(config);
    let (relation, recorded_at) = match local {
        Ok(Some(record)) if record.export_digest == digest => {
            let relation = if record.path == path {
                "same_path_and_content"
            } else {
                "same_content"
            };
            (relation, Some(record.exported_at))
        }
        Err(_) => ("receipt_unavailable", None),
        _ => ("unknown", None),
    };
    json!({"path":path,"version":version,"max_supported_version":Archive::MAX_VERSION,
        "file_created_at":seconds(metadata.created()),"file_modified_at":seconds(metadata.modified()),
        "receipt_match":relation,"matching_exported_at":recorded_at})
}
