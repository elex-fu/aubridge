import { useCallback, useEffect, useRef, useState } from "react";
import { CostIntent, CostSettings, HealthProvider, fetchJson, postJson } from "./api";

async function awaitCost<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let cancel: (() => void) | undefined;
  try {
    const value = await Promise.race([promise, new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
    })]);
    signal.throwIfAborted();
    return value;
  } finally { if (cancel) signal.removeEventListener("abort", cancel); }
}

export function CostIntentPanel({ providers, onSaved, onBusyChange, editing = false }: { editing?: boolean; providers: HealthProvider[]; onSaved: () => void; onBusyChange?: (busy: boolean) => void }) {
  const [open,setOpen] = useState(false);
  const [settings, setSettings] = useState<CostSettings | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [editorBusy, setEditorBusy] = useState(false);
  const [observedProviders, setObservedProviders] = useState<{ base: HealthProvider[]; value: HealthProvider[] } | null>(null);
  const currentProviders = observedProviders?.base === providers ? observedProviders.value : providers;
  const reportBusy = useCallback((busy: boolean) => { setEditorBusy(busy); onBusyChange?.(busy); }, [onBusyChange]);
  useEffect(() => {
    let active = true;
    const request = new AbortController();
    const timer = window.setTimeout(() => request.abort(), 8000);
    setError(false); setSettings(null);
    awaitCost(fetchJson<CostSettings>("/admin/settings", { signal: request.signal, cache: "no-store" }), request.signal)
      .then(value => { if (active) setSettings(value); })
      .catch(() => { if (active) setError(true); })
      .finally(() => window.clearTimeout(timer));
    return () => { active = false; window.clearTimeout(timer); request.abort(); };
  }, [revision]);
  const key = JSON.stringify([settings?.cost_intent, settings?.subscription_authorizations, settings?.cost_policy_issue, currentProviders.map(provider => [provider.id, provider.source_health?.cost.connection_identity])]);
  const expanded = editing || open || !settings?.cost_intent || settings.cost_policy_issue || error;
  return <section className="panel source-cost" aria-labelledby="cost-intent-title">
    <div className="panel-heading"><h3 id="cost-intent-title">费用范围</h3>
      {!expanded && <span>{settings?.cost_intent === "confirmed_free_only" ? "只用确认免费" :
        "免费优先 · 已授权 " + (settings?.subscription_authorizations?.length ?? 0) + " 个订阅来源"}</span>}
      <div className="actions">
        {expanded && <button className="ghost" disabled={editorBusy} onClick={() => setRevision(value => value + 1)}>重新读取费用选择</button>}
        {!editing && !!settings?.cost_intent && !settings.cost_policy_issue && !error &&
          <button className="ghost" disabled={editorBusy} aria-expanded={open} onClick={()=>setOpen(!open)}>{open ? "取消修改" : "更改全局费用范围"}</button>}
      </div>
    </div>
    {error ? <p role="alert">费用选择暂不可读取，请重新读取后继续。</p> : !settings ? <p role="status">正在读取费用选择…</p> :
      expanded && <CostIntentEditor key={key} onBusyChange={reportBusy} settings={settings} providers={currentProviders}
        onReconciled={(nextSettings, nextProviders) => { setSettings(nextSettings); setObservedProviders({ base: providers, value: nextProviders }); }}
        onSaved={() => { setOpen(false); setRevision(value => value + 1); onSaved(); }} />}
  </section>;
}

export function CostIntentEditor({ settings, providers, onSaved, onReconciled, compact = false, disabled = false, onBusyChange, activeConnections }: {
  settings: CostSettings; providers: HealthProvider[]; onSaved: () => void; compact?: boolean; disabled?: boolean; onBusyChange?: (busy: boolean) => void;
  onReconciled?: (settings: CostSettings, providers: HealthProvider[]) => void;
  activeConnections?: number | null;
}) {
  const [observed, setObserved] = useState<{ settings: CostSettings; providers: HealthProvider[]; baseSettings: CostSettings; baseProviders: HealthProvider[] } | null>(null);
  const current = observed?.baseSettings === settings && observed.baseProviders === providers ? observed : { settings, providers };
  const [intent, setIntent] = useState<CostIntent | "">(settings.cost_intent || "");
  const eligible = current.providers.filter(provider => provider.source_health?.cost.subscription_eligible);
  const [authorized, setAuthorized] = useState<string[]>(() => eligible.filter(provider => (settings.subscription_authorizations || []).some(auth =>
    auth.provider === provider.id && auth.connection_identity === provider.source_health?.cost.connection_identity,
  )).map(provider => provider.id));
  const identities = useRef(new Map(eligible.map(provider => [provider.id, provider.source_health!.cost.connection_identity])));
  const isAuthorized = (provider: HealthProvider) => authorized.includes(provider.id) &&
    identities.current.get(provider.id) === provider.source_health?.cost.connection_identity;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [reconciled, setReconciled] = useState(false);
  const [reading, setReading] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => { const request = pending.current; pending.current = null; request?.abort(); }, []);
  useEffect(() => { onBusyChange?.(busy || unknown); return () => onBusyChange?.(false); }, [busy, unknown, onBusyChange]);
  const save = async () => {
    if (!intent || disabled || pending.current || unknown) return;
    const request = new AbortController(); pending.current = request;
    const timer = window.setTimeout(() => request.abort(), 12000);
    setBusy(true); setError(""); setSaved(false); setReconciled(false);
    const subscription_authorizations = eligible.filter(isAuthorized).map(provider => ({
      provider: provider.id, basis: provider.source_health?.cost.subscription_billing_notice === "kimi_vendor_extra_usage" ? "user_declared" : "personal_channel", connection_identity: provider.source_health!.cost.connection_identity,
    }));
    let acknowledged = false;
    try {
      await awaitCost(postJson("/admin/settings", { cost_intent: intent, subscription_authorizations }, request.signal), request.signal);
      if (pending.current === request) { setSaved(true); acknowledged = true; }
    } catch {
      if (pending.current === request) {
        setUnknown(true); setError("未能确认费用选择的保存结果，更改可能已生效。请先重新核对当前设置，避免重复提交。");
      }
    } finally {
      window.clearTimeout(timer);
      if (pending.current === request) { pending.current = null; setBusy(false); }
    }
    if (acknowledged) onSaved();
  };
  const reconcile = async () => {
    if (disabled || pending.current) return;
    const request = new AbortController(); pending.current = request;
    const timer = window.setTimeout(() => request.abort(), 8000);
    setBusy(true); setReading(true); setError(""); setSaved(false);
    let refreshed: { settings: CostSettings; providers: HealthProvider[] } | null = null;
    try {
      const [nextSettings, nextSources] = await awaitCost(Promise.all([
        fetchJson<CostSettings>("/admin/settings", { signal: request.signal, cache: "no-store" }),
        fetchJson<{ providers: HealthProvider[] }>("/admin/providers?sample=0", { signal: request.signal, cache: "no-store" }),
      ]), request.signal);
      if (pending.current !== request) return;
      if (![null, "confirmed_free_only", "free_then_subscription"].includes(nextSettings.cost_intent) ||
          !Array.isArray(nextSettings.subscription_authorizations) || !Array.isArray(nextSources.providers)) throw new Error();
      const nextEligible = nextSources.providers.filter(provider => provider.source_health?.cost.subscription_eligible);
      identities.current = new Map(nextEligible.map(provider => [provider.id, provider.source_health!.cost.connection_identity]));
      setAuthorized(nextEligible.filter(provider => nextSettings.subscription_authorizations.some(auth =>
        auth.provider === provider.id && auth.connection_identity === provider.source_health!.cost.connection_identity,
      )).map(provider => provider.id));
      setIntent(nextSettings.cost_intent || "");
      setObserved({ settings: nextSettings, providers: nextSources.providers, baseSettings: settings, baseProviders: providers });
      setUnknown(false); setReconciled(true); refreshed = { settings: nextSettings, providers: nextSources.providers };
    } catch {
      if (pending.current === request) setError("当前费用选择暂不可读取。上次保存结果仍未确认，请重新核对后再修改。");
    } finally {
      window.clearTimeout(timer);
      if (pending.current === request) { pending.current = null; setReading(false); setBusy(false); }
    }
    if (refreshed) onReconciled?.(refreshed.settings, refreshed.providers);
  };
  const count = activeConnections === undefined ? current.settings.active_client_connections : activeConnections;
  return <div className={compact ? "cost-intent compact" : "cost-intent"}>
    {current.settings.cost_policy_issue ? <p className="alert error" role="alert">费用配置读取异常，自动推理已停止。请核对并修正原配置；损坏文档不会被自动覆盖。重新读取后明确选择费用范围。</p> :
      <p className="muted" role="status">{current.settings.cost_intent === "confirmed_free_only" ? "当前：只用确认免费" : current.settings.cost_intent === "free_then_subscription" ? "当前：免费优先，可用我的订阅" : "尚未选择费用范围。使用应用专属凭据发送消息前，请先在此保存选择。旧安装的兼容接入沿用原路由。"}</p>}
    <fieldset disabled={busy || disabled || unknown}>
      <legend>选择自动推理的费用范围</legend>
      <label><input type="radio" name={compact ? "first-cost-intent" : "source-cost-intent"} checked={intent === "confirmed_free_only"} onChange={() => { setIntent("confirmed_free_only"); setSaved(false); }} />只用确认免费</label>
      <label><input type="radio" name={compact ? "first-cost-intent" : "source-cost-intent"} checked={intent === "free_then_subscription"} onChange={() => { setIntent("free_then_subscription"); setSaved(false); }} />免费优先，可用我的订阅</label>
    </fieldset>
    <p className="muted">{count == null
      ? "全局选择适用于所有已授权应用。当前无法确认连接数量。"
      : `全局选择适用于 ${count} 个已授权应用。`}</p>
    {!compact && <p className="muted">确认免费须有新鲜的可信价格依据，手填免费标签与未知价格均不算。保存仅授权下面勾选的专属个人订阅通道，不会自动使用普通按量 API。</p>}
    {intent === "free_then_subscription" && <div className="subscription-authorizations">
      {eligible.map(provider => <div key={provider.id}><label><input type="checkbox" disabled={busy || disabled || unknown} checked={isAuthorized(provider)} onChange={event => {
        identities.current.set(provider.id, provider.source_health!.cost.connection_identity);
        setAuthorized(current => event.target.checked ? [...new Set([...current, provider.id])] : current.filter(id => id !== provider.id)); setSaved(false);
      }} />{provider.source_health?.cost.subscription_billing_notice === "kimi_vendor_extra_usage" ? "我已购买此个人订阅，允许使用" : "允许使用我的专属订阅通道"} · {provider.id}{provider.paused ? "（已暂停，不会自动恢复）" : ""}</label>
        {provider.source_health?.cost.subscription_billing_notice === "kimi_vendor_extra_usage" && <p className="muted">若你在 Kimi 厂商侧开启额外用量，套餐耗尽可能自动扣额外余额；此选择不保证仅使用套餐内额度。</p>}
      </div>)}
      {!eligible.length && <p className="muted">尚未发现可授权的专属个人订阅通道，普通 API 不会自动作为订阅使用。</p>}
      {eligible.length > 0 && !eligible.some(isAuthorized) && <p className="muted">尚未授权订阅；保存后仍只能尝试符合免费依据的模型。</p>}
    </div>}
    {compact && <p className="muted">未知价格不算确认免费；普通按量 API 不会自动当作订阅。</p>}
    {error && <p className="alert error" role="alert">{error}</p>}
    {reconciled && <p role="status">已重新核对当前费用选择，表单已更新为本机实际设置。上次请求没有重复提交。</p>}
    {saved && <p role="status">费用选择已保存，后续自动推理按此范围筛选；不会自动恢复已暂停的来源。</p>}
    {unknown && <button className="button-primary" disabled={busy || disabled} onClick={() => void reconcile()}>{reading ? "正在核对…" : "重新核对费用选择"}</button>}
    <button className="button-primary" disabled={busy || disabled || !intent || unknown} onClick={() => void save()}>{busy && !reading ? "保存中…" : "保存费用选择"}</button>
  </div>;
}
