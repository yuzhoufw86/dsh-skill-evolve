/**
 * AutoEvolver — Hermes' automatic background review, ported to DSH.
 *
 * Hermes does not wait for a human to type `/learn`. It counts tool
 * iterations inside a turn (`creation_nudge_interval`, default 10) and, once
 * the count crosses the threshold, a background thread re-reads what the
 * agent just did and — with a whitelisted `skill_manage` and auto-approved
 * writes — turns a stable workflow into a skill. Memory follows the same
 * shape (`turns_since_memory` → `memoryReviewInterval`).
 *
 * This module is the DSH port of that trigger:
 *
 *   1. **count**   — `tools/result` increments a per-agent iteration counter;
 *   2. **trigger** — `agent/turn-stopping` checks the counter, the signal
 *      window and the busy set; if everything lines up it starts **one**
 *      review pass;
 *   3. **review**  — the pass is fire-and-forget (the turn never waits for a
 *      model call): it builds a digest of what just happened, asks the model
 *      for a JSON proposal, validates it on the host and then either
 *      **writes** it (`autoApply: true`) or **parks** it as a pending
 *      proposal that one tool call can apply later.
 *
 * The safety difference from Hermes stays intact: the model never touches
 * the filesystem. It returns JSON; the host validates, backs up, writes and
 * audits.
 *
 * @module lib/autoevolve
 */
import { randomBytes } from 'node:crypto';
import { buildProposalPrompt } from './prompts.js';
import { buildSessionDigest, detectCorrection, lastUserMessage } from './signals.js';
import { writeReviewMemory } from './memory.js';
import {
  applyProposal, callModelResilient, extractJSON, resolveModel, validateProposal,
} from './propose.js';
import { MAX_SKILL_SECTIONS, PLUGIN_ID, skillHash, topSectionCount } from './store.js';
import { budgetStatus, recordModelCall } from './telemetry.js';

/** The proposal model is a JSON machine — one sentence, no prose. */
const SYSTEM_PROMPT = '你是一个技能作者。只输出 JSON。';

/** Default window (hours) the automatic review looks back at. */
const DEFAULT_WINDOW_HOURS = 24;

/** Default number of tool iterations between two automatic reviews. */
const DEFAULT_INTERVAL = 15;

/** Tools whose presence means the agent can turn a review into a skill. */
const SKILL_MANAGEMENT_TOOLS = new Set([
  'skill', 'skills', 'skill_manage', 'skill_manage_tool',
  'skill_evolve_learn', 'skill_evolve_scan',
  'skill_evolve_apply_pending', 'skill_evolve_curate',
]);

/** Read an agent's visible tool names, or `null` when the runtime hides them. */
function agentToolNames(agent) {
  for (const candidate of [agent?.validToolNames, agent?.toolNames]) {
    if (Array.isArray(candidate))
      return candidate.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
    if (candidate instanceof Set)
      return [...candidate];
  }
  // `agent.tools` may be a runtime manager, not a name list — only trust it
  // when it is clearly a collection of names.
  if (Array.isArray(agent?.tools))
    return agent.tools.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
  if (agent?.tools instanceof Map)
    return [...agent.tools.keys()];
  if (agent?.tools instanceof Set)
    return [...agent.tools];
  return null;
}

/**
 * Whether this agent can act on a review at all. When the runtime does not
 * expose tool names we cannot know, so we allow the review (never block on
 * a missing field). When it does and none of the skill tools are visible, a
 * review would only burn a model call for nothing.
 */
export function supportsSkillManagement(agent) {
  const names = agentToolNames(agent);
  if (names === null || names.length === 0)
    return true;
  return names.some((name) => SKILL_MANAGEMENT_TOOLS.has(name));
}

/**
 * The automatic half of the self-evolution loop.
 */
export class AutoEvolver {
  /**
   * @param {object} opts { ctx, store, config, signals, logger }
   */
  constructor({ ctx, store, config, signals, logger }) {
    this.ctx = ctx;
    this.store = store;
    this.config = config ?? {};
    this.signals = signals;
    this.logger = logger;
    /** @type {Map<string, number>} agent id → tool iterations since the last review */
    this.iterations = new Map();
    /** @type {Map<string, number>} agent id → consecutive failed tool calls */
    this.failureStreaks = new Map();
    /** @type {Map<string, number>} agent id → user corrections since the last review */
    this.corrections = new Map();
    /** @type {Map<string, string>} agent id → last user message already checked */
    this.lastUserText = new Map();
    /** @type {Set<string>} agent ids with a review currently running */
    this.busy = new Set();
    this.enabled = this.config.enabled !== false && this.config.autoEvolve === true;
    this.interval = Number(this.config.nudgeInterval) > 0 ? Number(this.config.nudgeInterval) : DEFAULT_INTERVAL;
    this.minSignals = Number(this.config.minSignals) > 0 ? Number(this.config.minSignals) : 2;
    this.windowHours = Number(this.config.autoEvolveWindowHours) > 0
      ? Number(this.config.autoEvolveWindowHours)
      : DEFAULT_WINDOW_HOURS;
    this.minReviewGapMs = (Number(this.config.minReviewGapMinutes) > 0
      ? Number(this.config.minReviewGapMinutes)
      : 10) * 60 * 1000;
    this.maxReviewsPerDay = Number(this.config.maxReviewsPerDay) > 0
      ? Number(this.config.maxReviewsPerDay)
      : 12;
    this.timeoutMs = Number(this.config.reviewTimeoutMs) > 0 ? Number(this.config.reviewTimeoutMs) : 120000;
    this.retries = Number(this.config.reviewRetries) >= 0 ? Number(this.config.reviewRetries) : 1;
    this.failureStreakThreshold = Number(this.config.failureStreakThreshold) > 0 ? Number(this.config.failureStreakThreshold) : 3;
    /** @type {Map<string, number>} agent id → start of its last review */
    this.lastReviewAt = new Map();
    this.reviewsToday = 0;
    this.dayKey = new Date().toISOString().slice(0, 10);
  }

  /** Attach to the DSH runtime. Safe to call once; a no-op when disabled. */
  attach() {
    if (!this.enabled) {
      this.logger?.info?.('[skill-evolve] auto review disabled');
      return;
    }
    this.ctx.on('tools/result', (exec, result) => {
      try {
        this.onToolResult(exec, result);
      } catch (error) {
        this.logger?.warn?.(`[skill-evolve] auto counter failed: ${error?.message ?? error}`);
      }
    });
    this.ctx.on('agent/turn-stopping', (payload) => {
      try {
        this.onTurnStopping(payload);
      } catch (error) {
        this.logger?.warn?.(`[skill-evolve] auto trigger failed: ${error?.message ?? error}`);
      }
    });
    this.logger?.info?.(
      `[skill-evolve] auto review on: every ${this.interval} tool iterations, `
      + `≥${this.minSignals} signals in ${this.windowHours}h, autoApply=${this.config.autoApply === true}`,
    );
  }

  /** One tool call = one iteration; a failure extends the failure streak. */
  onToolResult(exec, result) {
    const agentId = exec?.agent?.id;
    if (!agentId)
      return;
    this.iterations.set(agentId, (this.iterations.get(agentId) ?? 0) + 1);
    const isError = result?.isError === true || (result?.error !== undefined && result?.error !== null);
    this.failureStreaks.set(agentId, isError ? (this.failureStreaks.get(agentId) ?? 0) + 1 : 0);
  }

  /** Decide whether this turn boundary starts an automatic review. */
  onTurnStopping(payload) {
    if (!this.enabled)
      return;
    const agent = payload?.agent;
    const agentId = agent?.id;
    if (!agent || !agentId)
      return;
    // P1 accelerated triggers: a user correction or a streak of tool failures
    // is strong evidence even when the iteration count is below the interval.
    const userText = lastUserMessage(agent);
    if (userText !== '' && this.lastUserText.get(agentId) !== userText) {
      this.lastUserText.set(agentId, userText);
      if (detectCorrection(userText))
        this.corrections.set(agentId, (this.corrections.get(agentId) ?? 0) + 1);
    }
    const streak = this.failureStreaks.get(agentId) ?? 0;
    const correctionCount = this.corrections.get(agentId) ?? 0;
    const count = this.iterations.get(agentId) ?? 0;
    const trigger = correctionCount > 0 ? 'correction' : streak >= this.failureStreakThreshold ? 'failure-streak' : count >= this.interval ? 'interval' : null;
    if (trigger === null)
      return;
    // A review already running: keep the count so the next boundary retries
    // instead of silently dropping the accumulated iterations.
    if (this.busy.has(agentId))
      return;
    if (payload?.stopReason === 'interrupted' || payload?.stopReason === 'aborted')
      return;
    const gate = this.#gate(agentId);
    if (!gate.ok) {
      this.logger?.info?.(`[skill-evolve] auto review held: ${gate.reason}`);
      return;
    }
    // Reset only once the review is actually allowed to start: a long turn
    // must not queue a burst of reviews.
    this.iterations.set(agentId, 0);
    if (trigger === 'correction') this.corrections.set(agentId, 0);
    if (trigger === 'failure-streak') this.failureStreaks.set(agentId, 0);
    if (!supportsSkillManagement(agent)) {
      this.logger?.info?.('[skill-evolve] auto review skipped: agent has no skill-management tool');
      return;
    }
    this.#markReviewStart(agentId);
    // Fire-and-forget — the turn must never wait for a model call.
    void this.review(agent, agentId, { trigger });
  }

  /** Cooldown + daily-cap admission check. */
  #gate(agentId) {
    const now = Date.now();
    const last = this.lastReviewAt.get(agentId) ?? 0;
    if (now - last < this.minReviewGapMs) {
      const waitMinutes = Math.ceil((this.minReviewGapMs - (now - last)) / 60000);
      return { ok: false, reason: `冷却中，约 ${waitMinutes} 分钟后可再复盘` };
    }
    const day = new Date(now).toISOString().slice(0, 10);
    if (this.dayKey !== day) {
      this.dayKey = day;
      this.reviewsToday = 0;
    }
    if (this.reviewsToday >= this.maxReviewsPerDay)
      return { ok: false, reason: `今日自动复盘已达上限 ${this.maxReviewsPerDay} 次` };
    return { ok: true };
  }

  #markReviewStart(agentId) {
    this.lastReviewAt.set(agentId, Date.now());
    this.reviewsToday += 1;
  }

  /**
   * Run one review pass: digest → model → validate → write or park.
   * @param {object} agent the DSH agent that just finished a turn
   * @param {string} agentId
   */
  async review(agent, agentId, { trigger = 'interval' } = {}) {
    this.busy.add(agentId);
    try {
      const since = Date.now() - this.windowHours * 60 * 60 * 1000;
      // Only this agent's own signals — another agent's failures must not
      // make this session look like it needs a skill.
      const windowSignals = this.store.signalsSince(since, agentId === 'unknown' ? undefined : agentId);
      if (windowSignals.length < this.minSignals && trigger === 'interval') {
        this.logger?.info?.(
          `[skill-evolve] auto review skipped: ${windowSignals.length} signals < ${this.minSignals}`,
        );
        return null;
      }
      const budget = budgetStatus(this.store, this.config);
      if (budget.exceeded) {
        this.store.audit({
          op: 'auto-evolve.skipped',
          skill: '',
          trigger,
          reason: `模型预算已用尽：${budget.reason}`,
        });
        this.logger?.warn?.(`[skill-evolve] auto review skipped: ${budget.reason}`);
        return null;
      }

      const digest = buildSessionDigest(agent, { maxChars: 12000, maxTurns: 80 });
      if (digest === '') {
        this.logger?.info?.('[skill-evolve] auto review skipped: empty session digest');
        return null;
      }

      // Give the model the same native skill inventory as manual learn/scan.
      // Without it the model cannot follow the patch-existing-skill rule and
      // will keep proposing creates that validation must reject.
      const existingNames = this.store.scanSkills().map((skill) => {
        const excerpt = String(skill.body ?? '').slice(0, 600);
        return {
          name: skill.name,
          description: skill.description,
          excerpt,
          excerptTruncated: String(skill.body ?? '').length > 600,
          hash: skillHash(skill.raw),
          managed: skill.data?.managed_by === PLUGIN_ID,
          sections: topSectionCount(skill.body ?? ''),
          sectionLimit: MAX_SKILL_SECTIONS,
        };
      });
      const prompt = buildProposalPrompt({
        digest: `${this.signals.buildDigest(windowSignals)}\n\n## 最近一次会话做了什么\n${digest}`,
        existingNames,
        maxSkills: 5,
      });

      const model = await resolveModel(this.ctx, this.config);
      if (model.llm === null || model.provider === null) {
        this.logger?.warn?.(`[skill-evolve] auto review skipped: ${model.reason}`);
        return null;
      }

      // Provenance: which signals, which trigger, which model and which base
      // hashes produced this proposal. Written into pending records and the audit.
      const proposalId = `prop-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
      const provenance = {
        id: proposalId,
        trigger,
        agentId,
        at: new Date().toISOString(),
        windowHours: this.windowHours,
        signalCount: windowSignals.length,
        signalIds: windowSignals.slice(-40).map((s) => s.id ?? `${s.at}|${s.agentId ?? ''}|${s.kind}|${s.signature}`),
        kinds: [...new Set(windowSignals.map((s) => s.kind))],
        provider: model.provider,
        model: model.model,
        baseHashes: Object.fromEntries(existingNames.map((s) => [s.name, s.hash])),
      };

      const { text: raw, error, truncated, attempts, durationMs, usage } = await callModelResilient(model.llm, {
        provider: model.provider,
        model: model.model,
        system: SYSTEM_PROMPT,
        prompt,
        maxTokens: Number(this.config.maxTokens) > 0 ? Number(this.config.maxTokens) : 4096,
      }, {
        timeoutMs: this.timeoutMs,
        retries: this.retries,
      });
      recordModelCall(this.store, {
        trigger: `auto-evolve:${trigger}`,
        provider: model.provider,
        model: model.model,
        attempts,
        durationMs,
        usage,
        error: error ?? null,
        truncated: truncated === true,
      });

      if (error) {
        this.store.audit({ op: 'auto-evolve.failed', skill: '', proposalId, trigger, reason: `${error}（attempts=${attempts}）` });
        this.logger?.warn?.(`[skill-evolve] auto review failed after ${attempts} attempt(s): ${error}`);
        return null;
      }
      if (truncated) {
        this.store.audit({ op: 'auto-evolve.failed', skill: '', proposalId, trigger, reason: '模型输出被 token 上限截断' });
        this.logger?.warn?.('[skill-evolve] auto review failed: output truncated');
        return null;
      }

      const parsed = extractJSON(raw);
      if (parsed === null) {
        this.store.audit({ op: 'auto-evolve.failed', skill: '', proposalId, trigger, reason: '模型输出无法解析为 JSON' });
        this.logger?.warn?.('[skill-evolve] auto review failed: unparseable model output');
        return null;
      }

      const validation = validateProposal(parsed, this.store, this.config);
      if (!validation.ok) {
        this.store.audit({
          op: 'auto-evolve.rejected',
          skill: '',
          proposalId,
          trigger,
          reason: validation.errors.slice(0, 3).join('；'),
        });
        this.logger?.warn?.(`[skill-evolve] auto review rejected: ${validation.errors.slice(0, 2).join('；')}`);
        return null;
      }
      if (validation.skills.length === 0) {
        this.store.audit({ op: 'auto-evolve.nothing', skill: '', proposalId, trigger, reason: '模型判定没有值得沉淀的技能' });
        this.logger?.info?.('[skill-evolve] auto review: nothing worth capturing');
        return null;
      }

      const names = validation.skills.map((s) => s.name).join(', ');
      const runtime = {
        ctx: this.ctx,
        store: this.store,
        config: this.config,
        signals: this.signals,
        logger: this.logger,
        agent,
        memoryScope: this.config.memoryScope === 'workspace' ? 'workspace' : 'global',
        provenance,
      };
      const safetyWarnings = (validation.safety ?? []).filter((f) => f.severity !== 'high');
      const autoApplyNow = this.config.autoApply === true && safetyWarnings.length === 0;
      if (autoApplyNow) {
        const result = await applyProposal(validation.skills, this.store, { runtime });
        // Report what actually landed. An earlier version wrote
        // `auto-evolve.applied` even when every write failed ("0 成功 / 1 失败"),
        // which hid real failures from the audit funnel and evaluation.
        if (result.applied.length > 0) {
          this.store.audit({
            op: 'auto-evolve.applied',
            skill: result.applied.map((s) => s.name).join(', ') || names,
            proposalId,
            trigger,
            reason: `自动写盘：${result.applied.length} 成功 / ${result.failed.length} 失败`,
          });
        }
        if (result.failed.length > 0) {
          const detail = result.failed.map((f) => `${f.name}：${f.error}`).join('；');
          this.store.audit({
            op: 'auto-evolve.failed',
            skill: result.failed.map((f) => f.name).join(', '),
            proposalId,
            trigger,
            reason: `自动写盘失败：${result.applied.length} 成功 / ${result.failed.length} 失败；${detail}`,
          });
          this.logger?.warn?.(`[skill-evolve] auto review apply failures: ${detail}`);
        }
        await writeReviewMemory(runtime, agentId, {
          skills: result.applied,
          reason: `auto apply · ${proposalId} · ${trigger}`,
        }, { scope: runtime.memoryScope, agent }).catch(() => {});
        this.logger?.info?.(`[skill-evolve] auto review applied: ${result.applied.map((s) => s.name).join(', ') || '（无）'}（失败 ${result.failed.length}）`);
        return { ...result, provenance };
      }

      // autoApply is off, or the proposal carries a safety warning — park it
      // instead of writing automatically.
      const id = proposalId;
      const parkedBecause = this.config.autoApply === true
        ? `存在安全提醒（${safetyWarnings.map((f) => f.rule).join(', ')}），需人工确认`
        : '待确认（autoApply=false）';
      this.store.addPendingProposal({
        id,
        at: new Date().toISOString(),
        agentId,
        source: 'auto-evolve',
        trigger,
        provenance,
        ...(safetyWarnings.length > 0 ? { safetyWarnings } : {}),
        skills: validation.skills,
      });
      this.store.audit({
        op: 'auto-evolve.proposed',
        skill: names,
        proposalId,
        trigger,
        reason: `${parkedBecause} · 提案 ${id}`,
      });
      await writeReviewMemory(runtime, agentId, {
        skills: validation.skills,
        pending: id,
        reason: `auto review parked until the user confirms · ${trigger}`,
      }, { scope: runtime.memoryScope, agent }).catch(() => {});
      this.logger?.info?.(`[skill-evolve] auto review proposed: ${names} → ${id}`);
      return { pending: id, skills: validation.skills, provenance };
    } catch (error) {
      this.logger?.warn?.(`[skill-evolve] auto review crashed: ${error?.message ?? error}`);
      this.store.audit({ op: 'auto-evolve.failed', skill: '', reason: String(error?.message ?? error) });
      return null;
    } finally {
      this.busy.delete(agentId);
    }
  }
}
