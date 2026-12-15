import { validDate, type AnalyticsRange, type ApplicationReceipts } from "./analytics-types";

export function reportedTokens(row: ApplicationReceipts) {
  if (row.input == null && row.output == null) return null;
  return (row.input ?? 0) + (row.output ?? 0);
}

export function applicationCsv(range: AnalyticsRange, rows: ApplicationReceipts[]) {
  if (!validDate(range.start) || !validDate(range.end) || range.start >= range.end) throw Error("无效的统计日期范围");
  const seen = new Set<string>();
  const lines = ["开始日期（含）,结束日期（不含）,对账编号,回执数,成功回执数,已报告输入 token,已报告输出 token,已报告 token 合计,用量不完整回执数"];
  for (const row of rows) {
    // Only fixed-form dates, pseudonyms and counts can reach a spreadsheet cell.
    const id = row.report_id;
    if (!id || !/^app-[a-f0-9]{20}$/.test(id) || seen.has(id)) throw Error("应用对账编号不可用，请重新读取统计。");
    seen.add(id);
    const counts = [row.requests, row.ok, row.input, row.output, reportedTokens(row), row.missing_tokens];
    if (!counts.every(n => n === null || (Number.isSafeInteger(n) && n >= 0))) throw Error("用量数据无效，请重新读取统计。");
    lines.push([range.start, range.end, id, ...counts].join(","));
  }
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

export async function saveReportCsv(fileName: string, contents: string): Promise<"saved" | "cancelled" | "download"> {
  const desktop = window as Window & {
    __TAURI_INTERNALS__?: unknown;
    __TAURI__?: { core: { invoke: (command: string, args: Record<string, string>) => Promise<boolean> } };
  };
  if (desktop.__TAURI_INTERNALS__) {
    if (!desktop.__TAURI__?.core) throw Error("无法打开保存窗口，请重试。");
    return await desktop.__TAURI__.core.invoke("save_report_csv", { fileName, contents }) ? "saved" : "cancelled";
  }
  const link = document.createElement("a");
  const url = URL.createObjectURL(new Blob([contents], { type: "text/csv;charset=utf-8" }));
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "download";
}
