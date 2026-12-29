import { rankModels } from "./modelIdentity";
import { CopyBtn } from "./CopyButton";
import { useEffect, useRef, useState, type FormEvent } from "react";
import "./ClientConnectionCheck.css";

type Result = { area?: string; address: string; key: string; model?: string; candidates?: string[]; matched?: boolean };
type Protocol = "openai" | "anthropic" | "gemini";

export function ConnectionCheckForm({ endpoint, clientId }: { endpoint: string; clientId: string }) {
  const keyInput = useRef<HTMLInputElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const modelInput = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [protocol,setProtocol] = useState<Protocol>("openai");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);

  async function check(event: FormEvent) {
    event.preventDefault();
    if (pending.current || !keyInput.current || !addressInput.current || !modelInput.current) return;
    const key = keyInput.current.value;
    keyInput.current.value = "";
    const enteredAddress = addressInput.current.value.trim().replace(/\/$/, "");
    const model = modelInput.current.value;
    let base: URL;
    try {
      base = new URL(endpoint);
      if (base.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname) ||
        base.username || base.password || base.href !== base.origin + "/") throw new Error();
    } catch {
      setResult({ area: "本机网关", address: "暂时无法读取本机网关地址。", key: "请确认 Aubridge 正在运行，重新打开连接详情再试。" });
      return;
    }
    const expected = base.origin + (protocol === "anthropic" ? "" : protocol === "gemini" ? "/v1beta" : "/v1");
    const address = enteredAddress === expected ? "地址一致。" : `地址与本机不同。请使用 ${expected}。`;
    if (!/^abk1_[a-fA-F0-9]{64}$/.test(key)) {
      setResult({ area: "客户端设置", address, key: "格式与应用 Key 不符。请从原应用复制完整的 Aubridge 应用 Key，检查前后空格。" });
      return;
    }
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setResult(null);
    const timer = window.setTimeout(() => request.abort(), 5000);
    try {
      // Only the desktop-provided loopback origin receives the credential. Never fetch the pasted address.
      const response = await fetch(new URL("/v1/aubridge/connection", base), {
        headers: { Authorization: "Bearer " + key }, credentials: "omit", cache: "no-store",
        redirect: "error", signal: request.signal,
      });
      let checked: Result;
      if (response.status === 401) {
        checked = { area: "本机授权", address, key: "本机未接受这份应用 Key。请核对连接是否已暂停、到期、换发、停用，或 Key 来自另一台电脑。" };
      } else {
        if (!response.ok) throw new Error();
        const info = await response.json();
        if (typeof info?.client_id !== "string" || !Array.isArray(info.models) || !info.models.every((id: unknown) => typeof id === "string")) throw new Error();
        checked = info.client_id === clientId
          ? { area: enteredAddress !== expected || !info.models.includes(model) ? "客户端设置" : "地址、Key 和模型 ID 已匹配", address, key: "属于这个连接。", model: info.models.includes(model)
            ? "模型 ID 已列在此连接的授权目录中，尚未验证是否可调用。"
            : "此连接没有列出该模型。请核对模型 ID 或修改模型范围。",
            matched: enteredAddress === expected && info.models.includes(model),
            candidates: !model.trim() || info.models.includes(model) ? [] :
              rankModels(info.models, model).slice(0, 3).map(hit => hit.id) }
          : { area: "客户端设置", address, key: "属于本机的另一个连接。请确认原应用选中的服务商和所用 Key。" };
      }
      if (pending.current === request) setResult(checked);
    } catch {
      if (pending.current === request) setResult({ area: "本机网关待核实", address, key: "未能读取本机网关。请检查 Aubridge 是否正在运行，再试一次。" });
    } finally {
      window.clearTimeout(timer);
      if (pending.current === request) { pending.current = null; setBusy(false); }
    }
  }

  return <form className="client-preview client-connection-check" autoComplete="off" onSubmit={event => void check(event)}
    onChange={() => setResult(null)}>
    <p>从原应用的服务商设置复制三项。Aubridge 只在本机核对地址、Key 归属与模型目录，不发送消息。核对后自动清空 Key。</p>
    <fieldset disabled={busy}>
      <legend>原应用当前使用的配置</legend>
      <label>原应用的接口<select value={protocol} onChange={e=>setProtocol(e.target.value as Protocol)}>
        <option value="openai">OpenAI Chat / Responses</option><option value="anthropic">Anthropic Messages</option>
        <option value="gemini">Gemini generateContent</option></select></label>
      <label>原应用的 API 地址<input ref={addressInput} required autoCapitalize="none" spellCheck={false} /></label>
      <label>原应用的模型 ID<input ref={modelInput} required autoCapitalize="none" spellCheck={false} /></label>
      <label>原应用的 API Key<input ref={keyInput} type="password" required autoComplete="off" autoCapitalize="none" spellCheck={false} /></label>
      <button type="submit" className="ghost">{busy ? "正在核对…" : "开始核对"}</button>
    </fieldset>
    {result && <section aria-label="设置核对结果" aria-live="polite">
      <strong>{result.area}</strong>
      <p><strong>API 地址</strong>　{result.address}</p>
      <p><strong>应用 Key</strong>　{result.key}</p>
      <p><strong>模型 ID</strong>　{result.model ?? "待确认此连接的应用 Key 后核对。"}</p>
      {result.matched && <p>需要确认能否调用时，请在此连接的「连接与 Key」中，通过「为此应用推荐」预览并确认验证。原应用是否接通，以实际回复和调用回执为准。</p>}
      {!!result.candidates?.length && <div className="model-suggestions">
        <strong>{result.candidates.length > 1 ? "此连接有多个相近结果，请核对后选择" : "请核对此连接中的相近 ID"}</strong>
        {result.candidates.map(id => <p key={id}><bdi>{id}</bdi> <CopyBtn text={id} label="复制 ID" id={"复制候选 " + id}/></p>)}
      </div>}
    </section>}
  </form>;
}

export function ClientConnectionCheck({ endpoint, clientId }: { endpoint: string; clientId: string }) {
  const [open, setOpen] = useState(false);
  return <div>
    <button type="button" className="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? "收起设置核对" : "核对原应用设置"}
    </button>
    {open && <ConnectionCheckForm key={endpoint + clientId} endpoint={endpoint} clientId={clientId} />}
  </div>;
}
