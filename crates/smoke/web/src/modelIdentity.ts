// Search is deliberately one-way. The original ID is the only value a caller
// may put into a connection, permission list, group, price lookup or request.
export type ModelMatch = { id: string; reason: string; rank: number };
type Names = (id: string) => string | undefined | null;

function searchable(value: string) {
  return value.normalize("NFKC").trim().toLowerCase()
    .replace(/([0-9])[.p](?=[0-9])/g, "$1-")
    .replace(/[\s_‐‑‒–—−-]+/gu, "-");
}

// Preserve numeric tokens. "engine-1" must not expand to "engine-10".
// A qualified query must start at the actual namespace, never a nested one.
function contains(value: string, query: string, qualified: boolean) {
  for (let i = value.indexOf(query); i >= 0; i = value.indexOf(query, i + 1)) {
    if (qualified && i !== 0) return false;
    if (i && /^\d/.test(query) && /\d/.test(value[i-1])) continue;
    if (/\d$/.test(query) && /\d/.test(value[i + query.length] ?? "")) continue;
    return true;
  }
  return false;
}

export function rankModels(ids: readonly string[], query: string, name?: Names, alias?: Names): ModelMatch[] {
  const literal = query.trim();
  const key = searchable(literal);
  if (!key) return ids.map(id => ({ id, reason: "", rank: 0 }));
  const qualified = key.includes("/");
  const hits: ModelMatch[] = [];
  for (const id of ids) {
    const full = searchable(id);
    const leaf = full.slice(full.lastIndexOf("/") + 1);
    const title = qualified ? "" : searchable(name?.(id) ?? "");
    const personal = qualified ? "" : searchable(alias?.(id) ?? "");
    let rank: number, reason: string;
    if (id === literal) { rank = 0; reason = "ID 完全一致"; }
    else if (full === key) { rank = 1; reason = "ID 写法相近"; }
    else if (!qualified && leaf === key) { rank = 2; reason = "省略来源前缀"; }
    else if (personal === key) { rank = 3; reason = "个人别名一致"; }
    else if (title === key) { rank = 3; reason = "显示名一致"; }
    else if (contains(full, key, qualified)) { rank = 4; reason = "部分 ID 匹配"; }
    else if (contains(personal, key, false)) { rank = 5; reason = "部分别名匹配"; }
    else if (contains(title, key, false)) { rank = 5; reason = "部分名称匹配"; }
    else continue;
    hits.push({ id, rank, reason });
  }
  // Stable for equal evidence, so an ambiguous result never acquires a
  // preferred provider based on length, price, popularity or array order.
  return hits.sort((a,b) => a.rank - b.rank);
}

export function matchHint(matches: ModelMatch[]) {
  const first = matches[0];
  if (!first?.reason) return "";
  if (matches[1]?.rank === first.rank) return "有多个相近结果，请核对来源、版本和后缀。";
  return first.rank === 0 ? "首项 ID 完全一致" : "首项" + first.reason + "，请以完整 ID 为准。";
}

// A naming clue is advisory and never a capability, routing or billing fact.
// Only inspect the last path component, to avoid matching a provider name.
export function modelUseHint(id: string) {
  const leaf = id.slice(id.lastIndexOf("/") + 1).toLowerCase();
  if (/(?:^|[-_.:])embeddings?(?:$|[-_.:])/.test(leaf)) return "可能用于文本向量";
  if (/(?:^|[-_.:])rerank(?:er)?(?:$|[-_.:])/.test(leaf)) return "可能用于结果重排";
  return "";
}
