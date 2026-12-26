/**
 * SignalCollector — the observation layer.
 *
 * Hermes' self-evolution rests on two inputs: (1) an explicit `/learn`
 * command where the user says "remember this workflow", and (2) a
 * background review that runs every N tool iterations and looks at what the
 * agent just did. Both need the same primitive: *a digest of what happened*.
 *
 * This module provides that primitive for DSH:
 *   - `tools/result` hook      → tool failures, repeated calls, tool chains
 *   - `agent/turn-stopping`    → turn boundaries (used to flush/roll digests)
 *   - `buildSessionDigest()`   → reads a live session's event log and turns
 *                                it into a compact workflow narrative
 *
 * Nothing here ever writes to disk on its own: signals are appended to the
 * plugin's signal log and the decision to turn them into a skill belongs to
 * the proposal stage.
 */

import { redactSecrets } from './safety.js';

/** How many identical calls in a row count as "the agent kept retrying". */
const REPEAT_THRESHOLD = 3;
/** How many identical tool-error signatures count as a failure pattern. */
const FAILURE_THRESHOLD = 2;
/** A tool chain (a→b→c) seen this many times is a reusable workflow. */
const CHAIN_THRESHOLD = 3;
/** Only a full window of this many tool calls is considered a chain. */
const CHAIN_WINDOW = 6;
/** A chain repeating one or two tool names (e.g. pwsh>pwsh) is not a workflow. */
const CHAIN_MIN_DISTINCT = 3;
/** Cap on how many signals of one kind we keep per window. */
const MAX_PER_KIND = 40;
/** Default agents whose signals are unattributable and therefore dropped. */
const DEFAULT_IGNORE_AGENTS = '^unknown$';

/** Tool names that mean "an agent loaded a skill". */
const SKILL_LOAD_TOOLS = new Set(['skill', 'skills', 'skill_load', 'skill_view']);

/**
 * Bookkeeping / plugin-administration tools. Repeating these is normal
 * housekeeping (loading a skill, reading a handoff note, touching memory or
 * re-listing plugins), not a retry worth a `tool-repeat` signal. Kept separate
 * from READONLY_TOOLS so errors from them still flow through the failure path.
 */
const BOOKKEEPING_TOOLS = new Set([
  'plugin_manager', 'memory_update', 'memory_write', 'handoff_read', 'handoff_append',
  'todo_write', 'ask_user_question', 'decompress',
  'skill_evolve_curate', 'skill_evolve_scan', 'skill_evolve_learn',
  'skill_evolve_review', 'skill_evolve_rollback', 'skill_memory_update',
]);

/**
 * Read-only / status / inspection tools. Repeating one of these is normal
 * agent bookkeeping (reading a file, querying state), not a retry worth
 * turning into a `tool-repeat` proposal signal. Excluding them keeps the
 * signal window from being flooded with session bookkeeping noise — observed
 * live at ~69% of `tool-repeat` (see review-round-025). Errors from these
 * tools still flow through the failure path above, so real problems are not
 * masked.
 */
const READONLY_TOOLS = new Set([
  // file inspection
  'read', 'grep', 'glob',
  // harness / plugin status & memory inspection
  'cordis_inspect', 'get_goal', 'skill_evolve_status', 'memory_get', 'memory_search',
  'memory_status', 'job_list', 'job_output', 'list_agents', 'list_subagent_models',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'acp_status', 'acp_cache', 'search_context',
  // delivery / display (no side effect on state)
  'present', 'wait_agent',
]);

/** Default consecutive tool failures that count as a failure streak. */
const DEFAULT_FAILURE_STREAK = 3;

/** Short user replies that signal "the previous behaviour was wrong". */
const CORRECTION_PATTERNS = [
  /不对(?!劲)|不是这样|不是这个意思|搞错了|弄错了|说错了|错了[，,。.!！\s]|应该是这样|不该这样|不要这样|别这样(?:做|写|改)?|别再(?:这样|这么|用)|下次不要|以后不要|记住别|重来(?:一遍)?|纠正一下|纠正你|你理解错|理解错了|不是让你|谁让你|你怎么又|为什么不按|我没让你|不要自作主张|谁叫你|谁让你改/,
  /\b(?:no[,.]?\s+(?:that's|that is|you're|you are|it's|it is)\s+(?:wrong|not right)|that's wrong|that is wrong|not what i (?:asked|meant|wanted|said)|you misunderstood|i said (?:not|don'?t|do not)|don'?t do that again|never do that again|wrong[,.]?\s+(?:it|that)\s+should|why did you (?:do|write|change) that|stop doing that|i didn'?t ask (?:you )?to)\b/i,
];

/** Heuristic: does this user message look like a correction of the agent's behaviour? */
export function detectCorrection(text) {
  const s = String(text ?? '').trim();
  if (s === '' || s.length > 1200) return false;
  return CORRECTION_PATTERNS.some((re) => re.test(s));
}

/** Extract the loaded skill name from a skill-loading tool call. */
function skillLoadName(toolName, args) {
  if (!SKILL_LOAD_TOOLS.has(toolName))
    return null;
  if (args === null || typeof args !== 'object')
    return null;
  const candidate = args.name ?? args.skill ?? args.skill_name ?? args.id;
  if (typeof candidate !== 'string')
    return null;
  const trimmed = candidate.trim();
  return trimmed === '' ? null : trimmed;
}

/** Normalize an error message into a stable signature for grouping. */
export function errorSignature(message) {
  const s = String(message ?? '').toLowerCase();
  return s
    .replace(/[0-9a-f]{8,}/g, '#')
    .replace(/\d+/g, '#')
    .replace(/['"`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/** Extract a short, human-readable argument fingerprint of a tool call. */
export function argumentFingerprint(args) {
  if (args === undefined || args === null)
    return '';
  if (typeof args === 'string')
    return args.slice(0, 120);
  try {
    const keys = Object.keys(args).sort();
    return keys.map((k) => `${k}=${shortValue(args[k])}`).join(' ').slice(0, 160);
  } catch {
    return '';
  }
}

function shortValue(v) {
  if (v === undefined || v === null)
    return '';
  if (typeof v === 'string')
    return v.length > 40 ? `${v.slice(0, 40)}…` : v;
  if (typeof v === 'number' || typeof v === 'boolean')
    return String(v);
  if (Array.isArray(v))
    return `[${v.length}]`;
  return '{…}';
}

export class SignalCollector {
  /**
   * @param {object} opts { store, config, logger }
   */
  constructor({ store, config, logger, monitor = null }) {
    this.store = store;
    this.config = config;
    this.logger = logger;
    /** Optional post-apply regression monitor fed with every tool outcome. */
    this.monitor = monitor;
    /** agent id → consecutive failed tool calls */
    this.failureStreaks = new Map();
    /** agent id → last user message text already checked for correction wording */
    this.correctionSeen = new Map();
    /** @type {Map<string, {count:number, lastAt:number, firstAt:number, samples:string[]}>} */
    this.failures = new Map();
    /** @type {Map<string, {count:number, lastAt:number, samples:string[]}>} */
    this.repeats = new Map();
    /** @type {Map<string, {count:number, lastAt:number, chain:string[]}>} */
    this.chains = new Map();
    /** tool name → recent tool names, for chain detection */
    this.recentTools = [];
    /** agent id → rolling turn counter */
    this.turnCounts = new Map();
    /** agent id → collected signals for the current window */
    this.window = new Map();
    this.enabled = config.enabled !== false;
    this.maxPerKind = Number(config.maxSignalsPerKind) > 0 ? Number(config.maxSignalsPerKind) : MAX_PER_KIND;
    // Signals from unattributable agents (the literal 'unknown') or from
    // agents matched by operator-configured regexes are dropped in push().
    // Default only excludes 'unknown'; `^session-` can be configured by an
    // operator who wants review-only sessions excluded, at the cost of also
    // excluding real task sessions (their agent ids share the prefix).
    const rawIgnore = config.signalIgnoreAgents === undefined ? DEFAULT_IGNORE_AGENTS : config.signalIgnoreAgents;
    const parts = Array.isArray(rawIgnore) ? rawIgnore : String(rawIgnore ?? '').split(',');
    this.agentExclusions = [];
    for (const part of parts) {
      const pattern = String(part ?? '').trim();
      if (pattern === '')
        continue;
      try {
        this.agentExclusions.push(new RegExp(pattern));
      } catch (error) {
        this.logger?.warn?.(`[skill-evolve] invalid signalIgnoreAgents pattern ${pattern}: ${error?.message ?? error}`);
      }
    }
  }

  /** Attach to the DSH runtime. Safe to call once. */
  attach(ctx) {
    const disposers = [];
    disposers.push(ctx.on('tools/result', (exec, result) => {
      try {
        this.onToolResult(exec, result);
      } catch (error) {
        this.logger?.warn?.(`skill-evolve signal capture failed: ${error?.message ?? error}`);
      }
    }));
    disposers.push(ctx.on('agent/turn-stopping', (payload) => {
      try {
        this.onTurnStopping(payload);
      } catch (error) {
        this.logger?.warn?.(`skill-evolve turn hook failed: ${error?.message ?? error}`);
      }
    }));
    // `agent/request-error` is a waterfall event: the handler must return the
    // next handler's action, otherwise the error path is swallowed.
    disposers.push(ctx.on('agent/request-error', async (payload, next) => {
      try {
        const message = payload?.failure?.message ?? 'unknown error';
        this.push(payload?.agent?.id, {
          kind: 'request-error',
          tool: 'request',
          signature: errorSignature(message),
          detail: String(message).slice(0, 300),
        });
      } catch {
        // never break the error path
      }
      if (typeof next === 'function')
        return await next();
      return undefined;
    }));
    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          if (typeof dispose === 'function')
            dispose();
        } catch {}
      }
    };
  }

  /** Called for every tool result. */
  onToolResult(exec, result) {
    if (!this.enabled)
      return;
    const toolName = exec?.name ?? 'unknown';
    const agentId = exec?.agent?.id ?? 'unknown';
    const isError = result?.isError === true || (result?.error !== undefined && result?.error !== null);
    const rawMessage = isError ? (result?.error?.message ?? result?.error ?? 'unknown error') : '';

    // A real skill load is the only trustworthy "used" evidence the plugin
    // has. Record it *before* the failure branch: a skill that loads fine and
    // then fails inside its procedure still counts as used.
    if (!isError) {
      const loaded = skillLoadName(toolName, exec?.arguments);
      if (loaded !== null) {
        try {
          this.store.recordUse(loaded, { source: 'load', agentId });
          this.monitor?.onSkillUsed?.(loaded, { agentId });
        } catch (error) {
          this.logger?.warn?.(`skill-evolve recordUse failed: ${error?.message ?? error}`);
        }
      }
    }

    // Feed the post-apply regression monitor every outcome (failures included).
    try {
      this.monitor?.recordOutcome?.({ toolName, agentId, isError, errorMessage: String(rawMessage ?? '').slice(0, 200) });
    } catch (error) {
      this.logger?.warn?.(`skill-evolve outcome monitor failed: ${error?.message ?? error}`);
    }

    // Consecutive failures accelerate the next review; one signal per streak.
    if (isError) {
      const streakThreshold = Number(this.config.failureStreakThreshold) > 0 ? Number(this.config.failureStreakThreshold) : DEFAULT_FAILURE_STREAK;
      const consecutive = (this.failureStreaks.get(agentId) ?? 0) + 1;
      this.failureStreaks.set(agentId, consecutive);
      if (consecutive >= streakThreshold) {
        this.push(agentId, {
          kind: 'failure-streak',
          tool: toolName,
          signature: `consecutive-failures:${streakThreshold}`,
          detail: `连续 ${consecutive} 次工具调用失败（最后一次 ${toolName}: ${String(rawMessage).slice(0, 200)}）`,
          count: consecutive,
        });
        this.failureStreaks.set(agentId, 0);
      }
    } else {
      this.failureStreaks.set(agentId, 0);
    }

    // Track the tool chain for repeated-workflow detection. Only a full
    // six-call window with at least three distinct tools is a workflow: a
    // single repeated shell/read command (pwsh>pwsh>pwsh) is execution
    // bookkeeping, not a reusable chain, and previously flooded the signal
    // window (live observation: pwsh×6 chains alone were ~28% of all signals).
    this.recentTools.push(toolName);
    if (this.recentTools.length > CHAIN_WINDOW)
      this.recentTools.shift();
    const chainKey = this.recentTools.join('>');
    if (this.recentTools.length === CHAIN_WINDOW
      && new Set(this.recentTools).size >= CHAIN_MIN_DISTINCT) {
      const chain = this.chains.get(chainKey) ?? { count: 0, lastAt: Date.now(), chain: [...this.recentTools] };
      chain.count += 1;
      chain.lastAt = Date.now();
      this.chains.set(chainKey, chain);
      if (chain.count >= CHAIN_THRESHOLD) {
        this.push(agentId, {
          kind: 'tool-chain',
          tool: chainKey,
          signature: chainKey,
          detail: `工具链重复 ${chain.count} 次：${chainKey}`,
          count: chain.count,
        });
        chain.count = 0; // don't spam; reset after reporting
      }
    }

    if (isError) {
      const message = result?.error?.message ?? result?.error ?? 'unknown error';
      const sig = errorSignature(message);
      const rec = this.failures.get(sig) ?? { count: 0, lastAt: Date.now(), firstAt: Date.now(), samples: [] };
      rec.count += 1;
      rec.lastAt = Date.now();
      if (rec.samples.length < 3)
        rec.samples.push(`${toolName}: ${String(message).slice(0, 200)}`);
      this.failures.set(sig, rec);
      if (rec.count >= FAILURE_THRESHOLD) {
        this.push(agentId, {
          kind: 'tool-failure',
          tool: toolName,
          signature: sig,
          detail: `同一错误出现 ${rec.count} 次 → ${rec.samples.join(' | ')}`,
          count: rec.count,
        });
      }
      return;
    }

    // Success path: detect repeated identical calls (the agent retrying a
    // read-only call, or re-running the same command). Read-only / status
    // tools are excluded: repeating them is bookkeeping, not a retry signal.
    if (READONLY_TOOLS.has(toolName) || BOOKKEEPING_TOOLS.has(toolName))
      return;
    const fp = argumentFingerprint(exec?.arguments);
    const key = `${toolName}::${fp}`;
    const rec = this.repeats.get(key) ?? { count: 0, lastAt: Date.now(), samples: [] };
    rec.count += 1;
    rec.lastAt = Date.now();
    this.repeats.set(key, rec);
    if (rec.count >= REPEAT_THRESHOLD) {
      this.push(agentId, {
        kind: 'tool-repeat',
        tool: toolName,
        signature: key,
        detail: `同一调用重复 ${rec.count} 次：${toolName} ${fp}`,
        count: rec.count,
      });
      rec.count = 0;
    }
  }

  /** Called at the end of every agent turn. */
  onTurnStopping(payload) {
    if (!this.enabled)
      return;
    const agentId = payload?.agent?.id ?? 'unknown';
    const count = (this.turnCounts.get(agentId) ?? 0) + 1;
    this.turnCounts.set(agentId, count);
    this.recentTools = [];
    // User corrections are strong evidence that the previous behaviour failed.
    const text = lastUserMessage(payload?.agent);
    if (text !== '' && this.correctionSeen.get(agentId) !== text) {
      this.correctionSeen.set(agentId, text);
      if (detectCorrection(text))
        this.push(agentId, { kind: 'user-correction', tool: 'user', signature: 'user-correction', detail: `用户纠正：${text.slice(0, 240)}`, count: 1 });
    }
  }

  /** True when the configured patterns say this agent's signals are noise. */
  #signalAgentExcluded(agentId) {
    if (!this.agentExclusions.length)
      return false;
    const id = String(agentId ?? '');
    return this.agentExclusions.some((re) => re.test(id));
  }

  /** Record one signal (bounded per kind). */
  push(agentId, signal) {
    if (this.#signalAgentExcluded(agentId))
      return null;
    const rec = {
      at: Date.now(),
      agentId,
      kind: signal.kind,
      tool: redactSecrets(signal.tool),
      signature: redactSecrets(signal.signature),
      detail: redactSecrets(signal.detail),
      count: signal.count ?? 1,
    };
    this.store.addSignal(rec);
    const list = this.window.get(agentId) ?? [];
    list.push(rec);
    const sameKind = list.filter((s) => s.kind === rec.kind);
    if (sameKind.length > this.maxPerKind)
      list.splice(list.indexOf(sameKind[0]), 1);
    this.window.set(agentId, list);
    return rec;
  }

  /** Signals collected for one agent (or all agents). */
  signalsFor(agentId) {
    if (agentId === undefined || agentId === null || agentId === 'all')
      return this.store.state.signals ?? [];
    return this.window.get(agentId) ?? [];
  }

  /**
   * Build a compact digest from signals for the LLM prompt. Grouped by kind
   * and signature so the model sees *patterns*, not a wall of events.
   */
  buildDigest(signals, { maxChars = 6000 } = {}) {
    const groups = new Map();
    for (const s of signals) {
      const key = `${s.kind}|${s.signature}`;
      const g = groups.get(key) ?? { kind: s.kind, signature: s.signature, count: 0, details: [] };
      g.count += s.count ?? 1;
      if (g.details.length < 2)
        g.details.push(redactSecrets(s.detail));
      groups.set(key, g);
    }
    const lines = [];
    let index = 0;
    for (const g of groups.values()) {
      index += 1;
      lines.push(`${index}. [${g.kind}] ${redactSecrets(g.signature)} ×${g.count}\n   ${g.details.join('\n   ')}`);
    }
    let text = redactSecrets(lines.join('\n'));
    if (text.length > maxChars)
      text = `${text.slice(0, maxChars)}\n…（已截断，共 ${groups.size} 组信号）`;
    return text === '' ? '（本次窗口没有足够的信号）' : text;
  }
}

/**
 * Build a workflow narrative from a live DSH session.
 *
 * The source of truth is the session's derived messages
 * (`agent.session.deriveMessages()`), the same primitive `dsh-turn-reviewer`
 * uses. The event log is only a fallback for sessions that do not implement
 * it. The result is a compact "what we just did" transcript — the DSH
 * analogue of Hermes' `/learn` digest.
 *
 * @param {object} agent the DSH agent object (`exec.agent`)
 * @param {object} opts { maxChars, maxTurns }
 */
export function buildSessionDigest(agent, { maxChars = 12000, maxTurns = 60 } = {}) {
  const messages = deriveMessages(agent);
  if (messages.length > 0) {
    const conversation = messages.filter(
      (m) => m && typeof m === 'object' && ['user', 'assistant', 'tool'].includes(m.role),
    );
    const tail = conversation.slice(-maxTurns);
    const lines = [];
    for (const message of tail) {
      const text = blocksToText(message.content).trim();
      if (text === '')
        continue;
      const tag = message.role === 'tool' ? '工具结果' : message.role === 'user' ? '用户' : '助手';
      lines.push(`[${tag}] ${text}`);
    }
    if (lines.length === 0)
      return '';
    const omitted = conversation.length - tail.length;
    const header = omitted > 0 ? `（此前 ${omitted} 条消息已省略）\n` : '';
    let text = header + lines.join('\n\n');
    if (text.length > maxChars)
      text = `…（前文已截断）\n${text.slice(-maxChars)}`;
    return redactSecrets(text);
  }
  return buildEventDigest(agent, { maxChars, maxTurns });
}

/**
 * The latest user message of a live session (redacted, bounded). Used for
 * correction detection without relying on any private event payload.
 */
export function lastUserMessage(agent) {
  const messages = deriveMessages(agent);
  if (messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message?.role !== 'user') continue;
      const text = blocksToText(message.content).trim();
      if (text !== '') return redactSecrets(text).slice(0, 4000);
    }
    return '';
  }
  let events = [];
  try {
    events = typeof agent?.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : (agent?.session?.events ?? []);
  } catch {
    events = [];
  }
  if (!Array.isArray(events)) return '';
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      const text = blocksToText(event.data.content).trim();
      return text === '' ? '' : redactSecrets(text).slice(0, 4000);
    }
  }
  return '';
}

/** Read the session's derived messages, if the session implements them. */
function deriveMessages(agent) {
  try {
    const messages = agent?.session?.deriveMessages?.();
    return Array.isArray(messages) ? messages : [];
  } catch {
    return [];
  }
}

/** Render one message's content blocks as plain text. */
function blocksToText(content) {
  if (typeof content === 'string')
    return content;
  if (!Array.isArray(content))
    return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object')
      continue;
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text.trim() !== '')
          parts.push(block.text);
        break;
      case 'tool-call': {
        const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '');
        parts.push(`[调用 ${block.name ?? '?'} ${String(args).slice(0, 400)}]`);
        break;
      }
      case 'image':
        parts.push('[图片]');
        break;
      case 'file':
        parts.push('[文件]');
        break;
      default:
        break;
    }
  }
  return parts.join('\n');
}

/** Fallback: render the raw session event log (older sessions). */
function buildEventDigest(agent, { maxChars, maxTurns }) {
  const session = agent?.session;
  let events = [];
  try {
    events = typeof session?.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : (session?.events ?? []);
  } catch {
    events = [];
  }
  if (!Array.isArray(events))
    return '';
  const turns = [];
  for (const event of events) {
    if (!event || typeof event !== 'object')
      continue;
    if (event.type === 'user/message') {
      const message = event.data;
      if (!message || message.source?.kind !== 'user')
        continue;
      const text = blocksToText(message.content);
      if (text !== '')
        turns.push(`[用户] ${text}`);
    } else if (event.type === 'assistant/message') {
      const message = event.data?.message;
      if (!message)
        continue;
      const text = blocksToText(message.content);
      if (text !== '')
        turns.push(`[助手] ${text}`);
    } else if (event.type === 'tool/call') {
      const call = event.data;
      if (!call?.name)
        continue;
      turns.push(`[工具] ${call.name} ${argumentFingerprint(call.arguments)}`);
    }
  }
  const trimmed = turns.slice(-maxTurns);
  let text = trimmed.join('\n');
  if (text.length > maxChars)
    text = `…（前文已截断）\n${text.slice(-maxChars)}`;
  return redactSecrets(text);
}
