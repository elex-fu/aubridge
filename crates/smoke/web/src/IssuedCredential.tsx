import { useEffect, useRef, useState } from "react";
import { CopyBtn } from "./CopyButton";
import { Dialog } from "./Dialog";

export function ClientSetupHelp({model}: {model: string}) {
  return <details><summary>Cherry Studio 和 Magpie 的填写位置</summary>
    <p><strong>Cherry Studio 2.2</strong> 在首次设置或模型服务页点「添加服务商」，选择 OpenAI 兼容接口，填写本应用的 API Key 和完整地址。保存后勾选 <code>{model}</code>，添加并启用。首次设置时将它选为默认助手模型，再进入聊天。</p>
    <p><strong>Magpie</strong> 在「供应商」添加自定义 OpenAI 兼容源，填入这三项，保存后选用该来源的 <code>{model}</code>。</p>
    <p>其他 OpenAI 兼容客户端也使用相同三项。模型验证和自动生成标题可能各产生额外请求。</p>
  </details>;
}

export function IssuedCredentialDialog({ name, secret, endpoint, model = "aubridge", notice, onComplete, onClose }: {
  name: string; secret: string; endpoint: string; model?: string; notice?: string;
  onComplete: () => void; onClose: () => void;
}) {
  const [visible, setVisible] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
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
  const requestClose = () => { setVisible(false); setConfirmClose(true); };
  if (confirmClose) return <Dialog key="confirm" role="alertdialog" label="尚未确认填入应用" onClose={() => setConfirmClose(false)}>
    <div className="modal-header"><h2>尚未确认填入应用</h2></div>
    <div className="modal-body"><p>现在关闭将结束本次 Key 显示。下次需要重新复制时，须换发凭据。</p></div>
    <div className="modal-actions"><button className="button-primary" onClick={() => setConfirmClose(false)}>返回继续填写</button>
      <button onClick={onClose}>结束显示并关闭</button></div>
  </Dialog>;
  return <Dialog key="issued" className="modal-wide" label={`填写 ${name} 的连接信息`} onClose={requestClose}>
    <div className="modal-header"><h2>填写 {name} 的连接信息</h2></div>
    <div className="modal-body">
    <p>在应用的 OpenAI 兼容服务中填入这三项。Key 仅在本次签发时可复制。</p>
    {notice && <p className="alert">{notice}</p>}
    <div className="client-field"><span>API 地址（Base URL）</span><code>{endpoint}/v1</code><CopyBtn text={endpoint + "/v1"} label="复制地址" /></div>
    <div className="client-field"><span>应用访问凭据（API Key）</span>
      <code>{visible ? secret : "••••••••"}</code>
      <button className="ghost" aria-pressed={visible} onClick={() => setVisible(!visible)}>{visible ? "隐藏凭据" : "显示凭据"}</button>
      <CopyBtn text={secret} label="复制访问凭据" />
    </div>
    <div className="client-field"><span>模型 ID</span><code>{model}</code><CopyBtn text={model} label="复制模型" /></div>
    <ClientSetupHelp model={model}/>
    <button className="ghost" disabled={busy} onClick={() => void check()}>{busy ? "检查中…" : "检查本机凭据"}</button>
    <p className="muted">凭据检查仅读取本机模型列表。</p>
    {message && <p role="status">{message}</p>}
    </div>
    <div className="modal-actions"><button onClick={requestClose}>关闭</button>
      <button className="button-primary" onClick={onComplete}>我已填入应用</button></div>
  </Dialog>;
}
