import { useEffect, useState } from "react";
import type { AnalyticsReport } from "./analytics-types";
import { applicationCsv, reportedTokens, saveReportCsv } from "./report-csv";
import { ClientReceipts, readHistory, ReceiptDetail } from "./ClientReceipts";
import { fmtTime, fmtRouteReason } from "./format";
import {ReceiptCsvExport} from "./ReceiptCsvExport";

export function AppReceiptAnalytics({ report, rangePending }: { report: AnalyticsReport; rangePending: boolean }) {
  const [app,setApp]=useState(""), [cursor,setCursor]=useState<string[]>([""]), [detail,setDetail]=useState("");
  const [livePlan,setLivePlan]=useState<{observe:boolean}|null>(null);
  const [sort, setSort] = useState<"requests" | "tokens">("requests");
  const [outcome, setOutcome] = useState("");
  const [reason, setReason] = useState("");
  const [search, setSearch] = useState("");
  const [showIds, setShowIds] = useState(false), [saving, setSaving] = useState(false), [saveNote, setSaveNote] = useState("");
  const [page,setPage]=useState<Awaited<ReturnType<typeof readHistory>> | null>(null), [failed,setFailed]=useState(false), [retry,setRetry]=useState(0);
  const {start,end}=report.window, before=cursor[cursor.length-1];
  useEffect(()=>{const c=new AbortController();setPage(null);setFailed(false);
    if(app)readHistory(app,c.signal,{start,end,...(outcome?{outcome}:{}),...(reason?{failure_reason:reason}:{}),...(before?{before}:{})}).then(v=>{if(!c.signal.aborted)setPage(v)}).catch(()=>{if(!c.signal.aborted)setFailed(true)});
    return ()=>c.abort();},[app,before,start,end,retry,outcome,reason]);
  const rows=report.applications;
  if(!Array.isArray(rows))return <p role="status">当前版本未返回按应用统计。</p>;
  const selected=rows.find(x=>x.id===app);
  const openApp=(id:string)=>{setPage(null);setDetail("");setCursor([""]);setOutcome("");setReason("");setApp(id);};
  const filterResults = (nextOutcome:string, nextReason = "") => {
    if (outcome === nextOutcome && reason === nextReason) return;
    setPage(null); setCursor([""]); setOutcome(nextOutcome); setReason(nextReason);
  };
  // The ledger already orders by receipt count and connection ID. Retain that order for ties.
  const needle = search.trim().replace(/^对账编号[\s：:]*/u,"").toLowerCase();
  const matching = needle ? rows.filter(row => [row.name, row.id, row.report_id].some(value => value?.toLowerCase().includes(needle))) : rows;
  const ordered = sort === "requests" ? matching : [...matching].sort((a,b)=>(reportedTokens(b) ?? -1) - (reportedTokens(a) ?? -1));
  async function exportApps() {
    setSaving(true); setSaveNote("");
    try {
      const csv = applicationCsv(report.window, ordered);
      const result = await saveReportCsv(`aubridge-apps-${start}_${end}.csv`, csv);
      if (result === "cancelled") { setSaveNote("已取消保存。"); return; }
      setShowIds(true);
      setSaveNote(result === "saved" ? "已保存应用用量 CSV。" : "已请求下载应用用量 CSV，请在下载位置核对。");
    } catch (error) {
      setSaveNote(typeof error === "string" ? error : error instanceof Error ? error.message : "应用用量导出未完成，请重试。");
    } finally { setSaving(false); }
  }
  return <div><p>回执包含成功和被拒的请求。客户端验证模型或生成标题时也可能发出请求。同名应用按连接编号区分。</p>
    {!selected && rows.length > 0 && <div>
      <label>查找应用用量 <input type="search" placeholder="应用名称、连接号或对账编号" value={search} onChange={e=>{setSearch(e.target.value);setSaveNote("");}}/></label>
      {search && <><button className="ghost" onClick={()=>{setSearch("");setSaveNote("");}}>清除查找</button><small role="status">找到 {matching.length} / {rows.length} 个应用</small></>}
    </div>}
    {!selected ? ordered.length ? <table><thead><tr><th>应用与编号</th>
      <th aria-sort={sort==="requests"?"descending":"none"}><button className="ghost" aria-pressed={sort==="requests"} onClick={()=>setSort("requests")}>回执最多</button></th>
      <th aria-sort={sort==="tokens"?"descending":"none"}><button className="ghost" aria-pressed={sort==="tokens"} onClick={()=>setSort("tokens")}>已报告 token 最多</button></th><th>明细</th></tr></thead>
      <tbody>{ordered.map(x=><tr key={x.id} className="app-usage-row" onClick={()=>{if(!window.getSelection()?.toString())openApp(x.id);}}><th>{x.name ?? "未命名应用"} <small><code>{x.id}</code></small>{showIds && <small>对账编号 {x.report_id ?? "不可用"}</small>}</th><td>{x.requests} 次 · {x.ok} 次成功</td>
        <td>{reportedTokens(x) ?? "未知"}<small>输入 {x.input ?? "未知"} / 输出 {x.output ?? "未知"}</small>{x.missing_tokens>0 && <small>{x.missing_tokens} 条缺少完整用量</small>}</td>
        <td><button className="ghost" onClick={event=>{event.stopPropagation();openApp(x.id);}}>查看应用请求</button></td></tr>)}</tbody></table> : <p>{needle && rows.length ? "当前日期范围未找到匹配应用，可清除查找或更换日期。" : report.pending_settlement ? "请等待回执保存后核对应用用量。" : "所选时间内暂无已登记应用的回执。未登记的流量仍可按工具或来源查看。"}</p> :
      <section aria-label="此应用的范围回执"><h4>{selected.name} · <code>{selected.id}</code></h4>
        <button className="ghost" onClick={()=>{setApp("");setDetail("");setLivePlan(null)}}>返回应用用量</button>
        {detail ? <><button className="ghost" onClick={()=>{setDetail("");setLivePlan(null)}}>返回本应用请求</button>
          {livePlan ? <><h4>实时回执</h4><ClientReceipts client={app} name={selected.name ?? "原应用"} disabled={false} readPlan={livePlan} setReadPlan={setLivePlan}/></> :
            <ReceiptDetail client={app} requestId={detail} onObserve={()=>setLivePlan({observe:true})}/>}</> :
          <><label>请求结果 <select value={outcome} onChange={event=>filterResults(event.target.value)}>
            <option value="">全部结果</option><option value="failed">失败或被拒</option><option value="ok">成功</option><option value="cancelled">已取消</option>
          </select></label>
          {(!outcome || outcome === "failed") && selected.failure_reasons && <section aria-label="失败与拒绝原因">
            {selected.failure_reasons.length ? <><h4>失败与拒绝原因</h4>
              <div className="actions">{selected.failure_reasons.map(item=><button className="ghost" key={item.reason}
                aria-pressed={reason===item.reason} onClick={()=>filterResults("failed",item.reason)}>{item.label}（{item.count} 条）</button>)}
              {reason && <button className="ghost" onClick={()=>filterResults("failed")}>查看全部失败结果</button>}</div></> :
              <p>所选日期内没有失败或被拒的回执。</p>}
          </section>}
          <ReceiptCsvExport key={app+":"+outcome+":"+reason+":"+rangePending} app={app} reportId={selected.report_id} start={start} end={end} outcome={outcome} reason={reason} disabled={rangePending || failed || !page}/>
          {failed ? <p role="alert">无法读取该应用的回执。<button onClick={()=>setRetry(v=>v+1)}>重试</button></p> : !page ? <p role="status">正在读取应用回执…</p> :
          <><ul>{page.requests.map(r=><li key={r.request_id}><button className="ghost" onClick={()=>setDetail(r.request_id!)}>{fmtTime(r.ts)} · {fmtRouteReason(r.outcome) || "结果未记录"} · {r.request_id}</button><span> · 用途 {r.purpose ?? "未知"}</span></li>)}</ul>
          {!page.requests.length && <p>{outcome ? "该应用在所选日期内没有符合此结果的回执。" : "没有保留在该范围内的回执。"}</p>}
          {cursor.length>1 && <button onClick={()=>setCursor(x=>x.slice(0,-1))}>上一页请求</button>}
          {page.next && <button onClick={()=>setCursor(x=>[...x,page.next!])}>下一页请求</button>}</>}</>}
      </section>}
    {!selected && <div><button className="ghost" disabled={saving || rangePending} onClick={exportApps}>导出应用用量 CSV</button>
      {!!rows.length && <label><input type="checkbox" checked={showIds} onChange={e=>setShowIds(e.target.checked)}/> 显示对账编号</label>}
      <p className="muted">CSV 按当前日期、查找结果和排序导出。可粘贴 CSV 的对账编号查找本机应用。文件省略应用名称和原连接编号，未知用量留空，已报告的零保留为 0。</p>
      {rangePending && <p role="status">日期已修改，请先点「查看这个范围」再导出。</p>}
      {saveNote && <p role="status">{saveNote}</p>}</div>}
    <p className="muted">输入和输出分别累计有报告的数值。未报告的用途、用量和价格均保留未知。实际计费以厂商记录为准。</p>
  </div>;
}
