import { useEffect, useRef, useState } from "react";
import { fetchJson, postJson } from "./api";
import { keyLifetime } from "./client-access";
import { recommendationIssue } from "./AppModelAdvice";
import { sourceName } from "./SourcePicker";
import "./ClientControl.css";

type Action = "add" | "remove" | "conflict";
type Option = {
  action: "repair" | "undo" | "refresh"; model: string; provider: string;
  kind: "free_tier" | "subscription"; fingerprint: string;
};
type Recovery = {
  base: string; block: string | null; current_available: boolean;
  undo_blocked: boolean; options: Option[]; refresh?: Option;
};
type Review = {
  recovery?: Recovery;
  revision: number; free_only: boolean; expires_at: number | null;
  preview: { action: Action; fingerprint: string; path: string; base: string; model: string; provider: string; new_file: boolean };
};

export function MagpieSetup({ id, secret, preferred, onBusy, onReview, onInstalled, onObserve, onChanged }: {
  onObserve?: () => void; onChanged?: (model: string) => void;
  id: string; secret?: string; preferred?: string; onBusy?: (value: boolean) => void; onReview?: (value: boolean) => void; onInstalled?: (value: boolean) => void;
}) {
  const lock = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  const [review, set] = useState<Review>();
  const [mode, choose] = useState<"status" | "change" | "remove">("status");
  const [selected, select] = useState(0);
  const [updated, setUpdated] = useState(false);
  const setReview = (next?: Review) => { set(next); onReview?.(!!next); };
  const [busy, setBusy] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [note, setNote] = useState("");
  const path = "/admin/client-connections/" + encodeURIComponent(id) + "/magpie";
  const preview = review?.preview;
  const add = preview?.action === "add";
  const recovery = preview?.action === "remove" && (!secret ||
    (!installed && review?.recovery?.block && !review.recovery.refresh)) ? review?.recovery : undefined;
  const option = recovery?.options[selected];
  const refresh = secret && !installed ? review?.recovery?.refresh : undefined;
  useEffect(() => {
    if (review) {
      returning.current = true;
      panel.current?.focus();
    } else if (returning.current) {
      returning.current = false;
      opener.current?.focus();
    }
  }, [review, mode]);

  async function run(confirm: boolean, change?: Option) {
    if (lock.current) return;
    lock.current = true;
    setNote(""); setBusy(true); onBusy?.(true);
    try {
      if (!confirm) {
        const query=secret&&!installed&&preferred?"?model="+encodeURIComponent(preferred):"";
        const next = await fetchJson<Review>(path+query, { cache: "no-store", signal: AbortSignal.timeout(8000) });
        if (next.preview.action === "conflict") {
          setNote("同名来源已被修改或无法确认归属。请在 Magpie 中核对，已停止自动修改。");
        } else if (next.preview.action === "add" && !secret) {
          setNote("没有找到此连接写入的来源。自动填写仅在领取新 Key 时可用。");
        } else {
          select(0);
          const r = next.recovery;
          choose(r?.options.length && (!r.current_available || r.base !== next.preview.base) ? "change" : "status");
          setReview(next);
        }
      } else if (change && review) {
        await postJson(path, { action: change.action, fingerprint: change.fingerprint,
          expected_revision: review.revision, model: change.model,
          secret: change.action === "refresh" ? secret : undefined }, AbortSignal.timeout(12000));
        if (change.action === "refresh") {
          setInstalled(true); onInstalled?.(true); onChanged?.(change.model);
          setReview(undefined);
          setNote("已更新 Magpie 凭据 · " + change.model + "。请重新打开 Magpie，发一条消息核对回复。");
          return;
        }
        setUpdated(true);
        onChanged?.(change.model);
        setReview(undefined);
        setNote((change.action === "undo" ? "已恢复上次模型" : "已更新 Magpie") + " · " + change.model +
          "。重新打开 Magpie，发一条消息核对回复。");
      } else if (review && preview) {
        await postJson(path, { action: preview.action, fingerprint: preview.fingerprint, expected_revision: review.revision,
          secret: add ? secret : undefined, model: add ? preferred : undefined }, AbortSignal.timeout(12000));
        setUpdated(false); setInstalled(add); onInstalled?.(add);
        setNote(add ? "已写入 Magpie。重新打开后，选用 Aubridge " + preview.provider.slice(9) + " 发送一条消息。" :
          "已撤销 Magpie 接入。应用授权状态保持不变，可在连接中单独停用。");
        setReview(undefined);
      }
    } catch (e) {
      setReview(undefined);
      setNote(e instanceof Error && e.message === "magpie-preview-changed" ? "配置或凭据已变化。请重新预览，核对后再操作。" :
        confirm ? "未收到写入结果。请先重新检查 Magpie 配置，确认现状后再操作。" :
        "无法确认配置。请检查文件格式和读写权限，退出 Magpie 后重新预览，或手动填写。");
    } finally { lock.current = false; setBusy(false); onBusy?.(false); }
  }
  return <div className="magpie-setup">
    {!review && secret && !installed && <small className="control-note">Key 仅在本次签发时可复制。也可直接填写到 Magpie。</small>}
    {!review && <button type="button" ref={opener} className={secret && !installed ? "button-primary" : "ghost"} disabled={busy} onClick={() => void run(false)}>
      {busy ? "读取中…" : installed ? "预览撤销" : secret ? "一键接入 Magpie" : updated ? "重新检查或撤回更改" : "检查并修复 Magpie"}
    </button>}
    {refresh && preview && review?.recovery && mode !== "remove" ? <section ref={panel} tabIndex={-1} aria-label="Magpie 凭据更新预览" className="control-card magpie-recovery">
      <strong>将新 Key 填回 Magpie</strong>
      <span>仅更新 Aubridge {preview.provider.slice(9)}。用量上限和其他来源保持不变。</span>
      <code>{preview.model === refresh.model ? preview.model : preview.model + " → " + refresh.model} · {review.recovery.base}</code>
      {preview.base !== review.recovery.base && <span>旧地址 {preview.base} 也会更新。</span>}
      <div className="recovery-terms">{sourceName(refresh.provider)} · {refresh.kind === "subscription" ? "发送消息会使用已授权的订阅额度" : "免费来源优先"}。本次更新不发消息。</div>
      <span>请先退出 Magpie。新 Key 将以明文写入 <code>{preview.path}</code>，可能随备份或同步保存。</span>
      <div className="actions">
        <button type="button" disabled={busy} className="button-primary" onClick={() => void run(true,refresh)}>确认更新 Magpie 凭据</button>
        <button type="button" disabled={busy} className="ghost" onClick={() => setReview(undefined)}>取消预览</button>
        <button type="button" disabled={busy} className="ghost" onClick={() => choose("remove")}>移除接入…</button>
      </div>
    </section> : review && preview && recovery && mode !== "remove" ? <section ref={panel} tabIndex={-1} aria-label="Magpie 连接检查" className="control-card magpie-recovery">
      <strong>{recovery.block ? "暂时无法修复" : !recovery.current_available ? "原模型暂时不可用" :
        preview.base !== recovery.base ? "网关地址已变更" : "当前配置可尝试连接"}</strong>
      <div className="recovery-value"><small>当前模型</small><code>{preview.model}</code></div>
      {recovery.block && <span role="status">{recommendationIssue(recovery.block)}</span>}
      {recovery.base !== preview.base && <div className="recovery-value"><small>地址变更</small>
        <code>{preview.base} → {recovery.base}</code></div>}
      {mode === "change" && option && <>
        <label className="recovery-value"><small>{option.action === "undo" ? "恢复为" : "更新为"}</small>
          <select aria-label="准备使用的模型" disabled={busy} value={selected} onChange={e => select(Number(e.target.value))}>
            {recovery.options.map((c,i) => <option key={c.fingerprint} value={i}>{c.model}
              {c.action === "undo" ? " · 上次使用" : c.model === preview.model ? " · 仅更新地址" : i === 0 ? " · 推荐" : ""}</option>)}
          </select>
        </label>
        <div className="recovery-terms">预计优先使用 {sourceName(option.provider)} · {option.kind === "subscription" ?
          "发消息将使用已授权的订阅额度" : "免费来源优先"}。{review.free_only ? "仅限免费来源。" : "实际发送遵循原费用规则。"}</div>
        <span>请先退出 Magpie。保留原 Key、用量上限和其他来源。此次更改不会发送消息。</span>
      </>}
      {recovery.undo_blocked && <small>上次模型当前不可用，恢复后才能撤回切换。</small>}
      <details><summary>查看写入位置</summary><code>{preview.path}</code><br/>仅更新 Aubridge {preview.provider.slice(9)}。便携版请手动配置。</details>
      <div className="actions">
        {mode === "change" && option ? <button type="button" className="button-primary" disabled={busy} onClick={() => void run(true,option)}>
          {option.action === "undo" ? "确认恢复上次模型" : option.model === preview.model ? "确认更新地址" : "确认切换模型"}
        </button> : <>
          {recovery.options.some(c => c.action === "undo") && <button type="button" disabled={busy} onClick={() => {
            select(recovery.options.findIndex(c => c.action === "undo")); choose("change");
          }}>预览恢复上次模型</button>}
          {recovery.options.some(c => c.action === "repair") && <button type="button" disabled={busy} onClick={() => {
            select(recovery.options.findIndex(c => c.action === "repair")); choose("change");
          }}>预览切换模型</button>}
        </>}
        <button type="button" className="ghost" disabled={busy} onClick={() => setReview(undefined)}>取消预览</button>
        <button type="button" className="ghost" disabled={busy} onClick={() => choose("remove")}>移除接入…</button>
      </div>
    </section> : review && preview && <section ref={panel} tabIndex={-1} aria-label="Magpie 配置预览" className="control-card">
      <strong>{add ? "添加" : "移除"}来源 · Aubridge {preview.provider.slice(9)}</strong>
      <code>{preview.base} · {preview.model}</code>
      <span>{preview.new_file ? "新建" : "更新"} <code>{preview.path}</code></span>
      {add ? <span>{review.free_only ? "仅免费来源" : "遵循全局费用规则"} · {keyLifetime(review.expires_at)}。仅展示此模型，Key 仍按应用授权范围生效。</span>
        : <span>只移除这一个来源。其他来源和应用 Key 的有效性保持不变。{secret && "如要更新旧 Key，请先移除，再点一次接入。"}</span>}
      <span>请先退出 Magpie。{add && "应用 Key 将以明文保存在上述文件中，可能随 Magpie 备份或同步。"}请核对配置位置，便携版请手动配置。</span>
      <div className="actions">
        <button type="button" disabled={busy} className={add ? "button-primary" : "button-danger"} onClick={() => void run(true)}>{add ? "确认写入 Magpie" : "确认撤销 Magpie 接入"}</button>
        <button type="button" disabled={busy} className="ghost" onClick={() => setReview(undefined)}>取消预览</button>
      </div>
    </section>}
    {note && <p role="status">{note}</p>}
    {!review && updated && onObserve && <button type="button" className="ghost" disabled={busy} onClick={onObserve}>等待新回执</button>}
  </div>;
}
