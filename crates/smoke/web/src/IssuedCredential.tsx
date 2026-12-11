import { useEffect, useRef, useState } from "react";
import { CopyBtn } from "./CopyButton";

export function IssuedCredential({ secret, endpoint, onForget, model="aubridge" }: { model?: string; secret: string; endpoint: string; onForget: () => void }) {
  const [visible, setVisible] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);
  const check = async () => {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request; setBusy(true); setMessage("");
    const timer = window.setTimeout(() => request.abort(), 5000);
    try {
      const url = new URL("/v1/models", endpoint);
      if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error();
      // Verify exactly what the user copies. The desktop's management token has different rights.
      const response = await fetch(url, { headers: { Authorization: "Bearer " + secret },
        credentials: "omit", cache: "no-store", redirect: "error", signal: request.signal });
      const models = response.ok ? await response.json() : null;
      if (pending.current !== request) return;
      setMessage(response.status === 401 || response.status === 403 ? "本机网关拒绝了这份凭据。请重新读取连接状态，核对是否已换发或停用。" :
        response.ok && Array.isArray(models?.data) && models.data.some((m: { id?: string } | null) => m?.id === model)
          ? `本机网关已接受这份凭据，并列出了 ${model} 模型。尚未验证外部应用配置或模型回复。` :
          `未能确认这份凭据可读取 ${model} 模型。请检查来源或此应用的模型范围后重试。`);
    } catch {
      if (pending.current === request) setMessage("未能读取本机模型列表。请检查网关是否运行，再重新检查。");
    } finally {
      window.clearTimeout(timer);
      if (pending.current === request) { pending.current = null; setBusy(false); }
    }
  };
  return <>
    <div className="client-field"><span>应用访问凭据（API Key）</span>
      <code>{visible ? secret : "••••••••"}</code>
      <button className="ghost" aria-pressed={visible} onClick={() => setVisible(!visible)}>{visible ? "隐藏凭据" : "显示凭据"}</button>
      <CopyBtn text={secret} label="复制访问凭据" />
    </div>
    <p>只在本次签发时可复制。请填入目标应用的 API Key 栏，保管好这份凭据。</p>
    <div className="actions"><button className="ghost" disabled={busy} onClick={() => void check()}>{busy ? "检查中…" : "检查本机凭据"}</button>
      <button className="ghost" onClick={onForget}>已保存，结束显示</button></div>
    <p className="muted">检查仅读取本机模型列表，不发送消息或消耗模型额度。</p>
    {message && <p role="status">{message}</p>}
  </>;
}
