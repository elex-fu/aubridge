import type { DecisionRow } from "./api";
import { CopyBtn } from "./CopyButton";
import { isKnownRouteReason } from "./format";

// Diagnostic::new formats a nanosecond timestamp, process ID and counter as lowercase hex.
const gatewayRequestId = /^req_[a-f0-9]{1,32}_[a-f0-9]{1,8}_[a-f0-9]{1,16}$/;

export function supportDiagnostic(decision: DecisionRow) {
  const id = decision.request_id;
  // A support report is independently projected. Details shown locally may contain custom
  // source names, model IDs, legacy text or provider-supplied errors.
  return {
    version: 1,
    request_id: typeof id === "string" && id.trim() === id && gatewayRequestId.test(id) ? id : null,
    outcome: decision.outcome === "failed" || isKnownRouteReason(decision.outcome) ? decision.outcome : "unknown",
    attempts: Array.isArray(decision.attempts) ? decision.attempts.map((attempt, index) => ({
      order: index + 1,
      http_status: Number.isInteger(attempt?.status) && attempt.status >= 100 && attempt.status <= 599
        ? attempt.status : null,
      chosen: typeof attempt?.chosen === "boolean" ? attempt.chosen : null,
      reason: isKnownRouteReason(attempt?.reason) ? attempt.reason : "unknown",
      ...(isKnownRouteReason(attempt?.stream_limit_reason) && {stream_limit_reason:attempt.stream_limit_reason}),
    })) : null,
    skipped: Array.isArray(decision.skipped) ? decision.skipped.map(entry => ({
      reason: isKnownRouteReason(entry?.reason) ? entry.reason : "unknown",
    })) : null,
  };
}

export function ReceiptSupportDiagnostic({ decision }: { decision: DecisionRow }) {
  return <div className="actions">
    <CopyBtn label="复制脱敏诊断" text={JSON.stringify(supportDiagnostic(decision), null, 2)} />
    <small className="muted">可粘贴给支持人员，包含网关请求编号、结果和尝试状态。</small>
  </div>;
}
