import { useEffect, useState } from "react";
import type { AnalyticsReport } from "./analytics-types";
import { ClientReceipts, readHistory, ReceiptDetail } from "./ClientReceipts";
import { fmtTime, fmtRouteReason } from "./format";

export function AppReceiptAnalytics({ report }: { report: AnalyticsReport }) {
  const [app,setApp]=useState(""), [cursor,setCursor]=useState<string[]>([""]), [detail,setDetail]=useState("");
  const [livePlan,setLivePlan]=useState<{observe:boolean}|null>(null);
  const [page,setPage]=useState<Awaited<ReturnType<typeof readHistory>> | null>(null), [failed,setFailed]=useState(false), [retry,setRetry]=useState(0);
  const {start,end}=report.window, before=cursor[cursor.length-1];
  useEffect(()=>{const c=new AbortController();setPage(null);setFailed(false);
    if(app)readHistory(app,c.signal,{start,end,...(before?{before}:{})}).then(v=>{if(!c.signal.aborted)setPage(v)}).catch(()=>{if(!c.signal.aborted)setFailed(true)});
    return ()=>c.abort();},[app,before,start,end,retry]);
  const rows=report.applications;
  if(!Array.isArray(rows))return <p role="status">当前版本未返回按应用统计。</p>;
  const selected=rows.find(x=>x.id===app);
  const openApp=(id:string)=>{setPage(null);setDetail("");setCursor([""]);setApp(id);};
  return <div><p>一次聊天可能包含模型检查、回复或客户端的后台请求。这里按已保存的网关回执计数，包含拒绝的请求。每个应用按连接编号分别统计。</p>
    {!selected ? rows.length ? <table><thead><tr><th>应用与编号</th><th>网关回执</th><th>已报告输入 / 输出 token</th><th>明细</th></tr></thead>
      <tbody>{rows.map(x=><tr key={x.id} className="app-usage-row" onClick={()=>{if(!window.getSelection()?.toString())openApp(x.id);}}><th>{x.name ?? "未命名应用"} <small><code>{x.id}</code></small></th><td>{x.requests} 次 · {x.ok} 次成功</td>
        <td>{x.input ?? "未知"} / {x.output ?? "未知"}{x.missing_tokens>0 && <small> · {x.missing_tokens} 条缺少用量</small>}</td>
        <td><button className="ghost" onClick={event=>{event.stopPropagation();openApp(x.id);}}>查看应用请求</button></td></tr>)}</tbody></table> : <p>所选时间内暂无已登记应用的回执。未登记的流量仍可按工具或来源查看。</p> :
      <section aria-label="此应用的范围回执"><h4>{selected.name} · <code>{selected.id}</code></h4>
        <button className="ghost" onClick={()=>{setApp("");setDetail("");setLivePlan(null)}}>返回应用用量</button>
        {detail ? <><button className="ghost" onClick={()=>{setDetail("");setLivePlan(null)}}>返回本应用请求</button>
          {livePlan ? <><h4>实时回执</h4><ClientReceipts client={app} name={selected.name ?? "原应用"} disabled={false} readPlan={livePlan} setReadPlan={setLivePlan}/></> :
            <ReceiptDetail client={app} requestId={detail} onObserve={()=>setLivePlan({observe:true})}/>}</> :
          failed ? <p role="alert">无法读取该应用的回执。<button onClick={()=>setRetry(v=>v+1)}>重试</button></p> : !page ? <p role="status">正在读取应用回执…</p> :
          <><ul>{page.requests.map(r=><li key={r.request_id}><button className="ghost" onClick={()=>setDetail(r.request_id!)}>{fmtTime(r.ts)} · {fmtRouteReason(r.outcome)} · {r.request_id}</button><span> · 用途 {r.purpose ?? "未知"}</span></li>)}</ul>
          {!page.requests.length && <p>没有保留在该范围内的回执。</p>}
          {cursor.length>1 && <button onClick={()=>setCursor(x=>x.slice(0,-1))}>上一页请求</button>}
          {page.next && <button onClick={()=>setCursor(x=>[...x,page.next!])}>下一页请求</button>}</>}
      </section>}
    <p className="muted">输入和输出分别累计有报告的数值。未报告的用途、用量和价格均保留未知。实际计费以厂商记录为准。</p>
  </div>;
}
