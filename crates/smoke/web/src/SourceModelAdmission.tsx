import { useState } from "react";
import type { ProviderSourceRow } from "./api";
import { fmtRouteReason } from "./format";

export function SourceModelAdmission({ provider, onCost, onOtherSource, onRouting }: {
  provider: ProviderSourceRow; onCost: () => void; onOtherSource: () => void; onRouting: () => void;
}) {
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(8);
  const cost = provider.source_health?.cost;
  const routes = new Map((provider.routing_status ?? []).map(row => [row.model, row.status]));
  const models = (provider.models ?? []).map(model => {
    const fee = cost?.model_admission?.[model];
    const routing = routes.get(model);
    const reasons: string[] = [];
    if (!fee) reasons.push("费用状态未读取");
    else if (fee !== "allowed") {
      if (fee === "cost-subscription-not-authorized" && !cost?.subscription_eligible) reasons.push("缺少确认免费依据，此来源也不符合个人订阅通道条件");
      else reasons.push(fmtRouteReason(fee));
    }
    if (!routing) reasons.push("路由状态未读取");
    else if (routing !== "eligible") reasons.push(fmtRouteReason(routing));
    return { model, reasons, fee, routing };
  });
  const filtered = models.filter(row => row.model.toLowerCase().includes(search.trim().toLowerCase()));
  const eligible = models.filter(row => !row.reasons.length).length;
  const unknown = models.filter(row => !row.fee || !row.routing).length;
  const priceEvidence = provider.source === "preset" && ["zhipu", "openrouter"].includes(provider.id);
  const id = "admission-" + provider.id;
  return <section aria-labelledby={id}>
    <h3 className="section-label" id={id} tabIndex={-1}>全局费用范围内的来源模型</h3>
    <p>{cost?.intent === "confirmed_free_only" ? "只用确认免费" : cost?.intent === "free_then_subscription" ? "免费优先，可用已授权订阅" : cost?.intent === null ? "尚未选择费用范围" : "费用范围未读取"} · {eligible} / {models.length} 个模型符合当前费用与来源路由条件。{unknown > 0 && `其中 ${unknown} 个模型的信息尚不完整。`}</p>
    <p className="muted">这里按全局规则检查基础文本请求。若某个应用仅限免费、限定了模型或已用完次数，它能使用的范围会更小。可在该应用的连接详情核对。</p>
    {models.length > 8 && <label className="field">查找此来源的模型<input type="search" value={search} onChange={event => {setSearch(event.target.value); setLimit(8);}} /></label>}
    {filtered.length ? <ul className="catalog-list" aria-label="逐模型准入">
      {filtered.slice(0, limit).map(row => <li key={row.model}><strong>{row.model}</strong> · {row.reasons.length ? row.reasons.join(" · ") : "可尝试发消息"}</li>)}
    </ul> : <p>{models.length ? "没有匹配的模型。" : "此来源还没有配置模型。"}</p>}
    {filtered.length > limit && <button onClick={() => setLimit(current => current + 24)}>显示更多模型</button>}
    <div className="actions">
      {models.some(row => row.fee?.startsWith("cost-")) && <button onClick={onCost}>调整费用范围</button>}
      {priceEvidence && models.some(row => row.fee === "cost-unconfirmed-free" || row.fee === "cost-subscription-not-authorized") && <button onClick={() => document.getElementById("source-price-" + provider.id)?.focus()}>查看免费价格依据</button>}
      {!priceEvidence && !cost?.subscription_eligible && models.some(row => row.fee === "cost-subscription-not-authorized" || row.fee === "cost-unconfirmed-free") && <button onClick={onOtherSource}>选择其他来源</button>}
      {models.some(row => row.routing === "missing-credential") && provider.store_key && <button onClick={() => document.getElementById("managed-source-key-" + provider.id)?.focus()}>{provider.key_source === "keychain_unavailable" ? "检查钥匙串" : "填写来源 Key"}</button>}
      {models.some(row => row.routing === "provider-paused" || row.routing === "provider-disabled") && <button onClick={onRouting}>查看来源开关</button>}
    </div>
  </section>;
}
