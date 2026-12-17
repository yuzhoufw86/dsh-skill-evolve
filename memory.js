/**
 * Memory bridge for dsh-skill-evolve.
 *
 * Writes what the evolution loop learned (a skill it created, a review it
 * ran, a curator pass it applied) into the same user memory the agent reads
 * at session start — so the *next* session inherits the conclusion even when
 * it never loads the skill file.
 *
 * Write path: `ctx.tools.execute()` → `memory_update`. That is the only
 * supported route: `dsh-tool-user-memory` exports no Cordis service, does not
 * export `lib/store.js`, and owns its own cross-process lock, budget eviction
 * and history snapshots. Re-implementing those here would corrupt its state.
 *
 * Every call is best-effort: a missing memory plugin, a disabled tool or a
 * budget overflow degrades to `{ ok: false }` and never throws into the
 * caller (the evolution loop must keep working without memory).
 *
 * @module lib/memory
 */
import { randomUUID } from 'node:crypto';
import { redactSecrets } from './safety.js';

/** Key namespace: every record this plugin writes starts with one of these. */
export const KEY_PREFIX = 'skill-evolve:';

/** Max characters of one memory value before we drop it (profile cap is 8 KiB). */
const MAX_VALUE_CHARS = 1200;

/** Truncate a value to keep the whole user profile under its byte budget. */
function clip(text) {
  const s = String(text ?? '');
  return s.length <= MAX_VALUE_CHARS ? s : `${s.slice(0, MAX_VALUE_CHARS)}…（截断）`;
}

/** One fresh abort signal per batch — `new AbortSignal()` is not constructible. */
function signalFor() {
  return new AbortController().signal;
}

/**
 * Call one memory tool. Returns `{ ok, text, error }`.
 * @param {object} runtime { ctx, logger }
 * @param {string} name tool name (`memory_update` / `memory_get` / `memory_search`)
 * @param {object} args tool arguments
 */
async function callMemoryTool(runtime, name, args) {
  const { ctx, logger } = runtime ?? {};
  const tools = ctx?.tools;
  if (tools?.execute === undefined)
    return { ok: false, error: '当前上下文没有 tools.execute' };
  try {
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }],
      signal: signalFor(),
    });
    // `tools.execute` returns `{results: [{callId, result: {content, isError,
    // error}}]}`. Keep accepting a bare result for a lightweight test/runtime
    // harness, but always unwrap the wrapper the real ToolExecutionPipeline
    // produces.
    const entry = batch?.results?.[0];
    if (entry === undefined || entry === null)
      return { ok: false, error: '工具批次没有返回结果' };
    const res = entry?.result !== undefined && entry?.result !== null ? entry.result : entry;
    if (res.isError === true) {
      const detail = res.error?.message ?? res.content?.[0]?.text ?? 'unknown error';
      logger?.warn?.(`[skill-evolve] ${name} failed: ${detail}`);
      return { ok: false, error: String(detail) };
    }
    const text = Array.isArray(res.content) ? res.content.map((b) => b?.text ?? '').join('') : '';
    return { ok: true, text, value: res.value };
  } catch (error) {
    const message = error?.message ?? String(error);
    logger?.warn?.(`[skill-evolve] ${name} crashed: ${message}`);
    return { ok: false, error: message };
  }
}

/**
 * Write one record. Fire-and-forget friendly — never throws.
 *
 * @param {object} runtime { ctx, store, config, signals, logger }
 * @param {string} suffix key suffix, e.g. `skill/create/my-skill`
 * @param {string|object} value string, or an object that gets JSON-stringified
 * @param {object} [opts] { scope = 'global', agent = null }
 * @returns {Promise<{ok: boolean, key?: string, error?: string}>}
 */
export async function writeMemory(runtime, suffix, value, { scope = 'global', agent = null } = {}) {
  const key = `${KEY_PREFIX}${suffix}`;
  // Memory is synchronized to the user profile: credential-shaped strings are
  // scrubbed here, the last boundary before anything leaves the plugin store.
  const text = clip(redactSecrets(typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
  const memo = runtime?.store?.state?.memoryWrites;
  // Idempotent: an unchanged record must not rewrite the user profile on
  // every review pass (it would also burn the memory plugin's budget).
  if (memo !== null && typeof memo === 'object' && memo[key] === text) {
    runtime?.logger?.info?.(`[skill-evolve] memory unchanged, skipped: ${key}`);
    return { ok: true, key, skipped: true };
  }
  const args = { key, value: text, mode: 'set', scope };
  if (scope === 'workspace') {
    if (agent === null)
      return { ok: false, key, error: 'scope=workspace 需要 agent 上下文' };
    args.agent = agent;
  }
  const res = await callMemoryTool(runtime, 'memory_update', args);
  if (res.ok) {
    if (memo !== null && typeof memo === 'object') {
      memo[key] = text;
      const keys = Object.keys(memo);
      if (keys.length > 500) {
        for (const stale of keys.slice(0, keys.length - 500))
          delete memo[stale];
      }
      runtime?.store?.saveState?.();
    }
    runtime?.store?.audit?.({ op: 'memory.write', skill: '', key });
    runtime?.logger?.info?.(`[skill-evolve] memory written: ${key}`);
  }
  return { ok: res.ok, key, ...(res.ok ? {} : { error: res.error }) };
}

/**
 * One memory record per applied skill write.
 * Deliberately per-skill rather than per-proposal so a session can find
 * "when did I learn X" without reading the audit log.
 */
export function writeSkillMemory(runtime, skill, { scope = 'global', agent = null } = {}) {
  const suffix = `skill/${skill?.action ?? 'apply'}/${skill?.name ?? 'unknown'}`;
  const body = [
    `# ${skill?.name ?? '(unknown)'}`,
    '',
    `action: ${skill?.action ?? 'apply'}`,
    `description: ${skill?.description ?? ''}`,
    skill?.category ? `category: ${skill.category}` : '',
    skill?.rationale ? `why: ${skill.rationale}` : '',
    skill?.proposalId ? `proposal: ${skill.proposalId}` : '',
    '',
    `learned at ${new Date().toISOString()} by dsh-skill-evolve.`,
    'The full procedure lives in the skill file; this record exists so a later session knows the skill was learned and why.',
  ].filter((line) => line !== '').join('\n');
  return writeMemory(runtime, suffix, body, { scope, agent });
}

/** One memory record per automatic review pass that produced something. */
export function writeReviewMemory(runtime, agentId, review, { scope = 'global', agent = null } = {}) {
  const suffix = `review/${agentId ?? 'unknown'}/${Date.now().toString(36)}`;
  const body = [
    '# 自动复盘',
    '',
    `agent: ${agentId ?? 'unknown'}`,
    `at: ${new Date().toISOString()}`,
    `skills: ${(review?.skills ?? []).map((s) => `${s.action}:${s.name}`).join(', ') || '（无）'}`,
    review?.pending ? `parked proposal: ${review.pending}` : '',
    review?.reason ? `reason: ${review.reason}` : '',
  ].filter((line) => line !== '').join('\n');
  return writeMemory(runtime, suffix, body, { scope, agent });
}

/** One memory record per curator pass that mutated the library. */
export function writeCuratorMemory(runtime, summary, { scope = 'global', agent = null } = {}) {
  const suffix = `curator/${Date.now().toString(36)}`;
  const body = [
    '# 技能库策展',
    '',
    `at: ${new Date().toISOString()}`,
    `flagged: ${(summary?.flagged ?? []).length}`,
    `archived: ${(summary?.actions ?? []).filter((a) => a.op !== 'create-umbrella').length}`,
    `created umbrellas: ${(summary?.actions ?? []).filter((a) => a.op === 'create-umbrella').length}`,
    `failures: ${(summary?.failures ?? []).length}`,
    ...(summary?.actions ?? []).slice(0, 10).map((a) => `- ${a.op} ${a.from ?? a.skill ?? ''}${a.into ? ` → ${a.into}` : ''}`),
  ].filter((line) => line !== '').join('\n');
  return writeMemory(runtime, suffix, body, { scope, agent });
}

/**
 * Read back the memory records this plugin has written.
 * @returns {Promise<{ok: boolean, text?: string, error?: string}>}
 */
export async function readMemoryIndex(runtime, query = KEY_PREFIX) {
  const res = await callMemoryTool(runtime, 'memory_get', { query, limit: 100, includeStale: false });
  return res.ok ? { ok: true, text: res.text } : { ok: false, error: res.error };
}

/**
 * Whether the memory backend is reachable at all (used by the status tool).
 */
export async function memoryAvailable(runtime) {
  const res = await callMemoryTool(runtime, 'memory_get', { query: KEY_PREFIX, limit: 1 });
  return res.ok ? { available: true, error: null } : { available: false, error: res.error ?? '未知错误' };
}
