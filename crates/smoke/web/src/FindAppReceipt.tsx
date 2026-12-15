import { useEffect, useRef, useState, type FormEvent } from "react";
import { fetchJson, type DecisionRow } from "./api";
import { fmtRouteReason, fmtTime } from "./format";
import { ConnectionCheckForm } from "./ClientConnectionCheck";
import { clientStatus, type ClientAccess } from "./client-access";

type Match = DecisionRow & { client_id?: string | null };
type Connection = ClientAccess & { id: string; name: string; kind: string };

export function FindAppReceipt({ connections, endpoint, onOpen }: {
  connections: Connection[]; endpoint: string; onOpen: (connection: Connection, requestId: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const current = useRef<AbortController | null>(null);
  const [message, setMessage] = useState("");
  const [match, setMatch] = useState<Match | null>(null);
  const [ids, setIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [withoutReceipt, setWithoutReceipt] = useState(false);
  const [chosenId, setChosenId] = useState("");
  useEffect(() => () => { current.current?.abort(); current.current = null; }, []);

  function clear() {
    current.current?.abort(); current.current = null;
    setLoading(false); setMessage(""); setMatch(null); setIds([]);
    setWithoutReceipt(false); setChosenId("");
    if (input.current) input.current.value = "";
  }
  async function find(id: string) {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 8000);
    setLoading(true); setMessage(""); setMatch(null); setWithoutReceipt(false); setChosenId("");
    try {
      // Only a locally generated request identifier is included in the query.
      const result = await fetchJson<{ history_status: string; requests: Match[] | null }>(
        "/admin/gateway?request_id=" + encodeURIComponent(id), {signal: controller.signal, cache: "no-store"});
      if (current.current !== controller) return;
      if (result.history_status !== "available" || !Array.isArray(result.requests) ||
          result.requests.some(row => row.request_id !== id) || result.requests.length > 1) throw new Error();
      if (result.requests.length) setMatch(result.requests[0]);
      else {
        setMessage("本机没有找到这条回执。请核对编号和设备，刚发出的请求可等回复结束后再查。");
        setWithoutReceipt(true);
      }
    } catch {
      if (current.current === controller) setMessage("暂时无法读取本机回执，请稍后重新查找。");
    } finally {
      window.clearTimeout(timer);
      if (current.current === controller) { current.current = null; setLoading(false); }
    }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    const text = input.current?.value || "";
    const found = Array.from(new Set(text.match(/\breq_[a-f\d]{1,32}_[a-f\d]{1,8}_[a-f\d]{1,16}\b/gi)?.map(id => id.toLowerCase())));
    clear();
    if (found.length === 1) void find(found[0]);
    else if (!found.length) {
      setWithoutReceipt(true);
      const hint = /\b429\b|too many requests|限流|限额/i.test(text) ? "请先查看出错应用的最近回执，以确定是本机限额还是来源限流。" :
        /econnrefused|timed?\s*out|failed to fetch|连接被拒绝|连接超时/i.test(text) ? "请确认 Aubridge 正在运行，再核对聊天软件中的本机 API 地址。" :
        "请选出错的聊天软件，核对它实际填写的地址、Key 和模型。";
      setMessage("没有识别到以 req_ 开头的 Aubridge 请求编号。" + hint);
    }
    else { setIds(found); setMessage("错误信息包含多个请求编号，请选择要查的一条。"); }
  }
  const connection = match && connections.find(row => row.id === match.client_id);
  const chosen = connections.find(row => row.id === chosenId);
  return <details onToggle={event => { if (!event.currentTarget.open) clear(); }}>
    <summary>按错误信息找回执</summary>
    <form className="client-lookup" onSubmit={submit}>
      <label>错误信息或请求编号<input type="password" ref={input} maxLength={32768} autoComplete="off" spellCheck={false} required
        placeholder="粘贴聊天软件的错误，或 req_ 开头的编号" /></label>
      <button type="submit" className="ghost">查找对应回执</button>
    </form>
    <p className="muted">只用请求编号查询本机记录，查找后清空输入。</p>
    {ids.length > 0 && <div className="actions">{ids.map(id => <button className="ghost" key={id} onClick={() => void find(id)}>{id}</button>)}</div>}
    {loading && <p role="status">正在查找回执…</p>}
    {message && <p role="status">{message}</p>}
    {withoutReceipt && connections.length > 0 && <div>
      <label className="field">出错的应用连接<select value={chosen?.id ?? ""} onChange={event => setChosenId(event.target.value)}>
        <option value="">选择应用</option>
        {connections.map(row => <option key={row.id} value={row.id}>{row.name} · {clientStatus(row)} · {row.id}</option>)}
      </select></label>
      {chosen && <>
        {clientStatus(chosen) === "已暂停" && <p>这个连接已暂停。要再次使用原 Key，请打开连接详情并选择继续使用。</p>}
        {chosen.kind === "generic" && clientStatus(chosen) === "已授权" &&
          <ConnectionCheckForm key={endpoint + chosen.id} endpoint={endpoint} clientId={chosen.id} />}
        <button className="ghost" onClick={() => onOpen(chosen, "")}>查看此连接与最近回执</button>
      </>}
    </div>}
    {match && <div aria-live="polite"><p>{connection?.name ?? "未关联到已登记应用"} · {fmtTime(match.ts)} · {fmtRouteReason(match.outcome)} · <code>{match.request_id}</code></p>
      {connection && <button className="ghost" onClick={() => onOpen(connection, match.request_id!)}>打开这条应用回执</button>}</div>}
  </details>;
}
