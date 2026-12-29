import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Read-only transport fixtures for the real App and UsageAnalytics components.
// They deliberately separate completed request counts from independent usage.
export async function verifyUsageAnalytics(page, record = () => {}, shot = async () => {}, { url = page.url() } = {}) {
  assert.match(url, /^http:\/\/(?:127\.0\.0\.1|localhost|tauri\.localhost)(?::\d+)?\//);
  const errors = [];
  const onError = error => errors.push(error.message);
  page.on("pageerror", onError);
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    const state = window.usageAnalyticsFixture = {
      reportMode: "ok", requestMode: "ok", sessionMode: "ok", omitApplications: false,
      calls: [], writes: [], pending: [],
    };
    const copy = value => JSON.parse(JSON.stringify(value));
    const day = value => new Date(value + "T00:00:00");
    const localDate = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    const shift = (value, offset) => { const date = day(value); date.setDate(date.getDate() + offset); return localDate(date); };
    const requests = (total = 24, ok = 19, failed = 3, cancelled = 2) => ({
      total, ok, failed, cancelled, success_rate: total > cancelled ? ok / (total - cancelled) : null,
      attempt_known_requests: total ? total - 1 : 0, retried_requests: total ? 3 : 0,
      duration: { known: ok, missing: 0, p50_ms: ok ? 1200 : null, p95_ms: ok ? 4500 : null },
    });
    const token = (tokens, known = 26, missing = 1) => ({ tokens, known, missing });
    const price = () => ({ priced: 0, valued: 0, usd: null, partial_valued: 0, fallback_valued: 0 });
    const metrics = (r = requests(), input = 11000, output = 2000, records = 27) => ({
      requests: r,
      usage: { records, reported: records ? records - 1 : 0, partial: records ? 1 : 0, estimated: 0,
        input: token(input === null ? null : input - (records ? 1000 : 0), records ? 26 : 0, records ? 1 : 0),
        reported_input: token(input, records ? 26 : 0, records ? 1 : 0),
        output: token(output, records ? 26 : 0, records ? 1 : 0),
        cache: { read_tokens: records ? 1000 : null, write_tokens: records ? 500 : null,
          hit_read_tokens: records ? 1000 : 0, hit_input_tokens: records ? 11000 : 0,
          hit_rate: records ? 1000 / 11000 : null, unknown_records: records ? 1 : 0 },
        prices: { directory: price(), declared: price(), legacy: price(), benchmark: price() } },
    });
    const windowFor = params => ({ start: params.get("start"), end: params.get("end"),
      start_ts: day(params.get("start")).getTime() / 1000, end_ts: day(params.get("end")).getTime() / 1000,
      timezone: "local", scope: "retained_ledger", observed_at: Math.floor(Date.now() / 1000), in_progress: true });
    const group = (key, other = false, r = requests(), input = 11000, output = 2000, count = 27) => ({ key, other, ...metrics(r, input, output, count) });
    const reportFor = params => {
      const window = windowFor(params), dates = [];
      for (let date = window.start; date < window.end; date = shift(date, 1)) dates.push(date);
      const summary = metrics();
      return { window, pending_settlement: false, summary,
        days: dates.map((date, index) => ({ date, metrics: index === dates.length - 1 ? copy(summary) : metrics(requests(0, 0, 0, 0), null, null, 0) })),
        applications: state.omitApplications ? [] : [{ id: "app-a", name: "分析测试应用", requests: 24, ok: 19, input: 10000, output: 2000, missing_tokens: 1 }],
        groups: { agents: [group("tool-a")], providers: [group("source-a")],
          models: [group("recorded-a", false, requests(18, 16, 1, 1), 8000, 1700, 20),
            group(null, false, requests(2, 0, 1, 1), null, null, 1),
            group(null, true, requests(4, 3, 1, 0), 3000, 300, 6)] },
        comparison: null,
        activity: {
          sessions: { observed: 7, identified_requests: 20, missing_id_requests: 4 },
          protocols: [{ key: "responses", other: false, requests: requests(22, 19, 2, 1) }, { key: null, other: false, requests: requests(2, 0, 1, 1) }],
          outcomes: [{ key: "ok", other: false, requests: requests(19, 19, 0, 0) }],
          requested_models: [{ key: "requested-a", other: false, requests: requests() }],
          recorded_models: [{ key: "recorded-a", other: false, requests: requests() }],
          model_evidence: { reported: 16, requested: 5, conflict: 1, unknown: 2 },
          routing: { known_requests: 23, unknown_requests: 1, attempts: 28, retried_requests: 3, retry_attempts: 5,
            provider_switch_requests: 2, skipped_known_requests: 23, skipped_unknown_requests: 1, skipped_candidates: 4,
            attempt_outcomes: [{ key: "ok", count: 19 }, { key: "response-timeout", count: 3 }],
            attempt_protocols: [{ key: "openai_responses", count: 28 }], skipped_reasons: [{ key: "provider-paused", count: 4 }] },
          coverage: { request_id_missing: 1, client_id_missing: 1, request_path_missing: 2, recorded_model_missing: 2, duration_missing: 1, first_content_missing: 2 },
        },
      };
    };
    const row = { ts: Math.floor(Date.now() / 1000), request_id: "usage-request-a", client_id: "app-a", agent: "tool-a",
      session_id: "session-a", parent_session_id: "parent-a", model: "requested-a", served_model: "recorded-a", provider: "source-a",
      request_path: "/v1/responses", outcome: "ok", input_tokens: 110, output_tokens: 20, duration_ms: 1200, first_content_ms: 450,
      cache_read_tokens: null, cache_write_tokens: null, input_includes_cache: true,
      attempts: [{ id: "source-a", model: "recorded-a", requested_model: "requested-a", chosen: true, status: 200,
        kind: "free_tier", duration_ms: 1200, protocol: "openai_responses", model_evidence: "reported" }], skipped: [] };
    const legacy = { ...row, ts: row.ts - 1, request_id: null, client_id: null, agent: null, session_id: null, parent_session_id: null,
      model: "legacy-requested", served_model: null, provider: null, request_path: null, outcome: "cancelled",
      input_tokens: null, output_tokens: null, duration_ms: null, first_content_ms: null, attempts: [], skipped: [] };
    const second = { ...row, ts: row.ts - 2, request_id: "usage-request-b", outcome: "network-error", output_tokens: null };
    const pageFor = params => {
      if (params.has("request_id")) return { history_status: "available", requests: [row, second].filter(item => item.request_id === params.get("request_id")), next: null, usage: [] };
      if (params.get("agent") === "__empty__") return { history_status: "available", requests: [], next: null, usage: [] };
      return { history_status: "available", requests: params.has("before") ? [second] : [row, legacy], next: params.has("before") ? null : `${row.ts - 1}:2`, usage: [] };
    };
    const sessionFor = params => ({ window: windowFor(params),
      sessions: params.get("agent") === "__empty__" ? [] : params.has("before") ? [{
        agent: null, session_id: "session-unknown-tool", parent_session_ids: [], first_ts: row.ts - 3600, last_ts: row.ts,
        requests: requests(1, 0, 0, 1), input_tokens: null, output_tokens: null, missing_tokens: 1,
        providers: [], requested_models: [], recorded_models: [], purposes: [],
      }] : ["tool-a", "tool-b"].map(agent => ({ agent, session_id: "session-a", parent_session_ids: ["parent-a"],
        first_ts: row.ts - 3600, last_ts: row.ts, requests: requests(3, 2, 1, 0), input_tokens: 110, output_tokens: 20,
        missing_tokens: 1, providers: [{ key: "source-a", count: 3 }], requested_models: [{ key: "requested-a", count: 3 }],
        recorded_models: [{ key: "recorded-a", count: 3 }], purposes: [{ key: null, count: 3 }] })),
      next: params.has("before") || params.get("agent") === "__empty__" ? null : `${row.ts}:3`,
    });
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href);
      const method = (init?.method ?? (typeof input === "string" ? "GET" : input.method) ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        state.writes.push({ path: url.pathname, method });
        throw new TypeError("analytics fixture rejects mutation");
      }
      const kind = url.pathname === "/admin/analytics" ? "report" : url.pathname === "/admin/analytics/sessions" ? "session" : url.pathname === "/admin/gateway" ? "request" : null;
      if (!kind) return original(input, init);
      state.calls.push({ kind, path: url.pathname, query: Object.fromEntries(url.searchParams), method });
      const make = () => kind === "report" ? reportFor(url.searchParams) : kind === "session" ? sessionFor(url.searchParams) : pageFor(url.searchParams);
      const mode = state[kind + "Mode"];
      if (mode === "error") return Response.json({ error: "synthetic read failure" }, { status: 503 });
      if (mode === "hold") {
        await new Promise((resolve, reject) => {
          const signal = init?.signal ?? (typeof input === "string" ? undefined : input.signal);
          signal?.throwIfAborted();
          state.pending.push({ kind, resolve });
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      const response = make();
      if (mode === "mismatch" && kind === "report") response.window.start = "1970-01-01";
      return Response.json(response);
    };
  });
  try {
    await page.goto(url);
    await page.getByLabel("主导航", { exact: true }).getByRole("button", { name: "用量", exact: true }).click();
    const dashboard = page.locator(".usage-analytics");
    const button = label => dashboard.getByRole("button", { name: label, exact: true });
    const tab = label => dashboard.getByRole("tab", { name: label, exact: true });
    const panel = () => dashboard.getByRole("tabpanel");
    const metric = label => dashboard.locator(".ua-metric").filter({ has: page.getByText(label, { exact: true }) }).locator("dd");
    const calls = kind => page.evaluate(kind => window.usageAnalyticsFixture.calls.filter(call => call.kind === kind), kind);
    const change = values => page.evaluate(values => Object.assign(window.usageAnalyticsFixture, values), values);
    const lastCall = async kind => (await calls(kind)).at(-1);
    const afterCall = async (kind, action) => {
      const before = (await calls(kind)).length;
      await action();
      await page.waitForFunction(({ kind, before }) => window.usageAnalyticsFixture.calls.filter(call => call.kind === kind).length > before, { kind, before });
      return lastCall(kind);
    };
    const dates = await page.evaluate(() => {
      const local = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
      const offset = days => { const value = new Date(); value.setDate(value.getDate() + days); return local(value); };
      return { today: offset(0), tomorrow: offset(1), yesterday: offset(-1), twoDaysAgo: offset(-2) };
    });
    await metric("请求次数").waitFor();
    assert.equal(await metric("请求次数").innerText(), "24");
    assert.equal(await metric("已报告 Token").innerText(), "13.0K");
    assert.equal(await metric("成功率").innerText(), "86.4%");
    assert.equal(await metric("观察到的会话").innerText(), "7");
    assert.equal(await dashboard.getByRole("tab").count(), 5);
    await dashboard.getByRole("img", { name: "每日请求趋势" }).waitFor();
    await dashboard.getByRole("img", { name: /请求结果分布/ }).waitFor();
    await tab("总览").focus();
    await tab("总览").press("End");
    assert.equal(await tab("按日分析").getAttribute("aria-selected"), "true");
    assert.equal(await tab("按日分析").evaluate(node => node === document.activeElement), true);
    await tab("按日分析").press("Home");
    assert.equal(await tab("总览").getAttribute("aria-selected"), "true");
    record("usage_analytics_summary", { request_count: 24, independent_usage_records: 27, reported_input_plus_output: 13000,
      success_excludes_cancelled: "86.4%", observed_sessions: 7, tabs: 5, keyboard_tabs: true });

    await button("自定义").click();
    await dashboard.getByLabel("开始日期", { exact: true }).fill("2000-01-01");
    await dashboard.getByLabel("结束日期（含）", { exact: true }).fill("2000-02-02");
    const beforeInvalid = (await calls("report")).length;
    await button("查看范围").click();
    await dashboard.getByRole("alert").getByText(/请选择 1–31/).waitFor();
    assert.equal((await calls("report")).length, beforeInvalid);
    await dashboard.getByLabel("开始日期", { exact: true }).fill(dates.twoDaysAgo);
    await dashboard.getByLabel("结束日期（含）", { exact: true }).fill(dates.yesterday);
    const range = (await afterCall("report", () => button("查看范围").click())).query;
    assert.deepEqual({ start: range.start, end: range.end }, { start: dates.twoDaysAgo, end: dates.today });
    await dashboard.locator(".ua-snapshot").getByText(`统计范围：${dates.twoDaysAgo} — ${dates.yesterday}`, { exact: true }).waitFor();

    await afterCall("request", () => tab("请求").click());
    await dashboard.getByRole("button", { name: "查看请求 usage-request-a 的详情", exact: true }).waitFor();
    const requestTable = dashboard.locator(".ua-request-table");
    assert.equal(await requestTable.locator("tbody tr").count(), 2);
    const unknown = requestTable.locator("tbody tr").filter({ hasText: "legacy-requested" });
    await unknown.getByText("ID 未记录", { exact: true }).waitFor();
    await unknown.getByText("会话 ID 未上报", { exact: true }).waitFor();
    assert.match(await unknown.innerText(), /未报告 \/ 未报告/);
    assert.equal(await unknown.getByRole("button").count(), 0);
    const next = await afterCall("request", () => button("下一页").click());
    assert.match(next.query.before, /^\d+:2$/);
    await dashboard.getByRole("button", { name: "查看请求 usage-request-b 的详情", exact: true }).waitFor();
    await dashboard.getByText("第 2 页 · 本页 1 条", { exact: true }).waitFor();
    assert.equal(await button("下一页").isDisabled(), true);
    await afterCall("request", () => button("上一页").click());
    await dashboard.getByRole("button", { name: "查看请求 usage-request-a 的详情", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "使用分析请求详情", exact: true });
    await dialog.getByText("requested-a / recorded-a", { exact: true }).waitFor();
    await dialog.getByText("session-a / parent-a", { exact: true }).waitFor();
    await dialog.getByText("第 1 次尝试 · source-a", { exact: true }).waitFor();
    await dialog.getByText("requested-a → recorded-a", { exact: true }).waitFor();
    assert.equal(await dialog.getByRole("group", { name: "回执诊断", exact: true }).count(), 0,
      "a successful receipt does not require a failure diagnosis");
    assert.equal((await lastCall("request")).query.request_id, "usage-request-a");
    assert.equal(await dialog.locator(".request-fact").filter({ has: page.getByText("总耗时", { exact: true }) }).locator("dd").innerText(), "1.2 s");
    await shot(page, "usage-request-detail");
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();

    await panel().getByRole("combobox", { name: /^应用/ }).selectOption("app-a");
    await panel().getByRole("combobox", { name: /^模型匹配字段/ }).selectOption("requested_model");
    await panel().getByRole("textbox", { name: "模型 ID", exact: true }).fill(" requested-a ");
    await panel().getByRole("combobox", { name: /^入口协议/ }).selectOption("responses");
    await panel().getByRole("combobox", { name: /^结果/ }).selectOption("failed");
    const filtered = (await afterCall("request", () => button("应用筛选").click())).query;
    assert.equal(filtered.client_id, "app-a");
    assert.equal(filtered.requested_model, " requested-a ", "exact model filters preserve the stored identifier");
    assert.equal(filtered.model, undefined);
    assert.equal(filtered.model_field, undefined);
    assert.equal(filtered.protocol, "responses");
    assert.equal(filtered.outcome, "failed");
    assert.equal(filtered.before, undefined);
    assert.equal(await metric("请求次数").innerText(), "24");
    await change({ omitApplications: true });
    await afterCall("report", () => button("今天").click());
    await panel().getByRole("option", { name: "app-a · 本期无应用汇总", exact: true }).waitFor({ state: "attached" });
    assert.equal(await panel().getByRole("combobox", { name: /^应用/ }).inputValue(), "app-a");
    const todayRequest = await lastCall("request");
    assert.equal(todayRequest.query.client_id, "app-a");
    assert.equal(todayRequest.query.start, dates.today);
    assert.equal(todayRequest.query.end, dates.tomorrow);

    await change({ requestMode: "error" });
    await panel().getByRole("combobox", { name: /^入口协议/ }).selectOption("unknown");
    await afterCall("request", () => button("应用筛选").click());
    await panel().getByRole("alert").getByText(/下方保留上次成功读取的结果/).waitFor();
    assert.equal(await requestTable.locator("tbody tr").count(), 2);
    assert.equal(await button("下一页").isDisabled(), true);
    await change({ requestMode: "ok" });
    await afterCall("request", () => button("重试").click());
    await panel().getByRole("alert").waitFor({ state: "hidden" });
    await panel().getByRole("textbox", { name: "工具", exact: true }).fill("__empty__");
    await afterCall("request", () => button("应用筛选").click());
    await panel().getByText("所选日期与筛选条件下没有保留的请求。", { exact: true }).waitFor();
    await change({ requestMode: "hold" });
    await panel().getByRole("textbox", { name: "工具", exact: true }).fill("tool-a");
    await afterCall("request", () => button("应用筛选").click());
    await panel().getByText("上次读取结果为空；当前条件尚未确认。", { exact: true }).waitFor();
    assert.equal(await panel().getByText("所选日期与筛选条件下没有保留的请求。", { exact: true }).count(), 0);
    await change({ requestMode: "ok" });
    await page.evaluate(() => window.usageAnalyticsFixture.pending.splice(0).forEach(item => item.resolve()));
    await dashboard.getByRole("button", { name: "查看请求 usage-request-a 的详情", exact: true }).waitFor();
    await afterCall("request", () => button("清除筛选").click());
    record("usage_analytics_requests", { exclusive_date_end: true, invalid_range_not_dispatched: true,
      cursor_pagination: true, exact_request_detail: true, exact_requested_model_filter: true,
      protocol_filter: true, absent_selected_app_retained: true, stale_rows_retained: true,
      stale_empty_state_distinguished: true, unknown_fields_not_zero: true });

    await afterCall("session", () => tab("会话").click());
    const sessionTable = dashboard.locator(".ua-session-table");
    await sessionTable.locator("tbody tr").first().waitFor();
    assert.equal(await sessionTable.locator("tbody tr").count(), 2);
    const sessionQuery = (await lastCall("session")).query;
    assert.equal(sessionQuery.start, dates.today);
    assert.equal(sessionQuery.end, dates.tomorrow);
    await afterCall("session", () => button("下一页").click());
    await sessionTable.getByText("session-unknown-tool", { exact: false }).waitFor();
    assert.equal(await sessionTable.getByRole("button", { name: "查看请求", exact: true }).isDisabled(), true);
    await afterCall("session", () => button("上一页").click());
    const sessionDrilldown = (await afterCall("request", () => sessionTable.locator("tbody tr").first().getByRole("button", { name: "查看请求", exact: true }).click())).query;
    assert.equal(sessionDrilldown.agent, "tool-a");
    assert.equal(sessionDrilldown.session_id, "session-a");
    assert.equal(sessionDrilldown.start, dates.today);
    assert.equal(sessionDrilldown.end, dates.tomorrow);
    await page.waitForFunction(() => document.activeElement?.id === "usage-tab-requests");

    await tab("模型与调度").click();
    await panel().getByRole("heading", { name: "调度与重试", exact: true }).waitFor();
    await panel().getByText("来源报告冲突", { exact: true }).waitFor();
    const groupPanel = panel().locator("section").filter({ has: page.getByRole("heading", { name: "分组明细", exact: true }) });
    const missingGroup = groupPanel.locator("tbody tr").filter({ hasText: "未记录 / 未确认" });
    assert.equal(await missingGroup.getByRole("button").count(), 0);
    assert.equal(await groupPanel.locator("tbody tr").filter({ hasText: "其余分组" }).getByRole("button").count(), 0);
    const modelDrilldown = (await afterCall("request", () => groupPanel.locator("tbody tr").filter({ hasText: "recorded-a" }).getByRole("button", { name: "查看请求", exact: true }).click())).query;
    assert.equal(modelDrilldown.served_model, "recorded-a");
    assert.equal(modelDrilldown.model, undefined);
    assert.equal(modelDrilldown.requested_model, undefined);
    assert.equal(modelDrilldown.session_id, undefined);

    await tab("模型与调度").click();
    await change({ reportMode: "error" });
    await afterCall("report", () => button("近 7 天").click());
    await dashboard.getByRole("alert").getByText(/下方保留上次成功读取的结果/).waitFor();
    assert.equal(await metric("请求次数").innerText(), "24");
    assert.match(await dashboard.locator(".ua-snapshot").innerText(), /上次读取范围/);
    assert.equal(await groupPanel.getByRole("button", { name: "查看请求", exact: true }).isDisabled(), true);
    await change({ reportMode: "mismatch" });
    await afterCall("report", () => button("重试").click());
    await dashboard.getByRole("alert").getByText(/读取未完成/).waitFor();
    assert.equal(await metric("请求次数").innerText(), "24");
    await change({ reportMode: "ok", omitApplications: false });
    await afterCall("report", () => button("重试").click());
    await dashboard.getByRole("alert").waitFor({ state: "hidden" });
    await tab("按日分析").click();
    const dailyRow = panel().locator("tbody tr").first();
    const selectedDate = (await dailyRow.locator("th").innerText()).slice(0, 10);
    const dailyDrilldown = (await afterCall("request", () => dailyRow.getByRole("button", { name: "查看请求", exact: true }).click())).query;
    assert.equal(dailyDrilldown.start, selectedDate);
    assert.equal(new Date(dailyDrilldown.end + "T00:00:00Z") - new Date(dailyDrilldown.start + "T00:00:00Z"), 86400000);
    assert.equal(dailyDrilldown.served_model, undefined);
    await page.waitForFunction(() => document.activeElement?.id === "usage-tab-requests");
    record("usage_analytics_drilldowns", { sessions_date_scoped: true, same_id_different_tools: true,
      unknown_tool_cannot_broaden_filter: true, exact_recorded_model: true, overflow_not_drillable: true,
      stale_group_links_disabled: true, mismatched_report_rejected: true, daily_single_local_day: true });

    const viewports = [{ width: 1060, height: 720 }, { width: 760, height: 480 }];
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      for (const [label, slug] of [["总览", "overview"], ["请求", "requests"], ["会话", "sessions"], ["模型与调度", "models"], ["按日分析", "daily"]]) {
        await tab(label).click();
        await page.waitForFunction(() => !document.querySelector(".usage-analytics .ua-notice[role=status]"));
        assert.equal(await dashboard.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true, `${label} dashboard overflow at ${viewport.width}`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${label} document overflow at ${viewport.width}`);
        await shot(page, `usage-${slug}-${viewport.width}x${viewport.height}`);
      }
    }
    const state = await page.evaluate(() => ({ writes: window.usageAnalyticsFixture.writes,
      requestCalls: window.usageAnalyticsFixture.calls.filter(call => call.kind === "request").length,
      sessionCalls: window.usageAnalyticsFixture.calls.filter(call => call.kind === "session").length }));
    assert.deepEqual(state.writes, []);
    assert.deepEqual(errors, []);
    record("usage_analytics_responsive", { viewports, tabs_each: 5, outer_horizontal_overflow: false,
      browser_errors: 0, mutation_requests: 0, model_dispatches: 0, transport_fixtures: true,
      request_reads: state.requestCalls, session_reads: state.sessionCalls });
  } finally {
    page.off("pageerror", onError);
  }
}

// Optional standalone runner. It uses an already-running isolated browser bridge;
// it never starts a desktop, authorizes a provider, or saves source/fee settings.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { chromium } = await import("playwright-core");
  const runtimePath = process.argv[2];
  const output = process.argv[3];
  assert.ok(runtimePath && output, "usage: node tests/usage-analytics.mjs <runtime-public.json> <artifact-directory>");
  const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
  assert.equal(runtime.status, "running");
  fs.mkdirSync(output, { recursive: true });
  const result = { runtime_run_id: runtime.run_id, status: "running", checks: {} };
  const write = () => fs.writeFileSync(path.join(output, "usage-analytics-result.json"), JSON.stringify(result, null, 2) + "\n");
  const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--disable-background-networking", "--disable-component-update"] });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1060, height: 720 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  try {
    await verifyUsageAnalytics(page, (key, value) => { result.checks[key] = value; write(); },
      (page, name) => page.screenshot({ path: path.join(output, name + ".png") }), { url: runtime.aubridge_url });
    result.status = "passed";
    write();
    process.stdout.write("Usage analytics UI fixture checks passed.\n");
  } catch (error) {
    result.status = "failed";
    result.error = error.message;
    write();
    await page.screenshot({ path: path.join(output, "usage-analytics-failure.png") }).catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
}
