import { useState } from "react";
import type { OpenRouterKeyStatus, ProvidersPage, ProviderSourceRow } from "./api";
import { fmtTime } from "./format";

export function openRouterKeyExpiry(at: number | null | undefined, now = Date.now() / 1000) {
  if (at == null || !Number.isFinite(at) || at <= 0) return null;
  if (at <= now) return "expired";
  return at - now <= 7 * 86400 ? "soon" : "valid";
}

const formatCount = (value: number) => value.toLocaleString("zh-CN");
const formatUsd = (value: number) => "$" + value.toLocaleString("zh-CN", { maximumSignificantDigits: 12 });

export function OpenRouterKeyFacts({ status, onRead }: {
  status?: OpenRouterKeyStatus | null;
  onRead: () => Promise<void>;
}) {
  const [reading, setReading] = useState(false);
  const [failed, setFailed] = useState(false);
  const budget = status?.budget;
  const expiry = openRouterKeyExpiry(budget?.expires_at);
  const daily = budget?.free_model_daily_requests;
  const sampleLabel = status?.stale ? "上次读数" : "厂商报告";
  return <section className="source-status" aria-label="OpenRouter Key 与额度">
    <div className="panel-heading"><h4>OpenRouter Key 与额度</h4>
      <button className="ghost" disabled={reading} onClick={async () => {
        setReading(true);
        setFailed(false);
        try { await onRead(); } catch { setFailed(true); }
        finally { setReading(false); }
      }}>{reading ? "读取中…" : "读取当前 Key 信息"}</button>
    </div>
    <p className="muted">只查询当前 Key 的厂商记录，不发送模型消息。</p>
    {failed && <p role="alert">无法从 Aubridge 读取 Key 状态，请重试。</p>}
    {status?.issue === "authentication" ? <p role="status" className="alert">OpenRouter 拒绝了当前 Key 的查询，请核对连接与凭据。</p> :
      status?.issue ? <p role="status" className="alert">OpenRouter Key 信息暂不可读取。</p> : null}
    {status?.observed_at ? <p className="muted">上次成功读取 {fmtTime(status.observed_at)}{status.stale ? " · 读数已旧" : ""}</p> :
      <p className="muted">尚无厂商读数。</p>}
    {status?.issue && <p className="muted">最近尝试 {fmtTime(status.checked_at)}</p>}
    {budget && <>
      {expiry === "expired" ? <p className="alert">OpenRouter Key 已于 {fmtTime(budget.expires_at)} 到期，依据{sampleLabel}。</p> :
        expiry === "soon" ? <p className="alert">OpenRouter Key 将在 7 天内到期（{fmtTime(budget.expires_at)}），依据{sampleLabel}。</p> :
        expiry ? <p>OpenRouter Key 有效至 {fmtTime(budget.expires_at)}，依据{sampleLabel}。</p> :
        <p>厂商未返回 Key 到期时间。</p>}
      <dl className="source-fact-grid">
        <div><dt>每日免费模型请求</dt>
          <dd>{daily ? `剩余 ${formatCount(daily.remaining)} / ${formatCount(daily.limit)} 次` : "厂商未返回次数"}</dd>
        </div>
        <div><dt>这份 Key 的厂商预算（USD）</dt>
          <dd>{budget.limit == null ? "厂商未返回预算上限" :
            `剩余 ${budget.limit_remaining == null ? "未知" : formatUsd(budget.limit_remaining)} · 上限 ${formatUsd(budget.limit)}`}</dd>
        </div>
      </dl>
    </>}
  </section>;
}

export function OpenRouterFreeEvidence({ provider, catalog, refreshing, onRefresh }: {
  provider: ProviderSourceRow;
  catalog?: ProvidersPage["openrouter_catalog"];
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const verified = catalog?.fetched_at && !catalog.stale && !catalog.issue && !refreshing
    ? provider.source_health?.cost.confirmed_free_models ?? [] : [];
  return <section className="source-status" aria-label="OpenRouter 免费价格依据">
    <div className="panel-heading"><h4>OpenRouter 免费价格依据</h4>
      <button className="ghost" disabled={refreshing} onClick={onRefresh}>{refreshing ? "刷新中…" : "刷新免费模型目录"}</button>
    </div>
    <p>核对官方目录里的免费文本模型。刷新公开目录无需 Key。</p>
    <p role="status">{refreshing ? "正在核对官方免费价格…" :
      catalog?.issue ? "当前无法确认免费价格。请重新刷新官方目录。" :
      catalog?.fetched_at && catalog.stale ? "免费价格依据已过期。" :
      verified.length ? `已确认 ${verified.length} 个免费文本模型。` :
      catalog?.fetched_at ? "当前目录没有符合 Aubridge 免费规则的模型。" : "目前没有可确认的免费模型目录。"}</p>
    {catalog?.fetched_at && <p className="muted">上次读取 {fmtTime(catalog.fetched_at)}
      {!!verified.length && catalog.expires_at && ` · 依据有效至 ${fmtTime(catalog.expires_at)}`}
    </p>}
    {!!verified.length && <details><summary>查看已确认的模型</summary>
      <ul className="model-list">{verified.map(model => <li key={model}><code>{model}</code></li>)}</ul>
    </details>}
  </section>;
}
