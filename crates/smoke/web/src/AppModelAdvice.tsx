import { useEffect, useRef, useState } from "react";
import { fetchJson, postJson } from "./api";
import { CopyBtn } from "./CopyButton";
import { fmtRouteReason, fmtTime } from "./format";
import { sourceName } from "./SourcePicker";
import { completedTask } from "./TaskStudy";
import { useAliases } from "./ModelAliases";
import "./ModelAssistant.css";
import { ModelCheckEvidence } from "./ModelCheckEvidence";

type Choice = {model:string;provider:string;kind:"free_tier"|"subscription"};
type Advice = {
  revision:number; budget_revision:number; checked_at:number; block?:string;
  remaining_calls:number|null; choices:Choice[];
};
type Preview = Choice & {ticket:string;tools:boolean;structured:boolean;prompt:string;max_tokens:number;expires_in:number};
type Props = {id:string;endpoint:string;issued?:string;managed?:boolean;onSelect?:(id:string)=>void;onInitial?:(id:string)=>void;
  onReceipt?:(id:string)=>void;onObserve?:()=>void;onHistory?:()=>void};

async function waitForModelCheck<T>(pending:Promise<T>,signal:AbortSignal):Promise<T>{
  // Native replies and response-body readers may outlive their abort signal.
  let onAbort:(()=>void)|undefined;
  try{
    return await Promise.race([pending,new Promise<never>((_,reject)=>{
      onAbort=()=>reject(signal.reason);
      if(signal.aborted)onAbort();
      else signal.addEventListener("abort",onAbort,{once:true});
    })]);
  }finally{if(onAbort)signal.removeEventListener("abort",onAbort);}
}

export function recommendationIssue(code:string){
  const reasons:Record<string,string>={
    "magpie-key-changed":"文件里的 Key 已失效。请在领取新 Key 时更新 Magpie。",
    "magpie-preview-changed":"配置发生了变化，请重新检查。",
    "client-inactive":"连接已暂停、到期或停用。请先检查应用 Key。",
    "gateway-paused":"请先恢复网关服务。",
    "client-free-only":"暂时没有符合本应用范围的免费模型。请检查模型源和免费额度。",
    "no-eligible-model":"当前没有可推荐的模型。请在「费用与模型」检查范围及可用来源。",
    "no-tool-model":"没有找到可尝试工具调用的模型。请改用对话或检查模型范围。",
    "registry-unavailable":"暂时读不到应用授权，请稍后刷新。",
  };
  return reasons[code] ?? fmtRouteReason(code);
}

export function AppModelAdvice({id,endpoint,issued,managed,onSelect,onInitial,onReceipt,onObserve,onHistory}:Props){
  const path="/admin/client-connections/"+encodeURIComponent(id);
  const [tools,setTools]=useState(!!managed);
  const [structured,setStructured]=useState(false);
  const [index,select]=useState(0);
  const [reload,refresh]=useState(0);
  const [info,setInfo]=useState<Advice>();
  const [preview,setPreview]=useState<Preview>();
  const [consent,allow]=useState(false);
  const [error,fail]=useState("");
  const [result,report]=useState("");
  const [verified,setVerified]=useState(false);
  const [receipt,setReceipt]=useState<string>();
  const [busy,setBusy]=useState(false);
  const key=useRef<HTMLInputElement>(null);
  const initial=useRef(onInitial);
  const lock=useRef(false);
  const operation=useRef<AbortController|undefined>(undefined);
  const {aliases}=useAliases();
  const choice=info?.choices[index];
  useEffect(()=>{
    lock.current=false;setBusy(false);setPreview(undefined);allow(false);report("");setVerified(false);setReceipt(undefined);
    return ()=>{
      const pending=operation.current;
      operation.current=undefined;
      pending?.abort();
    };
  },[path,endpoint,issued]);
  useEffect(()=>{
    const ac=new AbortController();
    setInfo(undefined); select(0);setPreview(undefined);allow(false); fail("");
    fetchJson<Advice>(path+"/recommendations?tools="+tools,{signal:AbortSignal.any([ac.signal,AbortSignal.timeout(8000)]),cache:"no-store"})
      .then(data=>{
        if(ac.signal.aborted)return;
        setInfo(data);
        // Only the first lookup may prefill a restricted grant. Later changes
        // must not overwrite a user's explicit choice or rewrite a live client.
        if(data.choices.length)initial.current?.(data.choices[0].model);
        initial.current=undefined;
      })
      .catch(()=>{if(!ac.signal.aborted)fail("暂时读不到推荐，请刷新。");});
    return ()=>ac.abort();
  },[path,tools,reload]);
  useEffect(()=>{
    if(!preview)return;
    const timer=window.setTimeout(()=>{
      if(!lock.current){setPreview(undefined);fail("预览已过期，请重新预览。");}
    },preview.expires_in*1000);
    return ()=>window.clearTimeout(timer);
  },[preview]);

  async function prepare(){
    if(!info||!choice||lock.current)return;
    const ac=new AbortController();operation.current=ac;
    const signal=AbortSignal.any([ac.signal,AbortSignal.timeout(8000)]);
    lock.current=true;setBusy(true);fail("");report("");setVerified(false);setReceipt(undefined);allow(false);
    try{
      const value=await waitForModelCheck(postJson<Preview>(path+"/model-check",{...choice,tools,structured,revision:info.revision,budget_revision:info.budget_revision},signal),signal);
      signal.throwIfAborted();
      if(operation.current!==ac)return;
      if(!value.ticket || value.provider!==choice.provider || value.model!==choice.model || value.kind!==choice.kind || value.tools!==tools || value.structured!==structured)throw new Error();
      setPreview(value);completedTask("preview");
    }catch{if(operation.current===ac)fail(ac.signal.aborted?"已停止等待预览，尚未调用模型。":
      signal.aborted?"预览等待超时，尚未调用模型。请重新预览。":"授权、来源或额度可能已变化。请刷新后重新预览。");}
    finally{if(operation.current===ac){operation.current=undefined;lock.current=false;setBusy(false);}}
  }
  async function verify(){
    if(!preview||lock.current||(preview.kind==="subscription"&&!consent))return;
    const secret=issued||key.current?.value.trim();
    if(key.current)key.current.value="";
    if(!secret || !/^abk1_[a-f0-9]{64}$/.test(secret)){fail("请使用此应用的专属 Key。");return;}
    const ac=new AbortController();operation.current=ac;
    const signal=AbortSignal.any([ac.signal,AbortSignal.timeout(70000)]);
    lock.current=true;setBusy(true);fail("");report("");setVerified(false);
    try{
      const base=new URL(endpoint);
      if(base.href!==base.origin+"/"||base.username||base.password)throw new Error();
      const url=new URL("/v1/aubridge/verify-model",base);
      if(url.protocol!=="http:"||!["127.0.0.1","localhost","[::1]"].includes(url.hostname))throw new Error();
      const response=await waitForModelCheck(fetch(url,{
        method:"POST",credentials:"omit",cache:"no-store",redirect:"error",signal,
        headers:{Authorization:"Bearer "+secret,"Content-Type":"application/json"},
        body:JSON.stringify({ticket:preview.ticket,confirm:true,allow_subscription:consent})
      }),signal);
      if(operation.current!==ac)return;
      const receipt=response.headers.get("x-aubridge-request-id");
      setReceipt(receipt??undefined);
      signal.throwIfAborted();
      const data=await waitForModelCheck(response.json().catch(()=>null),signal);
      signal.throwIfAborted();
      if(operation.current!==ac)return;
      setVerified(response.ok&&data?.state==="verified");
      const summary=response.status===401||response.status===403?"该 Key 无法确认本次验证，请核对应用。":
        response.status===409?"这份预览已失效，请重新预览。":
        !response.ok||data?.state==="failed"?"验证未通过，请在调用回执中查看原因。":
        data?.state==="verified"?(preview.structured?"结构化任务样本通过":preview.tools?"工具调用格式正确":"对话验证通过")+"。请再到原应用试用。":
        data?.state==="inconclusive"?"回复没有满足验证条件，暂不能确认能力。":
        "尚未确认结果，可能已使用额度。请先查看已有回执，避免重复验证。";
      const identity=data?.identity==="different"?" 来源回报的 ID 不同，请核对快照。":
        data?.identity==="conflict"?" 来源回报了多个 ID，无法确认型号。":
        data?.identity==="unknown"?" 来源未回报型号。":"";
      const usage=Number.isSafeInteger(data?.input_tokens)&&Number.isSafeInteger(data?.output_tokens)?
        " 输入 "+data.input_tokens+" · 输出 "+data.output_tokens+" token。":data?.identity?" 用量未完整回报。":"";
      report(preview.model+" · "+summary+identity+usage+(receipt?"  回执 "+receipt:""));
    }catch{if(operation.current===ac)report((ac.signal.aborted?"已停止等待。":signal.aborted?"等待验证超时。":"")+
      "尚未确认结果，可能已使用额度。请先查看已有回执，避免重复验证。");}
    finally{if(operation.current===ac){operation.current=undefined;lock.current=false;setPreview(undefined);setBusy(false);allow(false);refresh(v=>v+1);}}
  }

  return <section className="model-advice" aria-label="为此应用推荐">
    <div className="assist-line"><strong>为此应用推荐</strong>
      <select aria-label="推荐用途" value={structured?"structured":tools?"tools":"text"} disabled={busy||!!preview}
        onChange={e=>{setTools(e.target.value==="tools");setStructured(e.target.value==="structured");report("");}}>
        <option value="text">日常对话</option><option value="tools">工具调用</option>{!managed&&<option value="structured">结构化输出样本</option>}
      </select>
      <button type="button" className="ghost" disabled={busy} onClick={()=>{report("");refresh(v=>v+1);}}>刷新推荐</button>
    </div>
    {!info&&!error&&<p role="status">正在检查本机权限与额度…</p>}
    {info?.block&&<p role="status">{recommendationIssue(info.block)}</p>}
    {choice&&info&&<>
      <div className="assist-line assist-choice">
        <div>{aliases.get(choice.model)&&<strong>{aliases.get(choice.model)} </strong>}<code>{choice.model}</code>
          <small>预计来源 {sourceName(choice.provider)} · {choice.kind==="subscription"?"已授权订阅":"已确认免费"}
            {info.remaining_calls!=null?" · 应用限额剩余 "+info.remaining_calls+" 次":""}</small>
        </div>
        <CopyBtn id="复制推荐模型" label="复制推荐 ID" text={choice.model} onCopied={()=>completedTask("recommend")}/>
        {onSelect&&<button type="button" disabled={busy} onClick={()=>onSelect(choice.model)}>填入说明</button>}
      </div>
      {!preview&&<div className="assist-line">
        <small>推荐依据 · 本机检查 {fmtTime(info.checked_at)}{!result&&" · 未调用模型"}</small>
        {info.choices.length>1&&<select aria-label="其他推荐模型" value={index} disabled={busy}
          onChange={e=>{select(Number(e.target.value));fail("");report("");}}>
          {info.choices.map((c,i)=><option key={c.model} value={i}>{c.model}</option>)}
        </select>}
        {!managed&&<button type="button" className="ghost" disabled={busy} onClick={prepare}>预览验证</button>}
      </div>}
      {!preview&&<ModelCheckEvidence client={id} model={choice.model} provider={choice.provider} revision={reload} onReceipt={onReceipt}/>}
    </>}
    {busy&&!preview&&<button type="button" onClick={()=>operation.current?.abort()}>停止等待</button>}
    {preview&&<div className="model-consent">
      <strong>只发 1 次 · {sourceName(preview.provider)} · {preview.model}</strong>
      <p>{preview.prompt}</p>
      {preview.structured&&<p>本样本要求从 2、5、8 中提取偶数并计算总和，检查 JSON 格式和结果。单个样本通过不代表其他任务的准确率。</p>}
      <p>{preview.tools?"仅检查工具参数，不执行工具。":""}请求最多输出 {preview.max_tokens} token，计入本应用用量。这是请求参数，实际用量以服务方为准。两分钟内有效。</p>
      {preview.kind==="subscription"?<label className="check"><input type="checkbox" checked={consent} disabled={busy}
        onChange={e=>allow(e.target.checked)}/>同意使用已授权的订阅额度，可能产生套餐外费用</label>:<p>只使用已确认免费的来源。额度不足时停止。</p>}
      {!issued&&<label className="model-key">此应用的专属 Key<input ref={key} type="password" disabled={busy} autoComplete="off" placeholder="仅供本次验证，不保存"/></label>}
      <div className="assist-line"><button type="button" onClick={()=>{
        if(operation.current){operation.current.abort();return;}
        setPreview(undefined);fail("");
      }}>{busy?"停止等待":"取消验证"}</button>
        <button type="button" className="button-primary" disabled={busy||(preview.kind==="subscription"&&!consent)} onClick={verify}>
          {busy?"正在验证…":"确认验证 1 次"}</button></div>
    </div>}
    {error&&<p role="alert">{error}</p>}{result&&<div className="model-result" role="status"><p>{result}</p>
      <div className="assist-line">{receipt&&onReceipt&&<button type="button" onClick={()=>onReceipt(receipt)}>查看本次验证回执</button>}
        {!receipt&&onHistory&&<button type="button" onClick={onHistory}>查看已有回执</button>}
        {verified&&onObserve&&<button type="button" className="ghost" onClick={onObserve}>等待原应用消息</button>}</div>
    </div>}
  </section>;
}
