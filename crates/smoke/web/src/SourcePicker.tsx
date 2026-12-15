import { rankModels } from "./modelIdentity";
import { useState } from "react";
import type { ProviderSourceRow } from "./api";

type PresetGuide = {
  name: string;
  keys?: string;
  credential: string;
  usage: string;
  next: string;
};

const presets: Record<string, PresetGuide> = {
  openrouter: {
    name: "OpenRouter", keys: "https://openrouter.ai/settings/keys", credential: "OpenRouter API Key",
    usage: "用官方目录确认免费文本模型。不同模型支持的输入和工具能力以目录为准。",
    next: "刷新免费模型目录，保存自己的 Key，再读取厂商报告的免费次数和预算。",
  },
  zhipu: {
    name: "智谱 GLM", keys: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys", credential: "智谱国内开放平台 API Key",
    usage: "核对官方价格后，可用 GLM-4.7-Flash 发送基础文本。搜索、工具和多模态需要各自的价格依据。",
    next: "核对官方价格，保存 Key，再到应用连接检查可用模型。",
  },
  modelscope: {
    name: "魔搭 ModelScope", keys: "https://modelscope.cn/my/myaccesstoken", credential: "魔搭访问令牌",
    usage: "可用额度由魔搭账户决定。当前尚无 Aubridge 可采信的免费价格依据。",
    next: "先到魔搭核对你的额度。已登记应用的自动推理只使用当前费用范围允许的来源。",
  },
  "kimi-code": {
    name: "Kimi Code", keys: "https://www.kimi.com/code/console", credential: "Kimi Code 订阅专用 Key",
    usage: "适用于 Kimi Code 订阅通道。厂商账户开启额外用量后可能扣费。",
    next: "核对订阅和额外用量设置，再明确授权 Aubridge 使用这份订阅。",
  },
  chatgpt: {
    name: "ChatGPT", credential: "本机的 Codex 或 OpenCode 登录",
    usage: "沿用在客户端登录的个人订阅。套餐和额度以该账户为准。",
    next: "在「设置 → 登录与连接」核对登录来源，再选择是否授权这份订阅。",
  },
  "claude-cli": {
    name: "Claude Code", credential: "本机官方 Claude Code 登录",
    usage: "适用于 CLI 的个人订阅。启用来源后可查看登录状态。",
    next: "先在官方工具登录，再启用来源并核对订阅授权。",
  },
};

export function sourceName(id: string) { return presets[id]?.name ?? id; }

export function matchesSource(row: ProviderSourceRow, term: string) {
  const normalize = (value: string) => value.toLocaleLowerCase().replace(/[\s_-]+/g, "");
  const query = normalize(term);
  return [sourceName(row.id),row.id].some(value => normalize(value).includes(query)) ||
    rankModels(row.models ?? [], term, id => row.model_facts?.[id]?.name).length > 0;
}

export function PresetHelp({ provider }: { provider: ProviderSourceRow }) {
  const preset = presets[provider.id];
  if (!preset) return <p>使用这个来源已有的账户或密钥。</p>;
  return <section className="preset-help" aria-label="接入说明">
    <dl className="source-fact-grid">
      <div><dt>需要的凭据</dt><dd>{preset.credential}</dd></div>
      <div><dt>可用范围</dt><dd>{preset.usage}</dd></div>
    </dl>
    <p>{preset.next}</p>
    {preset?.keys && <a href={preset.keys} target="_blank" rel="noreferrer">前往 {preset.name} 官方密钥页面 ↗</a>}
  </section>;
}

export function SourcePicker({ rows, onPick, onCustom }: {
  rows: ProviderSourceRow[]; onPick: (id: string) => void; onCustom: () => void;
}) {
  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const options = rows.filter(p => p.source === "preset" && matchesSource(p,term));
  const groups = [
    { label: "我有厂商 API Key", sources: options.filter(p => p.store_key && !p.source_health?.cost.subscription_eligible) },
    { label: "我有订阅专用 Key", sources: options.filter(p => p.store_key && p.source_health?.cost.subscription_eligible) },
    { label: "使用本机已有的订阅登录", sources: options.filter(p => !p.store_key) },
  ];
  return <div className="source-picker">
    <p>选择你已有账户或 Key 的厂商。内置来源已填好地址、协议和模型。</p>
    <label className="field">查找厂商<input type="search" value={search} placeholder="搜索厂商或模型，例如智谱、GLM" onChange={e => setSearch(e.target.value)} /></label>
    {groups.filter(group => group.sources.length).map(group => <section key={group.label} aria-label={group.label}>
      <h4>{group.label}</h4>
      <div className="source-picker-options">{group.sources.map(p => <button key={p.id} onClick={() => onPick(p.id)}>{sourceName(p.id)}</button>)}</div>
    </section>)}
    {!options.length && <p role="status">没有匹配的内置厂商。已有普通厂商 Key，可核对厂商提供的兼容地址后手动添加。添加成功后还需检查是否有符合费用范围的模型。只有订阅登录时，请清空搜索查看本机登录选项。</p>}
    <button className="ghost" onClick={onCustom}>手动添加自定义来源</button>
  </div>;
}
