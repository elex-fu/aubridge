import {useEffect, useRef, useState} from "react";
import {fetchJson} from "./api";
import {saveReportCsv} from "./report-csv";

export function ReceiptCsvExport({app, reportId, start, end, outcome, reason, disabled}: {
  app:string; reportId?:string; start:string; end:string; outcome:string; reason:string; disabled:boolean;
}) {
  const request = useRef<AbortController | null>(null);
  const [busy,setBusy] = useState(false);
  const [note,setNote] = useState("");
  useEffect(() => () => request.current?.abort(), []);
  async function save() {
    if (!reportId || busy || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true); setNote("");
    try {
      const query = new URLSearchParams({client_id:app,start,end});
      if (outcome) query.set("outcome",outcome);
      if (reason) query.set("failure_reason",reason);
      const data = await fetchJson<{report_id:string;count:number;csv:string}>(`/admin/analytics/app-receipts?${query}`,{signal:controller.signal,cache:"no-store"});
      controller.signal.throwIfAborted();
      if (!/^app-[a-f0-9]{20}$/.test(reportId) || data.report_id !== reportId || !Number.isSafeInteger(data.count)
        || data.count < 0 || typeof data.csv !== "string") throw Error("无法核对导出的回执。");
      const result = await saveReportCsv(`aubridge-receipts-${reportId}-${start}_${end}-${reason || outcome || "all"}.csv`, data.csv);
      if (!controller.signal.aborted) setNote(result === "cancelled" ? "已取消保存。" :
        (result === "saved" ? "已保存" : "已请求下载") + ` ${data.count} 条匹配回执。`);
    } catch {
      if (!controller.signal.aborted) setNote("回执未能导出，请重新读取或缩短日期范围后重试。");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <div>
    <button className="ghost" onClick={save} disabled={busy || disabled || !reportId}>{busy ? "正在准备回执…" : "导出匹配回执 CSV"}</button>
    <small>包含此应用在所选日期、结果和原因下的所有页。仅导出对账编号、时间、结果和已报告用量。</small>
    {note && <p role="status">{note}</p>}
  </div>;
}
