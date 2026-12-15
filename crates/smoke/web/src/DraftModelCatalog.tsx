import { useState } from "react";
import { postJson, readableActionError, type AddProviderInput, type ProviderModelCatalog } from "./api";

interface Props {
  base: string;
  protocol: AddProviderInput["protocol"];
  credential: string;
  confirmed: boolean;
  disabled: boolean;
  models: string;
  onSelect: (value: string) => void;
}

export function DraftModelCatalog({ base, protocol, credential, confirmed, disabled, models, onSelect }: Props) {
  const [catalog, setCatalog] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  if (protocol === "anthropic") return null;

  async function load() {
    if (!base || disabled || busy) return;
    setBusy(true);
    setError("");
    setCatalog(null);
    try {
      const result = await postJson<ProviderModelCatalog>("/admin/model-catalog/preview",
        { base, protocol, key: credential, confirm_app_key: confirmed });
      setCatalog(result.models);
    } catch (cause) {
      setError(readableActionError(cause));
    } finally {
      setBusy(false);
    }
  }

  const selected = models.split(",").map(model => model.trim()).filter(Boolean);
  const matching = catalog?.filter(model => model.toLowerCase().includes(search.trim().toLowerCase())) ?? [];
  return <section aria-label="从上游读取模型目录">
    <button type="button" disabled={!base || disabled || busy} onClick={() => void load()}>{busy ? "正在读取目录…" : "读取模型目录"}</button>
    {base && <p className="muted">仅读取 <code>{base.replace(/\/+$/, "")}/models</code>{credential ? "，该地址会收到填写的 Key。" : "。"} 此操作不会发送聊天消息。</p>}
    {error && <p role="alert">{error}。可重试或手动填写模型 ID。</p>}
    {catalog !== null && <div>
      <p role="status">{catalog.length ? `目录包含 ${catalog.length} 个模型，勾选要添加的模型。` : "目录为空，可手动填写模型 ID。"}</p>
      {catalog.length > 12 && <label className="field">搜索目录模型<input type="search" value={search} onChange={event => setSearch(event.target.value)} /></label>}
      <div className="draft-model-options">{matching.slice(0, 40).map(model => <label key={model}>
        <input type="checkbox" checked={selected.includes(model)} disabled={disabled} onChange={event =>
          onSelect((event.target.checked ? [...selected, model] : selected.filter(value => value !== model)).join(", "))} />{model}
      </label>)}</div>
      {matching.length > 40 && <p>显示前 40 项，可搜索完整目录。</p>}
      {catalog.length > 0 && !matching.length && <p>没有匹配的模型。</p>}
    </div>}
  </section>;
}
