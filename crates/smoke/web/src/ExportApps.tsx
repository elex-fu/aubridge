import { useState } from "react";
import type { ManualApp } from "./ManualReconnect";

export function ExportApps({ apps, selected, onChange, busy }: {
  apps: Pick<ManualApp, "id" | "name">[]; selected: Set<string>; onChange: (ids: Set<string>) => void; busy: boolean;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const matches = apps.filter(app => (app.name + " " + app.id).toLowerCase().includes(needle));
  return <section aria-label="选择要导出的应用"><h3>选择要导出的应用</h3>
    {!apps.length ? <p>本机没有可导出的手工应用，仍可备份其他工作配置。</p> : <>
      <p role="status">已选 {selected.size} / {apps.length} 个应用。全不选可只保存其他工作配置。</p>
      <label className="field">查找要导出的应用<input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="应用名称或连接编号"/></label>
      <div className="button-row"><button disabled={busy} onClick={() => onChange(new Set(apps.map(app => app.id)))}>全选应用</button>
        <button disabled={busy} onClick={() => onChange(new Set())}>全不选应用</button></div>
      {matches.length ? <ul>{matches.map(app => <li key={app.id}><label className="check">
        <input type="checkbox" disabled={busy} aria-label={`导出 ${app.name}（${app.id}）`} checked={selected.has(app.id)} onChange={e => {
          const ids = new Set(selected); if (e.target.checked) ids.add(app.id); else ids.delete(app.id);
          onChange(ids);
        }}/><strong>{app.name}</strong> · <code>{app.id}</code>
      </label></li>)}</ul> : <p>没有匹配的应用。</p>}
    </>}
  </section>;
}
