/**
 * Per-day model-call telemetry and budget guard for dsh-skill-evolve.
 *
 * The counters live in `state.telemetry` (persisted in state.json) so that
 * automatic reviews and manual tools share one budget. The day is local time;
 * a new day resets the counters automatically. The recent-call log is capped
 * and never stores prompts or raw credentials.
 */
const RECENT_LIMIT = 30;

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Local calendar day, YYYY-MM-DD. */
export function dayKeyOf(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function emptyTokens() {
  return { input: 0, output: 0, total: 0, estimated: 0 };
}

function finiteOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** Create or roll over the telemetry block for `now`. Mutates `state`. */
export function ensureTelemetry(state, now = Date.now()) {
  if (!state || typeof state !== 'object')
    throw new Error('ensureTelemetry needs a state object');
  if (!state.telemetry || typeof state.telemetry !== 'object' || Array.isArray(state.telemetry))
    state.telemetry = {};
  const t = state.telemetry;
  const day = dayKeyOf(now);
  if (t.day !== day) {
    t.day = day;
    t.calls = 0;
    t.failures = 0;
    t.retries = 0;
    t.durationMs = 0;
    t.tokens = emptyTokens();
    t.byTrigger = {};
    if (!Array.isArray(t.recent))
      t.recent = [];
  }
  if (!t.tokens || typeof t.tokens !== 'object')
    t.tokens = emptyTokens();
  if (!t.byTrigger || typeof t.byTrigger !== 'object' || Array.isArray(t.byTrigger))
    t.byTrigger = {};
  if (!Array.isArray(t.recent))
    t.recent = [];
  t.recent = t.recent.slice(-RECENT_LIMIT);
  return t;
}

function normalizeUsage(usage) {
  const raw = usage && typeof usage === 'object' ? usage : {};
  const input = finiteOrZero(raw.input);
  const output = finiteOrZero(raw.output);
  const total = finiteOrZero(raw.total) || input + output;
  return { input, output, total, estimated: raw.estimated === true };
}

/** Record one logical model call (all retry attempts included) and persist. */
export function recordModelCall(store, entry = {}) {
  const state = store.state ?? (store.state = {});
  const at = Number.isFinite(Number(entry.at)) ? Number(entry.at) : Date.now();
  const t = ensureTelemetry(state, at);
  const usage = normalizeUsage(entry.usage);
  const attempts = Math.max(1, finiteOrZero(entry.attempts) || 1);
  const durationMs = finiteOrZero(entry.durationMs);
  const failed = Boolean(entry.error);
  const trigger = String(entry.trigger || 'unknown');
  const tokens = usage.total;
  t.calls = finiteOrZero(t.calls) + 1;
  if (failed)
    t.failures = finiteOrZero(t.failures) + 1;
  t.retries = finiteOrZero(t.retries) + Math.max(0, attempts - 1);
  t.durationMs = finiteOrZero(t.durationMs) + durationMs;
  t.tokens.input = finiteOrZero(t.tokens.input) + usage.input;
  t.tokens.output = finiteOrZero(t.tokens.output) + usage.output;
  t.tokens.total = finiteOrZero(t.tokens.total) + tokens;
  if (usage.estimated)
    t.tokens.estimated = finiteOrZero(t.tokens.estimated) + 1;
  const slot = t.byTrigger[trigger] && typeof t.byTrigger[trigger] === 'object'
    ? t.byTrigger[trigger]
    : { calls: 0, failures: 0, tokens: 0, durationMs: 0 };
  slot.calls = finiteOrZero(slot.calls) + 1;
  slot.failures = finiteOrZero(slot.failures) + (failed ? 1 : 0);
  slot.tokens = finiteOrZero(slot.tokens) + tokens;
  slot.durationMs = finiteOrZero(slot.durationMs) + durationMs;
  t.byTrigger[trigger] = slot;
  t.recent.push({
    at: new Date(at).toISOString(),
    trigger,
    provider: entry.provider ?? '',
    model: entry.model ?? '',
    attempts,
    durationMs,
    tokens: { ...usage },
    ...(failed ? { error: String(entry.error).slice(0, 200) } : {}),
    ...(entry.truncated === true ? { truncated: true } : {}),
  });
  t.recent = t.recent.slice(-RECENT_LIMIT);
  store.saveState?.();
  return t;
}

function limitFrom(value, fallback) {
  if (value === undefined || value === null || value === '')
    return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0)
    return fallback;
  return Math.floor(n);
}

/**
 * Today's usage against the configured caps. A cap of 0 means "no cap".
 * A call is counted when it starts/finishes; the guard is checked before a
 * new call so the last allowed call may take usage slightly over the limit.
 */
export function budgetStatus(store, config = {}, now = Date.now()) {
  const t = ensureTelemetry(store.state ?? {}, now);
  const callLimit = limitFrom(config?.dailyModelCallLimit, 40);
  const tokenLimit = limitFrom(config?.dailyTokenBudget, 600000);
  const calls = finiteOrZero(t.calls);
  const totalTokens = finiteOrZero(t.tokens?.total);
  const callExceeded = callLimit > 0 && calls >= callLimit;
  const tokenExceeded = tokenLimit > 0 && totalTokens >= tokenLimit;
  const reason = callExceeded
    ? `today's model call cap reached (${calls}/${callLimit})`
    : tokenExceeded
      ? `today's token budget reached (${totalTokens}/${tokenLimit})`
      : null;
  return {
    day: t.day,
    calls,
    failures: finiteOrZero(t.failures),
    retries: finiteOrZero(t.retries),
    durationMs: finiteOrZero(t.durationMs),
    inputTokens: finiteOrZero(t.tokens?.input),
    outputTokens: finiteOrZero(t.tokens?.output),
    totalTokens,
    estimatedCalls: finiteOrZero(t.tokens?.estimated),
    callLimit,
    tokenLimit,
    exceeded: callExceeded || tokenExceeded,
    reason,
  };
}

function seconds(ms) {
  return (Math.max(0, Number(ms) || 0) / 1000).toFixed(1);
}

/** Plain-text lines for `skill_evolve_status detail=telemetry`. */
export function formatTelemetry(store, config = {}, now = Date.now()) {
  const state = store.state ?? {};
  const t = ensureTelemetry(state, now);
  const budget = budgetStatus(store, config, now);
  const lines = [];
  lines.push(`模型调用遥测（${t.day}）: ${budget.calls} 次调用 · 失败 ${budget.failures} · 重试 ${budget.retries} · 累计耗时 ${seconds(budget.durationMs)}s`);
  lines.push(`tokens: 输入 ${budget.inputTokens} / 输出 ${budget.outputTokens} / 合计 ${budget.totalTokens}（其中 ${budget.estimatedCalls} 次调用为无 usage 时的字符估算值）`);
  lines.push(`今日预算: ${budget.callLimit > 0 ? `调用 ${budget.calls}/${budget.callLimit}` : `调用 ${budget.calls}（不限）`} · ${budget.tokenLimit > 0 ? `tokens ${budget.totalTokens}/${budget.tokenLimit}` : `tokens ${budget.totalTokens}（不限）`} · ${budget.exceeded ? `已达上限（${budget.reason}），自动复盘与手动提案将暂停调用模型` : '未超限'}`);
  const triggers = Object.entries(t.byTrigger ?? {});
  if (triggers.length > 0) {
    lines.push('按触发来源:');
    for (const [name, slot] of triggers)
      lines.push(`- ${name}: ${finiteOrZero(slot.calls)} 次 · 失败 ${finiteOrZero(slot.failures)} · tokens ${finiteOrZero(slot.tokens)} · ${seconds(slot.durationMs)}s`);
  }
  const recent = Array.isArray(t.recent) ? t.recent.slice(-5) : [];
  if (recent.length > 0) {
    lines.push('最近模型调用:');
    for (const r of recent)
      lines.push(`- ${r.at} [${r.trigger}] ${r.provider || '?'}/${r.model || '?'} · attempts=${r.attempts} · ${r.durationMs}ms · tokens=${r.tokens?.total ?? 0}${r.tokens?.estimated ? '（估算）' : ''}${r.error ? ` · ${r.error}` : ''}${r.truncated ? ' · truncated' : ''}`);
  }
  return lines;
}
