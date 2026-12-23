import { AliasEditor, BatchAliases, useAliases } from "./ModelAliases";
import { completedTask } from "./TaskStudy";
import { useMemo, useState, type ReactNode } from "react";
import type { ModelGroup, ModelFacts, ProviderSourceRow } from "./api";
import { CopyBtn } from "./CopyButton";
import { Dialog } from "./Dialog";
import { fmtRouteReason, fmtTime } from "./format";
import { matchHint, modelUseHint, rankModels } from "./modelIdentity";
import { sourceName } from "./SourcePicker";
import { SymbolIcon } from "./Symbol";
import "./ModelFinder.css";

type Source = {
  id: string; ready: boolean; status: string; listed?: boolean | null; facts?: ModelFacts;
};
type Entry = {
  id: string; sources: Source[]; name?: string; group?: ModelGroup;
  ready: boolean; conflict: boolean; missing: boolean; confirmed: boolean;
};

function indexModels(providers: ProviderSourceRow[], groups: ModelGroup[]) {
  const byId = new Map<string, Source[]>();
  const byGroup = new Map(groups.map(group => [group.name, group]));
  for (const provider of providers) {
    const status = new Map(provider.routing_status?.map(item => [item.model, item.status]));
    for (const id of new Set(provider.models)) {
      const sources = byId.get(id) ?? [];
      const listed = provider.model_availability?.[id];
      const reason = status.get(id);
      const blocked = provider.paused ? "来源已暂停" : provider.routing_disabled ? "未启用路由" :
        !provider.ready ? "来源未就绪" : listed === false ? "目录未列出" :
        reason && reason !== "eligible" ? fmtRouteReason(reason) : "";
      sources.push({ id: provider.id, ready: !blocked, status: blocked || "来源已就绪", listed, facts: provider.model_facts?.[id] });
      byId.set(id, sources);
    }
  }
  for (const name of byGroup.keys()) if (!byId.has(name)) byId.set(name, []);
  const entries = new Map<string, Entry>();
  for (const [id,sources] of byId) {
    const group = byGroup.get(id);
    const names = new Set(sources.map(s => s.facts?.name?.trim()).filter(Boolean));
    const conflict = names.size > 1 || (["context","output","tools","image_input","reasoning"] as const)
      .some(key => new Set(sources.map(s => s.facts?.[key]).filter(v => v != null)).size > 1);
    entries.set(id, {
      id, sources, group, name: names.size === 1 && !group ? [...names][0] : undefined,
      ready: sources.some(s => s.ready), conflict, missing: sources.some(s => s.listed === false),
      confirmed: sources.some(s => s.listed === true),
    });
  }
  return entries;
}

const filters: Record<string, (row: Entry) => boolean> = {
  "全部模型": () => true,
  "来源已就绪": row => !row.group && row.ready,
  "厂商目录已列出": row => !row.group && row.confirmed,
  "支持工具": row => !row.group && row.sources.some(s => s.ready && s.facts?.tools === true),
  "支持图片": row => !row.group && row.sources.some(s => s.ready && s.facts?.image_input === true),
  "支持推理": row => !row.group && row.sources.some(s => s.ready && s.facts?.reasoning === true),
  "同名多源": row => row.sources.length > 1,
  "需要核对": row => row.missing || row.conflict || (!row.group && (!row.ready || !!modelUseHint(row.id))),
  "自定义分组": row => !!row.group,
};

function SourceFacts({ source }: { source: Source }) {
  const facts = source.facts;
  const capabilities = [
    ["工具",facts?.tools], ["图片",facts?.image_input], ["推理",facts?.reasoning],
  ] as const;
  const limit = (value?: number | null) => value?.toLocaleString() ?? "未知";
  return <li>
    <div className="finder-source-caption">
      <strong>{sourceName(source.id)}{facts?.name && <> · <bdi>{facts.name}</bdi></>}</strong>
      <small>{source.status}</small>
    </div>
    <p>{source.listed === true ? "目录已列出" : source.listed == null ? "尚无有效目录核对结果" : "目录未列出此 ID"}
      {facts?.protocol && " · " + facts.protocol}{!!facts?.observed_at && " · " + fmtTime(facts.observed_at)}</p>
    <dl>
      <div><dt>上下文</dt><dd>{limit(facts?.context)}</dd></div>
      <div><dt>最大输出</dt><dd>{limit(facts?.output)}</dd></div>
      {capabilities.map(([name,support]) => <div key={name}><dt>{name}</dt>
        <dd>{support == null ? "未知" : support ? "支持" : "不支持"}</dd></div>)}
    </dl>
    {facts?.price && <small>每百万 token 公布价 · 输入 ${facts.price.input_per_million} / 输出 ${facts.price.output_per_million}</small>}
  </li>;
}

function description(row: Entry) {
  if (row.group) return "自定义分组 · " + row.group.members.length + " 个成员";
  if (row.conflict) return "来源信息不一致";
  if (row.missing) return row.confirmed ? "不同来源的目录有差异" : "目录未列出";
  const hint = modelUseHint(row.id);
  if (hint) return hint;
  if (!row.ready) return "来源未就绪";
  if (row.confirmed) return "目录已列出";
  return "本机声明";
}

export function ModelFinder({ providers, groups, preview, onSources }: {
  onSources: () => void;
  providers: ProviderSourceRow[]; groups: ModelGroup[]; preview: (name: string, tools: boolean) => ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(30);
  const [expanded, setExpanded] = useState(false);
  const [filter, setFilter] = useState("全部模型");
  const [detail, setDetail] = useState<string | null>(null);
  const [tools, setTools] = useState(false);
  const byId = useMemo(() => indexModels(providers, groups), [providers, groups]);
  const {aliases}=useAliases();
  const [batch,openBatch]=useState(false);
  const ids=useMemo(()=>new Set([...byId.values()].filter(m=>!m.group).map(m=>m.id)),[byId]);
  const visible = useMemo(() => [...byId.values()].filter(filters[filter]).sort((a,b) =>
    Number(!!b.group) - Number(!!a.group) || Number(b.ready) - Number(a.ready) || Number(b.confirmed) - Number(a.confirmed) || a.id.localeCompare(b.id)
  ), [byId, filter]);
  // Only collapse disconnected sources when browsing. A typed query always
  // searches the entire chosen scope, including unconfigured providers.
  const browsing = filter === "全部模型" && !query.trim();
  const connected = browsing ? visible.filter(row => row.ready || row.group) : visible;
  const collapsed = visible.length - connected.length;
  const matches = rankModels((expanded ? visible : connected).map(row => row.id), query, id => byId.get(id)?.name, id => ids.has(id) ? aliases.get(id) : undefined);
  const auto = filter === "全部模型" && (!query.trim() || query.trim().toLowerCase() === "aubridge");
  const current = detail !== null ? byId.get(detail) : undefined;
  const inspect = (id: string) => {setTools(false); setDetail(id);};
  const close = () => setDetail(null);

  return <section aria-label="查找模型" className="model-finder">
    <div className="model-search-bar">
      <label className="finder-search"><SymbolIcon name="search" size={16}/>
        <input type="search" aria-label="查找模型名或 ID" value={query} placeholder="搜索模型名、版本或 ID"
          onChange={e => {setQuery(e.target.value); setLimit(30);}}/>
      </label>
      <select aria-label="筛选模型" value={filter} onChange={e => {setFilter(e.target.value); setLimit(30); setExpanded(false);}}>
        {Object.keys(filters).map(option => <option key={option}>{option}</option>)}
      </select>
      <button className="ghost" onClick={()=>openBatch(true)}>管理别名</button>
    </div>
    {batch&&<BatchAliases ids={ids} reserved={groups.map(g=>g.name)} close={()=>openBatch(false)}/>}
    <div className="finder-summary muted" role="status">{browsing ? "共 " + (visible.length + 1) + " 项" : "找到 " + (matches.length + Number(auto)) + " 项"}
      <span>{matchHint(matches) || (filter.startsWith("支持") ? "至少一个就绪来源明确支持，实际使用前请查看路由。" :
        "来源就绪后，仍需满足应用授权和费用范围。")}</span>
    </div>
    {browsing && !connected.length && <div className="finder-setup">
      <div><strong>先连接一个模型源</strong><small>连接账号或保存厂商 Key 后，就能在这里核对模型。</small></div>
      <button className="button-primary" onClick={onSources}>管理模型源</button>
    </div>}
    <ul className="finder-list" aria-label="模型搜索结果">
      {auto && <li className="finder-auto">
        <span className="finder-icon"><SymbolIcon name="models" size={19}/></span>
        <div><strong>自动选择</strong><small>aubridge · 按费用范围和可用条件选择</small></div>
        <CopyBtn text="aubridge" id="复制自动选择 ID" label="复制 ID"/>
        <button className="ghost" aria-label="查看自动选择" onClick={() => inspect("aubridge")}>查看</button>
      </li>}
      {matches.slice(0,limit).map(({id}) => {
        const row = byId.get(id)!;
        const title = (!row.group && aliases.get(id)) || row.name;
        const named = title && title !== id;
        const check = row.conflict || row.missing || (!row.group && !!modelUseHint(id));
        return <li key={id} className="finder-row" data-model={id}>
          <div className="finder-title"><strong><bdi>{named ? title : id}</bdi></strong>
            {named && <small><bdi>{id}</bdi></small>}</div>
          <div className="finder-evidence" data-state={check ? "warning" : row.ready && row.confirmed && !row.group ? "ready" : "unknown"}>
            <span>{description(row)}</span>
            {!row.group && <small>{row.sources.length > 1 ? row.sources.length + " 个来源" : sourceName(row.sources[0].id)}</small>}
          </div>
          <CopyBtn text={id} id={"复制 ID " + id} label="复制 ID" onCopied={()=>{if(!row.group)completedTask("find");}}/>
          <button className="ghost" aria-label={"查看模型 " + id} onClick={() => inspect(id)}>查看</button>
        </li>;
      })}
    </ul>
    {!auto && !matches.length && <div className="finder-empty">
      <strong>没有匹配的模型</strong><p>尝试缩短名称，或在「模型源」刷新厂商目录。</p>
      <button onClick={() => {setFilter("全部模型"); setQuery(""); setLimit(30); setExpanded(false);}}>清除筛选</button>
    </div>}
    {matches.length > limit && <button className="ghost finder-more" onClick={() => setLimit(limit+30)}>显示更多模型</button>}
    {!!collapsed && (expanded || matches.length <= limit) && <button className="ghost finder-toggle" aria-expanded={expanded}
      onClick={() => {setExpanded(!expanded); setLimit(expanded ? 30 : Math.max(30, Math.min(connected.length, limit) + 30));}}>
      {expanded ? "收起未就绪模型" : "显示另外 " + collapsed + " 个未就绪模型"}
    </button>}
    {detail !== null && <Dialog labelledBy="model-info-title" className="modal-wide model-info" onClose={close}>
      <div className="modal-header"><h2 id="model-info-title"><bdi>{detail}</bdi></h2><CopyBtn text={detail} label="复制 ID" onCopied={()=>{if(ids.has(detail))completedTask("find");}}/></div>
      <div className="modal-body">
        {ids.has(detail)&&<AliasEditor model={detail} ids={ids} reserved={groups.map(g=>g.name)}/>}
        {current?.group && <p>此名称使用自定义分组，成员为 {current.group.members.join("、")}。可在「分组与规则」调整。</p>}
        {current && !current.group && modelUseHint(detail) && <p className="model-use">从 ID 看，{modelUseHint(detail)}。本机预览无法证明它支持聊天，请先核对厂商说明。</p>}
        {current?.conflict && <p className="finder-warning">不同来源对同一 ID 的描述有差异。请逐项核对，能力以实际选中的来源为准。</p>}
        {!!current?.sources.length && <ul className="finder-sources">{current.sources.map(source =>
          <SourceFacts key={source.id} source={source}/>)}</ul>}
        <h3>本机路由预览</h3>
        <p className="muted">按全局费用范围检查，不发送消息。应用的单独限制仍需在「应用」中核对。</p>
        <label className="check"><input type="checkbox" checked={tools} onChange={e => setTools(e.target.checked)}/>需要工具调用</label>
        {preview(detail, tools)}
      </div>
      <div className="modal-actions"><button onClick={close}>关闭</button></div>
    </Dialog>}
  </section>;
}
