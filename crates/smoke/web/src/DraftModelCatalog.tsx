import { useState } from "react";
import { postJson, readableActionError, type AddProviderInput, type ProviderModelCatalog } from "./api";
import { matchHint, modelUseHint, rankModels } from "./modelIdentity";

interface Props {
  base: string;
  protocol: AddProviderInput["protocol"];
  credential: string;
  confirmed: boolean;
  disabled: boolean;
  models: string;
  onSelect: (value: string) => void;
}

function catalogEndpoint(base: string, protocol: Props["protocol"]) {
  const root = base.replace(/\/+$/, "");
  return root + (protocol === "anthropic" && /^https?:\/\/[^/]+$/i.test(root) ? "/v1/models" : "/models");
}

export function DraftModelCatalog({ base, protocol, credential, confirmed, disabled, models, onSelect }: Props) {
  const [catalog, setCatalog] = useState<ProviderModelCatalog | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(40);
  const [onlySelected, setOnlySelected] = useState(false);

  async function load() {
    if (!base || disabled || busy) return;
    setBusy(true);
    setError("");
    setCatalog(null);
    setLimit(40);
    setOnlySelected(false);
    try {
      setCatalog(await postJson<ProviderModelCatalog>("/admin/model-catalog/preview",
        { base, protocol, key: credential, confirm_app_key: confirmed, include_names: true }));
    } catch (cause) {
      setError(readableActionError(cause));
    } finally {
      setBusy(false);
    }
  }

  const selected = new Set(models.split(",").map(model => model.trim()).filter(Boolean));
  const listed = catalog?.models ?? [];
  const checked = listed.filter(id => selected.has(id));
  const review = [...selected].filter(id => modelUseHint(id));
  const nameOf = (id: string) => typeof catalog?.names?.[id] === "string" ? catalog.names[id] : undefined;
  const matches = rankModels(onlySelected ? checked : listed, search, nameOf);
  return <section className="draft-directory" aria-label="从上游读取模型目录">
    <button type="button" disabled={!base || disabled || busy} onClick={() => void load()}>{busy ? "正在读取目录…" : "读取模型目录"}</button>
    {base && <p className="muted">只读 <code>{catalogEndpoint(base, protocol)}</code>{credential ? "，该地址会收到填写的 Key。" : "。"} 不发送聊天消息。</p>}
    {!!review.length && <p role="status" className="model-use">按名称判断，{review.length} 个已填 ID 可能用于向量或重排。用来聊天前请先核对厂商说明。</p>}
    {error && <p role="alert">{error}。可重试或手动填写模型 ID。</p>}
    {catalog && (!listed.length ? <p role="status">目录为空，可手动填写模型 ID。</p> : <div className="draft-results">
      <div className="model-search-bar">
        <input type="search" aria-label="搜索目录模型" placeholder="搜索模型名或 ID" value={search}
          onChange={event => {setSearch(event.target.value); setLimit(40);}} />
        <button type="button" className="ghost" aria-pressed={onlySelected}
          onClick={() => {setOnlySelected(!onlySelected); setLimit(40); setSearch("");}}>{onlySelected ? "查看全部" : "只看已选"} · {checked.length}</button>
      </div>
      <p role="status" className="muted">匹配 {matches.length} / {listed.length} 个模型　{matchHint(matches)}</p>
      <div className="draft-model-options">{matches.slice(0, limit).map(({id}) => <label key={id}>
        <input type="checkbox" aria-label={id} checked={selected.has(id)} disabled={disabled} onChange={event => {
          if (event.target.checked) selected.add(id); else selected.delete(id);
          onSelect([...selected].join(", "));
        }} /><span>{nameOf(id) && <strong>{nameOf(id)}</strong>}<bdi>{id}</bdi>
          {modelUseHint(id) && <small className="model-use">{modelUseHint(id)}，请核对聊天支持。</small>}</span>
      </label>)}</div>
      {matches.length > limit && <button type="button" className="ghost" onClick={() => setLimit(limit + 40)}>显示更多模型</button>}
      {!matches.length && <p>{onlySelected && !checked.length ? "当前目录还没有选中项。" : "没有匹配的模型。请核对来源、版本或清空搜索。"}</p>}
    </div>)}
  </section>;
}
