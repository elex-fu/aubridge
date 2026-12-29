//! Model checks share the request ledger, retention and deletion semantics.
use super::{Ledger, OptionalExtension};
use rusqlite::{params, Row};

pub struct ModelCheckReceipt {
    pub request_id: String,
    pub ts: u64,
    pub model: String,
    pub provider: String,
    pub outcome: String,
    pub request_path: Option<String>,
    pub attempts: String,
}

fn receipt(row: &Row<'_>) -> rusqlite::Result<ModelCheckReceipt> {
    Ok(ModelCheckReceipt {
        request_id: row.get(0)?,
        ts: row.get(1)?,
        model: row.get(2)?,
        provider: row.get(3)?,
        outcome: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
        request_path: row.get(5)?,
        attempts: row.get(6)?,
    })
}

impl Ledger {
    pub fn model_receipt(
        &self,
        client: &str,
        request: &str,
    ) -> rusqlite::Result<Option<ModelCheckReceipt>> {
        self.conn
            .query_row(
                "SELECT request_id,ts,model,provider,outcome,request_path,attempts
             FROM decisions WHERE request_id=?1 AND client_id=?2",
                params![request, client],
                receipt,
            )
            .optional()
    }

    /// Never attach a later check, another application's check, or a client-supplied purpose.
    /// The latest inconclusive/failed check supersedes an older passing check.
    pub fn latest_model_check(
        &self,
        client: &str,
        model: &str,
        before_request: Option<&str>,
        now: u64,
    ) -> rusqlite::Result<Option<ModelCheckReceipt>> {
        let bound: Option<(i64, u64)> = if let Some(request) = before_request {
            let bound = self
                .conn
                .query_row(
                    "SELECT rowid,ts FROM decisions WHERE request_id=?1 AND client_id=?2",
                    params![request, client],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            if bound.is_none() {
                return Ok(None);
            }
            bound
        } else {
            None
        };
        let until = bound.map_or(now, |(_, ts)| ts);
        self.conn
            .query_row(
                "SELECT request_id,ts,model,provider,outcome,request_path,attempts
             FROM decisions WHERE client_id=?1 AND model=?2
             AND request_path='/v1/aubridge/verify-model' AND purpose='model-check'
             AND request_id IS NOT NULL AND ts>=?3 AND ts<=?4 AND (?5 IS NULL OR rowid<?5)
             ORDER BY ts DESC,rowid DESC LIMIT 1",
                params![
                    client,
                    model,
                    until.saturating_sub(30 * 86400),
                    until,
                    bound.map(|(id, _)| id)
                ],
                receipt,
            )
            .optional()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CompletedRequest, DecisionRecord};

    #[test]
    fn checks_are_scoped_ordered_and_deleted_with_history() {
        let db = Ledger::open(":memory:").unwrap();
        let save = |id: &str, client: &str, model: &str, check: bool, outcome: &str| {
            db.record_requests(&[CompletedRequest {
                decision: DecisionRecord {
                    request_id: Some(id.into()),
                    client_id: Some(client.into()),
                    ts: 100,
                    model: model.into(),
                    provider: "source".into(),
                    outcome: outcome.into(),
                    purpose: Some("model-check".into()),
                    request_path: Some(
                        if check {
                            "/v1/aubridge/verify-model"
                        } else {
                            "/v1/messages"
                        }
                        .into(),
                    ),
                    attempts: "[]".into(),
                    ..Default::default()
                },
                usage: vec![],
            }])
            .unwrap();
        };
        save("first", "app", "m", true, "ok");
        save("foreign", "other", "m", true, "ok");
        save("actual", "app", "m", false, "ok");
        save("later", "app", "m", true, "failed");
        save("different-model", "app", "n", true, "ok");
        assert_eq!(
            db.latest_model_check("app", "m", Some("actual"), 100)
                .unwrap()
                .unwrap()
                .request_id,
            "first"
        );
        assert_eq!(
            db.latest_model_check("app", "m", None, 100)
                .unwrap()
                .unwrap()
                .outcome,
            "failed"
        );
        assert!(db
            .latest_model_check("app", "m", Some("foreign"), 100)
            .unwrap()
            .is_none());
        assert!(db.model_receipt("other", "actual").unwrap().is_none());
        assert!(db
            .latest_model_check("app", "m", None, 31 * 86400)
            .unwrap()
            .is_none());
        db.clear_request_history(&[]).unwrap();
        assert!(db
            .latest_model_check("app", "m", None, 100)
            .unwrap()
            .is_none());
    }
}
