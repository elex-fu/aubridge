import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { ModelScopeFields } from "./AppModelScope";
import { CopyBtn } from "./CopyButton";
import {
  blockedAtStart, describe, everyday, loadProfiles, maxProfileLength, modelIssue, parseProfile, protocols,
  saveProfiles, toDraft, toProfile, trial, validName, validValue, windows,
  type Profile, type ProtectionDraft, type SavedProfile,
} from "./ProtectionProfile";
import "./IssueProtection.css";

const panes = [["limits", "限额与有效期"], ["scope", "费用与模型"], ["library", "方案管理"]] as const;
export type ProfilePane = (typeof panes)[number][0] | "import" | null;
type Props = {
  draft: ProtectionDraft; pane: ProfilePane; disabled: boolean; options: string[];
  onChange: (draft: ProtectionDraft) => void; onPane: (pane: ProfilePane) => void;
};

function ImportProfile({ options, apply }: { options: string[]; apply: (p: Profile) => void }) {
  const [raw, setRaw] = useState("");
  const [checked, setChecked] = useState<Profile | null | undefined>();
  const issue = checked && modelIssue(checked.allowed_models, options);
  return <div className="profile-import">
    <p className="muted">预览时不会覆盖原草稿。应用后将按本机来源重新检查模型和费用范围。</p>
    <label>方案 JSON<textarea autoFocus value={raw} rows={7} autoComplete="off" spellCheck={false}
      placeholder="粘贴从 Aubridge 复制的方案。请勿粘贴 Key。" onChange={e => {
        setRaw(e.target.value); setChecked(undefined);
      }}/></label>
    <button type="button" className={checked ? "ghost" : "button-primary"} disabled={!raw.trim()} onClick={() => setChecked(parseProfile(raw))}>预览方案</button>
    {checked === null && <p role="alert">{raw.length > maxProfileLength ? "方案过长。" :
      "无法读取方案，请使用完整的 v1 方案并检查字段、限制值及模型 ID。"}</p>}
    {checked && <aside aria-label="导入预览"><p>{describe(checked)}</p>
      {issue ? <p role="alert">{issue}</p> : <button type="button" className="button-primary" onClick={() => apply(checked)}>应用到草稿</button>}
    </aside>}
  </div>;
}

export function IssueProtection({ draft, pane, disabled, options, onChange, onPane }: Props) {
  const [saved, setSaved] = useState(loadProfiles);
  const [label, setLabel] = useState("");
  const [message, setMessage] = useState("");
  const importing = pane === "import";
  const previousImport = useRef(false);
  const toggle = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (previousImport.current && !importing) toggle.current?.focus();
    previousImport.current = importing;
  }, [importing]);
  const [source, setSource] = useState("");
  const [overwriting, setOverwriting] = useState(false);
  const [deleting, setDeleting] = useState("");
  const [previous, setPrevious] = useState<ProtectionDraft>();
  const profile = toProfile(draft);
  const issue = modelIssue(draft.models, options);
  const canSave = profile && !issue;
  const same = (d: ProtectionDraft) => profile != null && JSON.stringify(profile) === JSON.stringify(toProfile(d));
  const original = saved?.find(item => item.name === source);
  const match = saved?.find(item => same(toDraft(item.profile)));
  const active = original && same(toDraft(original.profile)) ? original.name : match?.name ?? "";
  const open = (next: ProfilePane) => {
    setDeleting(""); setOverwriting(false); setMessage(""); onPane(next);
  };
  const change = (next: ProtectionDraft) => {
    setDeleting(""); setOverwriting(false); setMessage(""); setPrevious(undefined); onChange(next);
  };
  const apply = (next: ProtectionDraft, name = "") => {
    change(next); setPrevious(draft); setSource(name);
    if (importing) open("limits");
  };
  const update = (next: SavedProfile[], result: string, selected = "") => {
    if (!saved || !saveProfiles(saved, next)) {
      setMessage("无法写入或方案列表已变化。当前草稿已保留，重新打开后可再试。");
      return;
    }
    setSaved(next); setSource(selected); setLabel(""); setDeleting(""); setOverwriting(false); setMessage(result);
  };
  const save = () => {
    const name = label.trim();
    if (!saved || !profile || issue) return;
    if (!validName(name)) { setMessage("请输入 1 至 32 个字符的方案名，请勿填写凭据或地址。"); return; }
    if (saved.some(item => item.name === name)) { setMessage("方案名已使用，请另取名称。"); return; }
    if (active) { setMessage("已保存相同设置，直接选择「" + active + "」即可。"); return; }
    if (saved.length >= 24) { setMessage("已保存 24 个方案，请先删除不用的方案。"); return; }
    update([...saved, {name, profile}], "已保存到本机。下次新建应用时可以直接选择。", name);
  };
  const limit = (key: keyof ProtectionDraft["limits"], name: string) => <input type="text" inputMode={key === "monthly_usd_alert" ? "decimal" : "numeric"}
    autoComplete="off" aria-label={name} placeholder="不设限" value={draft.limits[key]} aria-invalid={!validValue(key, draft.limits[key])}
    onChange={e => change({ ...draft, limits: { ...draft.limits, [key]: e.target.value } })}/>;
  const standard = { ...everyday(), freeOnly: draft.freeOnly, models: draft.models, protocol: draft.protocol };
  const daily = same(standard), testing = same(trial(standard));
  if (importing) return <ImportProfile options={options} apply={p => apply(toDraft(p))}/>;
  return <fieldset className="profile" disabled={disabled}>
    <div className="profile-bar">
      <strong>用量方案</strong>
      <div className="profile-presets" role="group" aria-label="快捷方案">
        <button type="button" className="ghost" aria-pressed={daily} onClick={() => apply(standard)}>日常使用</button>
        <button type="button" className="ghost" aria-label="试用 1 天 · 每日 10 次 / 5,000 token"
          aria-pressed={testing} onClick={() => apply(trial(draft))}>试用 1 天</button>
      </div>
      {saved && saved.length > 0 && <select aria-label="本机方案" value={active} onChange={e => {
        const selected = saved.find(item => item.name === e.target.value);
        if (selected) apply(toDraft(selected.profile), selected.name);
      }}>
        <option value="" disabled>本机方案</option>
        {saved.map(item => <option key={item.name}>{item.name}</option>)}
      </select>}
      <button type="button" ref={toggle} className="ghost profile-toggle" aria-expanded={pane !== null} onClick={() => open(pane ? null : issue ? "scope" : "limits")}>
        {pane ? "收起自定义" : "自定义保护"}</button>
    </div>
    <div className="profile-review" role="status">
      {profile ? describe(profile) : "请检查标记的限制值。次数和 token 为 0 至 1000000000000 的整数，金额大于 0 且不超过 10 亿。"}
      {previous && <button type="button" className="ghost" onClick={() => change(previous)}>撤销选择</button>}
    </div>
    {issue && <p role="alert">{issue}</p>}
    {profile && blockedAtStart(profile.policy) && <p role="alert">上限为 0，调高后才能发消息。</p>}
    {pane && <div className="profile-advanced">
      <nav aria-label="自定义保护设置" className="connection-jumps">
        {panes.map(([key, title]) => <button type="button" key={key} className="ghost"
          aria-current={pane === key ? "location" : undefined} onClick={() => open(key)}>{title}</button>)}
      </nav>
      <div hidden={pane !== "limits"}>
      <div className="issue-fields">
        <label>Key 有效期<select aria-label="Key 有效期" value={draft.lifetime ?? ""} onChange={event =>
          change({ ...draft, lifetime: event.target.value === "1" ? 1 : event.target.value === "7" ? 7 : null })}>
          <option value="">长期有效</option><option value="1">1 天</option><option value="7">7 天</option>
        </select></label>
        <label>领取时的填写说明<select aria-label="领取时的填写说明" value={draft.protocol} onChange={event =>
          change({ ...draft, protocol: event.target.value as ProtectionDraft["protocol"] })}>
          {Object.entries(protocols).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select></label>
      </div>
      <div role="group" aria-label="从第一条消息开始保护" className="profile-grid">
        <strong>周期</strong><strong>请求次数上限</strong><strong>token 提醒值</strong>
        {windows.map(w => <Fragment key={w.calls}>
          <span>每{w.label}</span>
          {limit(w.calls, "签发时的每" + w.label + "请求次数上限")}
          {limit(w.tokens, "每" + w.label + " token " + (draft.stop ? "暂停值" : "提醒值"))}
        </Fragment>)}
      </div>
      <label className="check"><input type="checkbox" checked={draft.stop} onChange={e => change({ ...draft, stop: e.target.checked })}/>
        设置 token 提醒值后，达到任一阈值或用量缺报时暂停新请求</label>
      <p className="muted">次数达限即暂停，客户端验证和生成标题也可能计入。按 UTC 自然日、周一和月初重置。单条回复可能超过 token 值。</p>
      <label className="profile-usd">每月 API 等值提醒（美元）{limit("monthly_usd_alert", "每月 API 等值提醒（美元）")}<small>仅按已知价格估算，不会暂停请求。</small></label>
      </div>
      <div hidden={pane !== "scope"}>
      <label className="check free-lock"><input type="checkbox" checked={draft.freeOnly}
        onChange={e => change({ ...draft, freeOnly: e.target.checked })}/>此应用只用确认免费的模型，不使用订阅</label>
      <ModelScopeFields options={options} selected={draft.models} onChange={models => change({ ...draft, models })}/>
      </div>
      {pane === "library" && <div className="profile-library">
        <h3>复用这套设置</h3>
        <p className="muted">仅保存方案名、限制、模型 ID 和填写说明。请勿在名称中填写密钥。使用方案不会改变全局费用授权。</p>
        {saved ? <div className="actions">
          <input aria-label="方案名" placeholder="给方案取个名字" value={label} autoComplete="off" maxLength={32}
            onChange={e => { setLabel(e.target.value); setMessage(""); }}/>
          <button type="button" disabled={!label.trim() || !canSave} onClick={save}>保存为本机方案</button>
          {original && !active && canSave && <button type="button" className="ghost" onClick={() => setOverwriting(true)}>更新「{source}」</button>}
          {active && (deleting === active ? <>
            <button type="button" onClick={() => setDeleting("")}>取消删除</button>
            <button type="button" className="button-danger" onClick={() =>
              update(saved.filter(item => item.name !== active), "已删除本机方案。草稿和已签发的 Key 不变。")}>确认删除「{active}」</button>
          </> : <button type="button" className="ghost" onClick={() => setDeleting(active)}>删除「{active}」</button>)}
        </div> : <p role="alert">无法读取本机方案。仍可手动配置或复制方案。</p>}
        {saved && original && overwriting && canSave && profile && <div className="profile-replace">
          <p>原方案 · {describe(original.profile)}</p>
          <p>将用上方草稿更新「{source}」。已签发的 Key 和限额保持不变。</p>
          <button type="button" onClick={() => setOverwriting(false)}>取消更新</button>{" "}
          <button type="button" onClick={() => update(saved.map(item => item === original ? {name:source, profile} : item),
            "已更新本机方案。以后选择时生效。", source)}>确认更新方案</button>
        </div>}
        {message && <p role="status">{message}</p>}
        <div className="actions">
          <CopyBtn text={canSave ? JSON.stringify(profile, null, 2) : null} label="复制方案 JSON"/>
          <button type="button" className="ghost" onClick={() => open("import")}>导入方案</button>
        </div>
      </div>}
    </div>}
  </fieldset>;
}
