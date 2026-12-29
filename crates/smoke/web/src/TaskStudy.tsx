import { useEffect, useRef, useState } from "react";
import { Dialog } from "./Dialog";
import { CopyBtn } from "./CopyButton";

const tasks = {
  recommend:"为已连接的应用找到推荐模型，并复制推荐 ID",
  preview:"为应用打开一次验证预览，停在确认之前，无需发送",
  find:"从模型列表找到一个具体模型，复制它的完整 ID",
  alias:"给一个具体模型保存个人别名",
  connect:"新建应用连接，在原应用发消息，看到回复后回到这里确认",
} as const;
type Task=keyof typeof tasks;
type Outcome="success"|"abandoned"|"timeout"|"interrupted";
type Cohort="novice"|"returning"|"automation";
const blockers={none:"未记录卡点",source:"连接模型源",scope:"权限或费用",config:"填写应用配置",model:"选择模型",receipt:"查找或理解回执"};
type Blocker=keyof typeof blockers;
type Sample={task:Task;outcome:Outcome;elapsed_ms:number|null;cohort:Cohort;participant:string|null;help_count:number|null;blocker:Blocker};
type Run={task:Task;start:number;cohort:Cohort;client?:string;participant:string|null;help_count:number;blocker:Blocker};
const names:Record<Cohort,string>={novice:"首次使用者自报",returning:"熟悉产品",automation:"自动化演练"};
const ids=Object.keys(tasks) as Task[];
const storage="aubridge.task-study.v1";
const deadline=180000;
const eventName="aubridge:task-complete";
const openName="aubridge:task-study";
// Only the running study correlates an issued grant with its first real message.
export function studyConnection(client:string,stage:"issued"|"receipt"){
  window.dispatchEvent(new CustomEvent("aubridge:study-connection",{detail:{client,stage}}));
}
export function completedTask(task:Exclude<Task,"connect">){window.dispatchEvent(new CustomEvent(eventName,{detail:task}));}
export function openTaskStudy(){window.dispatchEvent(new Event(openName));}

// A reload must not quietly drop an unfinished attempt from the denominator.
function read():Sample[]{
  const value:unknown=JSON.parse(localStorage.getItem(storage)??"[]");
  if(!Array.isArray(value)||value.length>2000)throw new Error();
  return value.map(s=>{
    if(!ids.includes(s?.task)||!Object.hasOwn(names,s.cohort)||!["success","timeout","abandoned","interrupted"].includes(s.outcome)||
      (s.elapsed_ms===null?s.outcome!=="interrupted":!Number.isInteger(s.elapsed_ms)||s.elapsed_ms<0||s.elapsed_ms>deadline))throw new Error();
    const participant=s.participant??null, help_count=s.help_count??null, blocker=s.blocker??"none";
    if(participant!==null&&(typeof participant!=="string"||!/^\d{1,4}$/.test(participant))||
      help_count!==null&&(!Number.isInteger(help_count)||help_count<0||help_count>99)||!Object.hasOwn(blockers,blocker))throw new Error();
    return {task:s.task,cohort:s.cohort,outcome:s.outcome,elapsed_ms:s.elapsed_ms,participant,help_count,blocker};
  });
}
function stats(samples:Sample[]){
  return ids.map(task=>{
    const all=samples.filter(s=>s.task===task);
    const times=all.filter(s=>s.outcome==="success").map(s=>s.elapsed_ms!).sort((a,b)=>a-b);
    const n=times.length;
    return {task,attempts:all.length,success:n,success_rate:all.length?n/all.length:null,
      unassisted_success:all.filter(s=>s.outcome==="success"&&s.help_count===0).length,
      assistance_unknown:all.filter(s=>s.help_count===null).length,
      help_requests:all.reduce((sum,s)=>sum+(s.help_count??0),0),
      median_ms:n?(times[Math.floor((n-1)/2)]+times[Math.floor(n/2)])/2:null,
      p90_ms:n?times[Math.ceil(n*0.9)-1]:null};
  });
}
const duration=(ms:number|null)=>ms===null?"—":(ms/1000).toFixed(1)+" 秒";

export function TaskStudy(){
  const [show,open]=useState(false);
  const [cohort,identify]=useState<Cohort>(navigator.webdriver?"automation":"returning");
  const [task,choose]=useState<Task>("recommend");
  const [participant,identifyParticipant]=useState("");
  const [samples,update]=useState<Sample[]>([]);
  const [active,start]=useState<Run>();
  const run=useRef<Run|undefined>(undefined);
  const [message,note]=useState("");
  const [error,fail]=useState("");
  const [clear,ask]=useState(false);
  const [seconds,tick]=useState(0);
  const [canConfirm,ready]=useState(false);
  function review(){
    try{update(read());fail("");}catch{fail("无法读取本机评测记录，暂时不能开始。");}
    ask(false);open(true);note("");
  }
  function begin(){
    if(run.current)return;
    try{
      const all=read();
      if(all.length>=2000){fail("请先复制报告并清空本机记录。");return;}
      if(participant&&!/^\d{1,4}$/.test(participant)){fail("体验者编号请使用 1 至 4 位数字，不填写姓名。");return;}
      const context={participant:participant||null,help_count:0,blocker:"none" as Blocker};
      localStorage.setItem(storage,JSON.stringify([...all,{task,cohort,outcome:"interrupted",elapsed_ms:null,...context}]));
      run.current={task,cohort,start:performance.now(),...context};
      ready(false);start(run.current);tick(0);open(false);
    }catch{fail("无法保存本机评测记录。");}
  }
  function finish(outcome:Outcome){
    const current=run.current;
    if(!current)return;
    run.current=undefined;start(undefined);
    const elapsed_ms=Math.min(deadline,Math.round(performance.now()-current.start));
    if(elapsed_ms>=deadline)outcome="timeout";
    try{
      const all=read();
      const prior=all.at(-1);
      if(prior?.outcome!=="interrupted"||prior.task!==current.task||prior.cohort!==current.cohort)throw new Error();
      all[all.length-1]={task:current.task,cohort:current.cohort,outcome,elapsed_ms,
        participant:current.participant,help_count:current.help_count,blocker:current.blocker};
      localStorage.setItem(storage,JSON.stringify(all));update(all);
      note((outcome==="success"?"任务完成":outcome==="timeout"?"任务超时":"已记录未完成")+" · "+duration(elapsed_ms));
    }catch{note("未能写入本次结果，请核对本机记录。");}
  }
  function annotate(help:boolean,blocker?:Blocker){
    const current=run.current;if(!current)return;
    try{
      const all=read(),prior=all.at(-1);
      if(prior?.outcome!=="interrupted"||prior.task!==current.task||prior.cohort!==current.cohort)throw new Error();
      const next={...current,help_count:Math.min(99,current.help_count+Number(help)),blocker:blocker??current.blocker};
      all[all.length-1]={...prior,help_count:next.help_count,blocker:next.blocker};
      localStorage.setItem(storage,JSON.stringify(all));run.current=next;start(next);
    }catch{note("求助或卡点未能保存，请核对记录。");}
  }
  useEffect(()=>{
    const handle=(e:Event)=>{if(run.current?.task!=="connect"&&run.current?.task===(e as CustomEvent).detail)finish("success");};
    const connection=(e:Event)=>{
      const current=run.current;
      if(current?.task!=="connect")return;
      const {stage,client}=(e as CustomEvent).detail;
      if(stage==="issued"){current.client=client;ready(false);}
      if(stage==="receipt"&&client===current.client)ready(true);
    };
    window.addEventListener("aubridge:study-connection",connection);
    const launch=()=>{if(!run.current)review();};
    window.addEventListener(eventName,handle);window.addEventListener(openName,launch);
    return ()=>{window.removeEventListener("aubridge:study-connection",connection);window.removeEventListener(eventName,handle);window.removeEventListener(openName,launch);};
  },[]);
  useEffect(()=>{
    if(!active)return;
    const timer=window.setInterval(()=>{
      const ms=performance.now()-active.start;tick(Math.floor(ms/1000));
      if(ms>=deadline)finish("timeout");
    },500);
    return ()=>window.clearInterval(timer);
  },[active]);
  const rows=samples.filter(s=>s.cohort===cohort);
  const summary=stats(rows);
  return <>
    {active&&<div className="assist-banner"><strong>评测中 · {seconds} 秒</strong>
      <span>{tasks[active.task]}</span>
      <button className="ghost" onClick={()=>annotate(true)}>记录一次求助 · {active.help_count}</button>
      <select aria-label="本次卡点" value={active.blocker} onChange={e=>annotate(false,e.target.value as Blocker)}>
        {Object.entries(blockers).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </select>
      {active.task==="connect"&&canConfirm&&<button className="button-primary" onClick={()=>finish("success")}>我在原应用看到了回复</button>}
      <button className="ghost" onClick={()=>finish("abandoned")}>记录未完成</button></div>}
    {message&&<div className="assist-banner" role="status"><strong>{message}</strong>
      <button className="ghost" onClick={review}>查看评测结果</button><button className="ghost" onClick={()=>note("")}>收起评测</button></div>}
    {show&&<Dialog className="modal-wide study-dialog" labelledBy="study-title" onClose={()=>open(false)}>
      <div className="modal-header"><h2 id="study-title">新手任务评测</h2></div>
      <div className="modal-body">
        <p>请体验者独立操作。每项限时 3 分钟，复制推荐和预览验证需要已连接的应用。</p>
        <label className="field">参与者<select aria-label="参与者" value={cohort} disabled={navigator.webdriver}
          onChange={e=>identify(e.target.value as Cohort)}>
          {(Object.keys(names) as Cohort[]).map(id=><option key={id} value={id}>{names[id]}</option>)}
        </select></label>
        <label className="field">体验者编号<input aria-label="体验者编号" inputMode="numeric" maxLength={4} value={participant}
          onChange={e=>{identifyParticipant(e.target.value);fail("");}} placeholder="可选，1 至 4 位数字"/></label>
        <small>同一体验者沿用同一编号；请勿填写姓名。未填编号的记录不计入独立体验者数量。</small>
        <label className="field">任务<select aria-label="评测任务" value={task} onChange={e=>choose(e.target.value as Task)}>
          {ids.map(id=><option value={id} key={id}>{tasks[id]}</option>)}
        </select></label>
        {task==="connect"&&<p>原应用发消息会使用额度。请先确认费用范围，看到成功回执后关闭连接窗口，再确认原应用收到回复。模型验证不计入此任务。</p>}
        <p className="muted">记录仅留在本机。放弃、超时和中断都计入总次数。耗时只统计成功任务，求助完成与独立完成分别统计。</p>
        <h3>{names[cohort]} · {rows.length} 次尝试</h3>
        <p>已标注 {new Set(rows.flatMap(s=>s.participant?[s.participant]:[])).size} 位体验者 · {rows.filter(s=>s.participant===null).length} 次未标注。编号由体验者自行填写。</p>
        <div className="study-grid">{summary.map((r,i)=><div key={r.task}>
          <strong>{["复制推荐","预览验证","复制完整 ID","保存别名","接通应用"][i]}</strong>
          <span>{r.attempts?r.success+"/"+r.attempts+" 成功 · "+Math.round(r.success_rate!*100)+"%":"暂无样本"}</span>
          <small>中位 {duration(r.median_ms)} · P90 {duration(r.p90_ms)}</small>
          <small>独立完成 {r.unassisted_success} · 求助 {r.help_requests} 次{r.assistance_unknown>0?" · "+r.assistance_unknown+" 次求助情况未知":""}</small>
        </div>)}</div>
        <div className="assist-line">
          <CopyBtn text={rows.length?JSON.stringify({version:1,cohort,summary,samples:rows},null,2):null} label="复制本组报告"/>
          {!!samples.length&&<button className="ghost" onClick={()=>{
            if(!clear){ask(true);return;}
            try{localStorage.removeItem(storage);update([]);ask(false);}catch{fail("记录无法清空。");}
          }}>{clear?"确认清空所有组":"清空全部记录"}</button>}
        </div>
        {error&&<p role="alert">{error}</p>}
      </div>
      <div className="modal-actions"><button onClick={()=>open(false)}>关闭</button>
        <button className="button-primary" disabled={!!error} onClick={begin}>开始计时</button></div>
    </Dialog>}
  </>;
}
