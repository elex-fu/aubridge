use std::sync::LazyLock;

// A receipt's final outcome can include a new or legacy code. Public reports only
// carry known labels. The same classification is used for counts, pages and CSV.
const KNOWN: &[(&str, &str)] = &[
    ("client-call-limit", "次数上限拦截"),
    ("client-token-limit", "token 上限拦截"),
    ("client-model-denied", "模型范围拦截"),
    ("client-usage-pending", "请求等待结算"),
    ("client-usage-unknown", "用量未完整报告"),
    ("client-budget-unavailable", "用量保护暂不可读"),
    ("cost-client-free-only", "应用仅允许免费模型"),
    ("cost-unconfirmed-free", "免费价格尚未确认"),
    ("cost-intent-required", "费用范围尚未确认"),
    ("cost-subscription-not-authorized", "订阅通道尚未授权"),
    ("cost-policy-invalid", "费用配置不可用"),
    ("rate-limited", "上游限流"),
    ("gateway-busy", "本机网关繁忙"),
    ("no-candidate", "没有可用来源"),
    ("missing-credential", "来源缺少凭据"),
    ("credential-rejected", "来源凭据被拒绝"),
    ("provider-paused", "来源已暂停"),
    ("access-denied", "上游拒绝访问"),
    ("model_not_found", "找不到请求模型"),
    ("model_not_listed", "来源未列出请求模型"),
    ("output_limit_exceeded", "请求输出超过模型上限"),
    ("reasoning_unsupported", "模型不支持请求的推理能力"),
    ("context_length_exceeded", "请求超出模型上下文"),
    ("free-route-restricted", "请求超出免费来源的范围"),
    ("native-protocol-required", "没有符合客户端协议的来源"),
    ("invalid_request", "请求参数无效"),
    ("request-rejected", "网关拒绝了请求"),
    ("paused", "本机网关已暂停"),
    ("unauthorized", "请求身份验证失败"),
    ("guard", "重复工具调用已被阻止"),
    ("checkpoint-rejected", "无法使用该会话的检查点"),
    ("checkpoint-owner-unavailable", "原会话的来源不可用"),
    ("checkpoint-store-error", "会话检查点保存失败"),
    ("compaction-backoff", "上下文压缩正在等待重试"),
    ("claude-continuation-invalid", "无法继续该 Claude 会话"),
    ("request-too-large", "请求体超限"),
    ("invalid-body", "请求体不可读取"),
    ("invalid-encoding", "请求编码无效"),
    ("unsupported-encoding", "请求编码不受支持"),
    ("body-timeout", "读取请求超时"),
    ("response-timeout", "等待回复超时"),
    ("upstream-error", "上游返回错误"),
    ("network-error", "连接失败"),
    ("stream-error", "流式回复出错"),
    ("incomplete", "回复未完成"),
    ("failed", "调用失败，未记明原因"),
];

const ALIASES: &[(&str, &str)] = &[
    ("request_too_large", "request-too-large"),
    ("rate_limit_exceeded", "rate-limited"),
    ("response_timeout", "response-timeout"),
];

pub(crate) static REASON_SQL: LazyLock<String> = LazyLock::new(|| {
    let codes = KNOWN
        .iter()
        .map(|(code, _)| format!("'{code}'"))
        .collect::<Vec<_>>()
        .join(",");
    let aliases = ALIASES
        .iter()
        .map(|(raw, code)| format!("WHEN outcome='{raw}' THEN '{code}'"))
        .collect::<Vec<_>>()
        .join(" ");
    format!("CASE WHEN outcome IN ({codes}) THEN outcome {aliases} ELSE 'unrecognized' END")
});

pub fn valid_failure_reason(reason: &str) -> bool {
    reason == "unrecognized" || KNOWN.iter().any(|(code, _)| *code == reason)
}

pub(crate) fn result_label(outcome: &str) -> &'static str {
    let outcome = ALIASES
        .iter()
        .find(|(raw, _)| *raw == outcome)
        .map_or(outcome, |(_, code)| *code);
    match outcome {
        "ok" => "成功",
        "cancelled" => "已取消",
        other => KNOWN
            .iter()
            .find(|(code, _)| *code == other)
            .map_or("其他或未识别结果", |(_, label)| *label),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sql_groups_and_export_labels_agree_for_aliases_and_unknowns() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        let sql = format!("SELECT {} FROM (SELECT ?1 AS outcome)", *REASON_SQL);
        let group = |code: Option<&str>| -> String {
            db.query_row(&sql, [code], |row| row.get(0)).unwrap()
        };
        for (raw, expected) in ALIASES {
            assert_eq!(group(Some(raw)), *expected);
            assert!(valid_failure_reason(expected));
            assert_eq!(result_label(raw), result_label(expected));
        }
        for raw in [None, Some(""), Some("future-outcome")] {
            assert_eq!(group(raw), "unrecognized");
            assert_eq!(
                result_label(raw.unwrap_or_default()),
                result_label("unrecognized")
            );
        }
    }
}
