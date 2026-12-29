import { AppModelAdvice } from "./AppModelAdvice";
import { MagpieSetup } from "./MagpieSetup";
import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { readHistory, ReceiptDetail, ClientReceipts } from "./ClientReceipts";
import { fmtRouteReason, fmtTime } from "./format";
import { CopyBtn } from "./CopyButton";
import { Dialog } from "./Dialog";
import { keyExpired, keyLifetime, useExpiryClock } from "./client-access";
import { isCherryStudioName, OpenCherryStudio } from "./OpenCherryStudio";
import { ConnectionExamples } from "./ConnectionExamples";
import type { ConnectionProtocol } from "./connection-example-code";

type SetupClient = "cherry" | "magpie" | "other" | "responses" | "anthropic" | "gemini";

export function clientTemplate(client: SetupClient | ConnectionProtocol, endpoint: string, model: string) {
  const anthropic = client === "anthropic";
  const gemini = client === "gemini";
  const protocol = anthropic ? "Anthropic Messages" : gemini ? "Gemini generateContent" : client === "responses" ? "OpenAI Responses" : "OpenAI Chat Completions";
  const base = anthropic ? endpoint : endpoint + (gemini ? "/v1beta" : "/v1");
  const url = base + (anthropic ? "/v1/messages" : gemini ? "/models/" + encodeURIComponent(model) + ":generateContent" : client === "responses" ? "/responses" : "/chat/completions");
  const auth = anthropic ? "x-api-key" : gemini ? "x-goog-api-key" : "Authorization: Bearer";
  const options = client === "responses" ? ['启用流式输出，并在每次请求中发送完整历史。', '{"stream":true,"store":false}'] : [];
  const text = [protocol, "Base URL: " + base, "Model: " + model, "POST " + url, "认证方式 " + auth + "（另填应用 Key）", ...options].join("\n");
  return {protocol,base,url,auth,text};
}

// A new connection ID has no prior receipts. Never use this shortcut for a rotation.
function useFirstMessage(id?: string) {
  const [attempt,retry] = useState(0);
  const [state,setState] = useState<{id?:string; message:string; request?:string; stopped?:boolean}>({message:""});
  useEffect(()=>{
    if (!id) return;
    const ac = new AbortController();
    const end = Date.now()+120_000;
    let timer: number | undefined;
    let lastRequest: string | undefined;
    const timeoutMessage = () => lastRequest ? "等候已结束，最近的消息尚未成功。修复后可重新等待。" : "两分钟内没有看到消息回执。可继续填写或重新等待。";
    const stop = (message:string) => setState({id,message,request:lastRequest,stopped:true});
    const watch = async () => {
      if (ac.signal.aborted) return;
      if (Date.now()>=end) return stop(timeoutMessage());
      try {
        const {requests} = await readHistory(id, AbortSignal.any([ac.signal,AbortSignal.timeout(end-Date.now())]));
        if (ac.signal.aborted) return;
        const row = requests.find(row=>row.request_path!=="/v1/aubridge/verify-model");
        if (row) {
          lastRequest = row.request_id!;
          setState({id,request:row.request_id!,message:row.outcome==="ok" ?
            `已收到成功回执 · ${fmtTime(row.ts)}。请核对原应用中的回复。` :
            `收到回执 · ${fmtRouteReason(row.outcome)}。仍在等待后续消息，修复后可继续核对。`});
          if (row.outcome==="ok") return;
        }
        if (Date.now()>=end) return stop(timeoutMessage());
        timer=window.setTimeout(watch,Math.min(2000,end-Date.now()));
      } catch {
        if (!ac.signal.aborted) stop(Date.now()>=end ? timeoutMessage() : "暂时无法读取这份连接的回执。");
      }
    };
    setState({id,message:"等待这份应用的消息回执。只读取本机记录，不会替你发消息。"});
    void watch();
    return ()=>{ac.abort();window.clearTimeout(timer);};
  },[id,attempt]);
  return {result:id && state.id===id ? state : undefined, restart:()=>retry(n=>n+1)};
}

function SetupDirections({client, model}: {client: SetupClient; model: string}) {
  if (client === "anthropic") return <p>选择 Anthropic Messages。基础地址不含 /v1，应用 Key 填在 x-api-key 字段。客户端会拼接 /v1/messages。</p>;
  if (client === "gemini") return <p>选择 Gemini generateContent。这里的基础地址包含 /v1beta，应用 Key 使用 x-goog-api-key 请求头。模型 ID 填 <code>{model}</code>，不要重复添加 models/ 或版本路径。</p>;
  if (client === "responses") return <p>选择 OpenAI Responses，打开流式输出（stream 为 true），关闭服务端存储（store 为 false）。客户端需要每次发送完整历史。</p>;
  if (client === "cherry") return <p><strong>Cherry Studio 2.2</strong> 在首次设置或模型服务页点「添加服务商」，选择 OpenAI 兼容接口，填入这里的地址和应用 Key。保存后勾选 <code>{model}</code>，添加并启用。首次设置时将它选为默认助手模型，再进入聊天。</p>;
  if (client === "magpie") return <p><strong>Magpie</strong> 在「供应商」点「添加供应商」，选择「自定义供应商」和 OpenAI 兼容接口，填入 API 地址、应用 Key 和模型 <code>{model}</code>，保存后选用该来源。</p>;
  return <p>在聊天软件的模型服务设置中添加 OpenAI 兼容服务，将上面三项分别填入 Base URL、API Key 和模型 ID，保存后选用 <code>{model}</code> 发一条消息。</p>;
}

export function ClientSetupHelp({model, endpoint, protocol, onProtocolChange}: {
  model: string; endpoint: string; protocol?: ConnectionProtocol; onProtocolChange?: (protocol: ConnectionProtocol) => void;
}) {
  const anthropic = clientTemplate("anthropic",endpoint,model);
  const responses = clientTemplate("responses",endpoint,model);
  return <><details><summary>Cherry Studio 和 Magpie 的填写位置</summary>
    <SetupDirections client="cherry" model={model}/>
    <SetupDirections client="magpie" model={model}/>
    <p>OpenAI Responses 使用同一个基础地址，只支持流式输出，每次须发送完整历史并关闭服务端存储。模型验证和自动生成标题可能各产生额外请求。</p>
    <p>Anthropic Messages 的基础地址是 <code>{anthropic.base}</code>，使用 x-api-key。</p>
    <CopyBtn text={responses.text} label="复制 Responses 说明（不含 Key）"/>
    <CopyBtn text={anthropic.text} label="复制 Anthropic 说明（不含 Key）"/>
  </details><ConnectionExamples endpoint={endpoint} model={model} protocol={protocol} onProtocolChange={onProtocolChange}/></>;
}

type IssuedCredentialProps = {
  name: string; secret: string; endpoint: string; model?: string; expiresAt?: number | null; notice?: string;
  initialProtocol?: "anthropic" | "responses" | "other" | "gemini"; newConnectionId?: string; connectionId?: string; onComplete: (request?: string) => void; onClose: () => void;
};

export function IssuedCredentialDialog(props: IssuedCredentialProps) {
  const { now } = useExpiryClock([props.expiresAt]);
  const [ended, setEnded] = useState(false);
  const expired = !props.secret || keyExpired(props.expiresAt, now);
  useEffect(() => { if (expired) setEnded(true); }, [expired]);
  if (expired || ended) return <Dialog label="应用 Key 已到期" onClose={props.onClose}>
    <div className="modal-header"><h2>应用 Key 已到期</h2></div>
    <div className="modal-body"><p>{props.name} 的这份 Key 已失效。{keyLifetime(props.expiresAt)}。</p>
      <p>如需继续使用，可前往「应用连接」领取新凭据。</p></div>
    <div className="modal-actions"><button onClick={props.onClose}>关闭</button></div>
  </Dialog>;
  // A user gesture can arrive before a suspended window runs its deadline timer.
  const guard = (event: SyntheticEvent) => {
    if (keyExpired(props.expiresAt)) {
      event.preventDefault();
      event.stopPropagation();
      setEnded(true);
    }
  };
  return <ActiveCredentialDialog {...props} guard={guard} />;
}

function ActiveCredentialDialog({ initialProtocol, newConnectionId, connectionId, name, secret, endpoint, model:initialModel = "aubridge", expiresAt, notice, onComplete, onClose, guard }:
  IssuedCredentialProps & {guard: (event: SyntheticEvent) => void}) {
  const [model,setModel] = useState(initialModel);
  const [preferred,setPreferred]=useState<string>();
  const [receiptView,viewReceipt]=useState<{request?:string}>();
  const [receiptPlan,setReceiptPlan]=useState({observe:false});
  const [installed, setInstalled] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [writing, setWriting] = useState(false);
  const [visible, setVisible] = useState(false);
  const [setupClient, setSetupClient] = useState<SetupClient>(() =>
    initialProtocol ?? (isCherryStudioName(name) ? "cherry" : name.trim().toLowerCase() === "magpie" ? "magpie" : "other"));
  const template = clientTemplate(setupClient,endpoint,model);
  const {result,restart} = useFirstMessage(newConnectionId);
  const showHistory = (observe=false) => { setVisible(false); setReceiptPlan({observe}); viewReceipt({}); };
  const observeMessages = () => {
    if (newConnectionId) { viewReceipt(undefined); restart(); setMessage("请切到原应用发送消息，本页会等待回执。"); }
    else showHistory(true);
  };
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
      setMessage(response.status === 401 || response.status === 403 ? "本机网关拒绝了这份凭据。请重新读取连接状态，核对是否已到期、换发或停用。" :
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
  const autoConfigured = setupClient === "magpie" && installed;
  const manual = !autoConfigured || showManual;
  const requestClose = () => {
    setVisible(false); setReviewing(false);
    if (autoConfigured) onComplete(result?.request);
    else setConfirmClose(true);
  };
  if (confirmClose) return <Dialog key="confirm" role="alertdialog" label="尚未确认填入应用" onClose={() => setConfirmClose(false)}>
    <div className="modal-header"><h2>尚未确认填入应用</h2></div>
    <div className="modal-body"><p>现在关闭将结束本次 Key 显示。下次需要重新复制时，须换发凭据。</p></div>
    <div className="modal-actions"><button className="button-primary" onClick={() => setConfirmClose(false)}>返回继续填写</button>
      <button onClick={onClose}>结束显示并关闭</button></div>
  </Dialog>;
  return <Dialog key="issued" busy={writing} className="modal-wide issued-sheet" label={`填写 ${name} 的连接信息`} onClose={requestClose}>
    <div className="modal-header"><h2>填写 {name} 的连接信息</h2></div>
    <div className="modal-body" onClickCapture={guard} onCopyCapture={guard} onCutCapture={guard}>
    {receiptView?<>
      <button type="button" className="ghost" onClick={()=>viewReceipt(undefined)}>返回填写，继续复制 Key</button>
      {receiptView.request ? <ReceiptDetail key={receiptView.request} client={(connectionId??newConnectionId)!} requestId={receiptView.request}
        onReceipt={request=>viewReceipt({request})} onConnection={()=>viewReceipt(undefined)} onObserve={observeMessages}/>
        : <ClientReceipts client={(connectionId??newConnectionId)!} name={name} disabled={false}
          readPlan={receiptPlan} setReadPlan={setReceiptPlan} onConnection={()=>viewReceipt(undefined)}/>}
    </>:<>
    {setupClient === "magpie" && (connectionId || newConnectionId)
      ? <MagpieSetup id={(connectionId ?? newConnectionId)!} secret={secret} preferred={preferred} onBusy={setWriting} onChanged={setModel}
        onReview={value=>{setReviewing(value); setVisible(false);}}
        onInstalled={value=>{setInstalled(value); setShowManual(false);}}/>
      : <p>将三项填入应用。Key 仅在本次签发时可复制。</p>}
    {!reviewing && <>
      {notice && <p className="alert">{notice}</p>}
      {autoConfigured && <button className="ghost" aria-expanded={showManual} disabled={writing}
        onClick={() => {setVisible(false); setShowManual(!showManual);}}>{showManual ? "收起手动配置" : "查看手动配置"}</button>}
      {manual && <>
        {expiresAt !== undefined && <p>Key 有效期 · {keyLifetime(expiresAt)}</p>}
        <div className="client-field"><span>API 地址（Base URL）</span><code>{template.base}</code><CopyBtn key={template.base} text={template.base} label="复制地址" /></div>
        <div className="client-field"><span>应用访问凭据（API Key）</span>
          <code>{visible ? secret : "••••••••"}</code>
          <button className="ghost" aria-pressed={visible} onClick={() => setVisible(!visible)}>{visible ? "隐藏凭据" : "显示凭据"}</button>
          <CopyBtn text={secret} label="复制访问凭据" />
        </div>
        <div className="client-field"><span>模型 ID</span><code>{model}</code><CopyBtn text={model} label="复制模型" /></div>
        {(connectionId || newConnectionId) && <AppModelAdvice id={(connectionId ?? newConnectionId)!} endpoint={endpoint} issued={secret}
          onReceipt={request=>{setVisible(false);viewReceipt({request});}} onObserve={observeMessages} onHistory={()=>showHistory()}
          onInitial={initialModel==="aubridge"?undefined:setModel}
          onSelect={next=>{setModel(next);setPreferred(next);setMessage("");}}/>}
        <div className="actions"><label>要填写的客户端 <select disabled={writing} value={setupClient} onChange={event => {setVisible(false);setInstalled(false);setShowManual(false);setSetupClient(event.target.value as SetupClient);}}>
          <option value="cherry">Cherry Studio</option><option value="magpie">Magpie</option><option value="other">其他 OpenAI 兼容客户端</option>
          <option value="responses">OpenAI Responses</option><option value="anthropic">Anthropic Messages</option><option value="gemini">Gemini generateContent</option>
        </select></label>
        <button className="ghost" disabled={busy} title="仅读取本机模型列表" onClick={() => void check()}>{busy ? "检查中…" : "检查本机凭据"}</button></div>
        {message && <p role="status">{message}</p>}
      </>}
      {result && <div className="first-message" role="status">{result.message}
        {result.stopped && <button className="ghost" onClick={restart}>重新等待</button>}
      </div>}
      {manual && <>
        {!autoConfigured && <SetupDirections client={setupClient} model={model}/>}
        <div className="template-preview"><span>{template.protocol} · {template.auth}</span>
          <code>POST {template.url}</code><CopyBtn key={template.text} text={template.text} label="复制配置说明（不含 Key）"/></div>
        <ConnectionExamples endpoint={endpoint} model={model} initialProtocol={setupClient === "anthropic" || setupClient === "responses" || setupClient === "gemini" ? setupClient : "other"}/>
        <p className="muted">{autoConfigured ? "已完成自动填写，无需重复添加来源。" : "可来回切换窗口复制。填好后再点「我已填入应用」。"}客户端验证模型或生成标题时可能额外消耗次数。</p>
      </>}
    </>}
    </>}
    </div>
    <div className="modal-actions" onClickCapture={guard}>{(!autoConfigured || reviewing) && <button disabled={writing} onClick={requestClose}>关闭</button>}
      {setupClient === "cherry" && <OpenCherryStudio beforeOpen={() => setVisible(false)}/>}
      {!reviewing && <button className="button-primary" disabled={writing} onClick={()=>onComplete(result?.request)}>
        {autoConfigured ? result?.request ? "查看本次回执" : "已写入，等待原应用消息" : "我已填入应用"}
      </button>}</div>
  </Dialog>;
}
