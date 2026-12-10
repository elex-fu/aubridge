import type { ProvidersPage } from "./api";
import { fmtTime } from "./format";
import { openRouterKeyExpiry } from "./OpenRouterFacts";
import { sourceName } from "./SourcePicker";

export type SourceDestination = { id: string; section: "manage" | "quota" };

type Notice = {
  source: string;
  title: string;
  detail: string;
  section: SourceDestination["section"];
};

function lastRead(stamp?: number | null) {
  return stamp ? `上次成功读取 ${fmtTime(stamp)}。` : "尚无成功读数。";
}

function buildNotices(data: ProvidersPage): Notice[] {
  const notices: Notice[] = [];
  for (const provider of data.providers ?? []) {
    const { id, source_health: health } = provider;
    if (provider.paused || health?.paused) continue;
    const add = (title: string, detail: string, section: Notice["section"]) => {
      notices.push({ source: id, title, detail, section });
    };
    if (health?.credential.read_issue === "keychain_unavailable" || provider.key_source === "keychain_unavailable") {
      add("钥匙串暂不可读", "请解锁系统钥匙串，再在来源详情重新读取。", "manage");
      continue;
    }
    if (!health?.credential.present && !provider.key_set && !provider.ready) continue;
    if (id === "openrouter") {
      const status = data.openrouter_key_status;
      const expires = status?.budget?.expires_at;
      const expiry = openRouterKeyExpiry(expires);
      if (expiry === "expired" || expiry === "soon") {
        add(expiry === "expired" ? "Key 已到期" : "Key 将在 7 天内到期",
          `厂商报告的到期时间 ${fmtTime(expires)}。 ${lastRead(status?.observed_at)}`, "manage");
      }
      if (status?.issue) {
        add(status.issue === "authentication" ? "厂商拒绝了 Key 查询" : "Key 与额度暂不可读取",
          lastRead(status.observed_at), status.issue === "authentication" ? "manage" : "quota");
      }
      const catalog = data.openrouter_catalog;
      if (catalog?.issue || (catalog?.fetched_at && catalog.stale)) {
        add(catalog.issue ? "未能核对免费模型目录" : "免费价格依据已过期",
          lastRead(catalog.fetched_at), "manage");
      }
    }
    const proof = health?.cost.price_evidence;
    if (proof?.checked_at && !proof.verified) {
      add(proof.status === "expired" ? "免费价格依据已过期" : "未能核对免费价格",
        proof.last_verified_at ? `上次核对通过 ${fmtTime(proof.last_verified_at)}。` :
          `最近核对 ${fmtTime(proof.checked_at)}，尚无有效依据。`, "manage");
    }
    const quota = provider.quota;
    if (quota?.issue && quota.issue !== "unsupported") {
      add("厂商额度暂不可读取", lastRead(quota.observed_at), "quota");
    }
  }
  return notices;
}

export function SourceAttention({ data, onOpen }: {
  data: ProvidersPage;
  onOpen: (destination: SourceDestination) => void;
}) {
  const notices = buildNotices(data);
  if (!notices.length) return null;
  return <section className="panel" aria-label="需要处理的模型源">
    <div className="panel-heading"><h2>需要处理的模型源</h2></div>
    <ul className="source-attention-list">
      {notices.map(notice => {
        const name = sourceName(notice.source);
        const action = notice.section === "quota" ? "查看额度" : "检查来源";
        return <li key={`${notice.source}:${notice.title}`}>
          <div><strong>{name} · {notice.title}</strong><p className="muted">{notice.detail}</p></div>
          <button className="ghost" aria-label={`${action} ${name}（${notice.title}）`}
            onClick={() => onOpen({ id: notice.source, section: notice.section })}>{action}</button>
        </li>;
      })}
    </ul>
  </section>;
}
