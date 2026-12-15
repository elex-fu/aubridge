import { useState } from "react";
import { fetchJson, postJson } from "./api";
import { keyLifetime } from "./client-access";
import "./ClientControl.css";

type Action = "add" | "remove" | "conflict";
type Review = {
  revision: number; free_only: boolean; expires_at: number | null;
  preview: { action: Action; fingerprint: string; path: string; base: string; model: string; provider: string; new_file: boolean };
};

export function MagpieSetup({ id, secret, onBusy, onReview, onInstalled }: {
  id: string; secret?: string; onBusy?: (value: boolean) => void; onReview?: (value: boolean) => void; onInstalled?: (value: boolean) => void;
}) {
  const [review, set] = useState<Review>();
  const setReview = (next?: Review) => { set(next); onReview?.(!!next); };
  const [busy, setBusy] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [note, setNote] = useState("");
  const path = "/admin/client-connections/" + encodeURIComponent(id) + "/magpie";
  const preview = review?.preview;
  const add = preview?.action === "add";
  async function run(confirm: boolean) {
    if (busy) return;
    setNote(""); setBusy(true); onBusy?.(true);
    try {
      if (!confirm) {
        const next = await fetchJson<Review>(path, { cache: "no-store", signal: AbortSignal.timeout(8000) });
        if (next.preview.action === "conflict") {
          setNote("同名来源已被修改或无法确认归属。请在 Magpie 中核对，已停止自动修改。");
        } else if (next.preview.action === "add" && !secret) {
          setNote("没有找到此连接写入的来源。自动填写仅在领取新 Key 时可用。");
        } else setReview(next);
      } else if (review && preview) {
        await postJson(path, { action: preview.action, fingerprint: preview.fingerprint, expected_revision: review.revision,
          secret: add ? secret : undefined }, AbortSignal.timeout(12000));
        setInstalled(add); onInstalled?.(add);
        setNote(add ? "已写入 Magpie。重新打开后，选用 Aubridge " + preview.provider.slice(9) + " 发送一条消息。" :
          "已撤销 Magpie 接入。应用 Key 仍然有效，可在连接中单独停用。");
        setReview(undefined);
      }
    } catch (e) {
      setReview(undefined);
      setNote(e instanceof Error && e.message === "magpie-preview-changed" ? "配置或凭据已变化。请重新预览，核对后再操作。" :
        "无法确认配置。请检查文件格式和读写权限，退出 Magpie 后重新预览，或手动填写。");
    } finally { setBusy(false); onBusy?.(false); }
  }
  return <div className="magpie-setup">
    {!review && secret && !installed && <small className="control-note">Key 仅在本次签发时可复制。也可直接填写到 Magpie。</small>}
    {!review && <button type="button" className={secret && !installed ? "button-primary" : "ghost"} disabled={busy} onClick={() => void run(false)}>
      {busy ? "读取中…" : installed ? "预览撤销" : secret ? "一键接入 Magpie" : "检查或撤销 Magpie 接入"}
    </button>}
    {review && preview && <section aria-label="Magpie 配置预览" className="control-card">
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
  </div>;
}
