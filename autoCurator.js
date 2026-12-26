/**
 * AutoCurator — idle-time background curation with reports and telemetry.
 *
 * The manual `skill_evolve_curate` tool is plan-first and interactive. This
 * scheduler is its unattended counterpart: a timer tick (the Cordis plugin
 * timer when available, an unref'd interval otherwise) checks whether the host
 * has been quiet for a while, and if so runs the deterministic staleness pass
 * (the same `planDeterministic` the manual tool uses) and records the outcome.
 *
 * Safety:
 *   - it only ever touches skills this plugin manages (`planDeterministic`
 *     filters by `managed_by`), and never deletes: archive is reversible;
 *   - default mode is **plan only** — a report is written and telemetry is
 *     updated, but nothing in the skill library changes until the user opts
 *     in with `autoCurateApply: true`;
 *   - protected / pinned / cron-bound skills are skipped, and skills with
 *     support files are refused unless `autoCurateForce: true`;
 *   - it never runs while an automatic review is in flight, while tools have
 *     produced activity within `curatorIdleMinutes`, or more often than
 *     `curatorIntervalMinutes`;
 *   - LLM umbrella consolidation is opt-in with `consolidate: true`. It runs
 *     under the same idle / interval / busy gates, is gated by the shared
 *     daily model budget, and is recorded in telemetry like auto reviews.
 *     `autoCurateApply` controls whether its plan is written; merges only
 *     patch managed umbrellas and archive (never delete) managed sources.
 *
 * Every pass writes an `auto-curate-<ts>.md` report under the plugin log root
 * and updates `state.curator.auto` telemetry, so `skill_evolve_status
 * detail=telemetry` can show what happened while nobody was watching.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { applyCuratorPlan, archiveDeterministic, planConsolidation, planDeterministic, writeReport } from './curator.js';
import { resolveModel } from './propose.js';
import { budgetStatus, recordModelCall } from './telemetry.js';

const MINUTE_MS = 60 * 1000;
const DEFAULT_TICK_MINUTES = 15;
const DEFAULT_IDLE_MINUTES = 10;
const DEFAULT_INTERVAL_MINUTES = 24 * 60;

function positiveMinutes(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function planCounts(plan) {
  return {
    newUmbrellas: plan?.newUmbrellas?.length ?? 0,
    consolidations: plan?.consolidations?.length ?? 0,
    prunings: plan?.prunings?.length ?? 0,
  };
}

function describePlan(plan) {
  const lines = [];
  for (const u of plan?.newUmbrellas ?? [])
    lines.push(`新建伞 ${u.name}：${u.description}`);
  for (const c of plan?.consolidations ?? [])
    lines.push(`合并 ${c.from} → ${c.into}${c.reason ? `（${c.reason}）` : ''}`);
  for (const p of plan?.prunings ?? [])
    lines.push(`归档 ${p.name} → 并入 ${p.absorbedInto}${p.reason ? `（${p.reason}）` : ''}`);
  for (const e of plan?.errors ?? [])
    lines.push(`模型计划中被忽略的项：${e}`);
  return lines;
}

export class AutoCurator {
  /**
   * @param {object} opts { ctx, store, config, logger, isBusy?, now? }
   */
  constructor({ ctx, store, config, logger, isBusy = null, now = () => Date.now() }) {
    this.ctx = ctx;
    this.store = store;
    this.config = config ?? {};
    this.logger = logger;
    this.isBusy = typeof isBusy === 'function' ? isBusy : () => false;
    this.now = now;
    this.enabled = this.config.enabled !== false && this.config.autoCurate !== false;
    this.tickMs = positiveMinutes(this.config.curatorTickMinutes, DEFAULT_TICK_MINUTES) * MINUTE_MS;
    this.idleMs = positiveMinutes(this.config.curatorIdleMinutes, DEFAULT_IDLE_MINUTES) * MINUTE_MS;
    this.minIntervalMs = positiveMinutes(this.config.curatorIntervalMinutes, DEFAULT_INTERVAL_MINUTES) * MINUTE_MS;
    this.apply = this.config.autoCurateApply === true;
    this.forceArchive = this.config.autoCurateForce === true;
    this.consolidate = this.config.consolidate === true;
    this.running = false;
    this.timerDispose = null;
    this.listenerOff = null;
    /** Last observed tool activity; the idle clock is measured from here. */
    this.lastActivityAt = this.now();
  }

  /** Start listening for activity and schedule ticks. Returns a disposer. */
  attach() {
    if (!this.enabled) {
      this.logger?.info?.('[skill-evolve] auto curation disabled');
      return () => {};
    }
    this.listenerOff = this.ctx.on('tools/result', () => {
      this.lastActivityAt = this.now();
    });
    // Cordis throws when a service is read without being injected, and that
    // throw happens on the property getter itself, so probe defensively in a
    // try/catch instead of duck-typing the proxy.
    const probe = (read) => {
      try {
        const value = read();
        return typeof value === 'function' ? value : null;
      } catch {
        return null;
      }
    };
    const viaCtx = probe(() => (typeof this.ctx?.interval === 'function'
      ? this.ctx.interval(() => this.tick(), this.tickMs)
      : null));
    const viaTimer = viaCtx ? null : probe(() => (typeof this.ctx?.timer?.interval === 'function'
      ? this.ctx.timer.interval(() => this.tick(), this.tickMs)
      : null));
    if (typeof viaCtx === 'function' || typeof viaTimer === 'function') {
      this.timerDispose = viaCtx ?? viaTimer;
    } else {
      // Fallback for hosts without the timer service: still owned by the
      // plugin fiber (the disposer is registered through ctx.effect) and
      // unref'd so it can never keep the process alive by itself.
      const timer = setInterval(() => this.tick(), this.tickMs);
      timer.unref?.();
      this.timerDispose = () => clearInterval(timer);
    }
    this.logger?.info?.(
      `[skill-evolve] auto curation on: tick every ${this.tickMs / MINUTE_MS} min, idle ≥ ${this.idleMs / MINUTE_MS} min, `
      + `min interval ${this.minIntervalMs / MINUTE_MS} min, mode=${this.apply ? 'apply' : 'plan'}, `
      + `consolidation=${this.consolidate ? 'on' : 'off'}`,
    );
    return () => this.dispose();
  }

  dispose() {
    try {
      this.listenerOff?.();
    } catch {}
    this.listenerOff = null;
    try {
      this.timerDispose?.();
    } catch {}
    this.timerDispose = null;
  }

  /** One scheduled tick. Never throws: failures are logged and recorded. */
  tick() {
    this.maybeRun().catch((error) => {
      this.logger?.warn?.(`[skill-evolve] auto curation tick failed: ${error?.message ?? error}`);
    });
  }

  /**
   * Automatic consolidation may only edit managed skills (or umbrellas created
   * by this same plan). A model-proposed merge into a user-authored skill is
   * refused here even though the manual curator tool leaves that choice to
   * the caller.
   */
  #guardAutoPlan(plan) {
    const managedNames = new Set(this.store.managedSkills().map((s) => s.name));
    // An umbrella name that already exists (e.g. a user-authored skill) is not
    // "created" by this plan: applyCuratorPlan would refuse to overwrite it,
    // and no merge may target it either.
    const createdNames = new Set((plan?.newUmbrellas ?? []).map((u) => u.name).filter((name) => this.store.readSkill(name) === null));
    const allowedTarget = (name) => managedNames.has(name) || createdNames.has(name);
    const hasSupportFiles = (name) => ['references', 'templates', 'scripts', 'assets']
      .some((dir) => existsSync(join(this.store.paths.skillsRoot, name, dir)));
    const failures = [];
    const consolidations = (plan?.consolidations ?? []).filter((c) => {
      if (!allowedTarget(c.into)) {
        failures.push({ op: 'merge', from: c.from, into: c.into, error: `目标技能 ${c.into} 不是本插件管理的技能，自动策展拒绝修改` });
        return false;
      }
      if (hasSupportFiles(c.from) && !this.forceArchive) {
        failures.push({ op: 'merge', from: c.from, into: c.into, error: `技能 ${c.from} 带支持文件，需 autoCurateForce=true 才允许自动合并归档` });
        return false;
      }
      return true;
    });
    const prunings = (plan?.prunings ?? []).filter((p) => {
      if (!allowedTarget(p.absorbedInto)) {
        failures.push({ op: 'archive', skill: p.name, error: `吸收目标 ${p.absorbedInto} 不是本插件管理的技能，自动策展拒绝归档` });
        return false;
      }
      if (hasSupportFiles(p.name) && !this.forceArchive) {
        failures.push({ op: 'archive', skill: p.name, error: `技能 ${p.name} 带支持文件，需 autoCurateForce=true 才允许自动合并归档` });
        return false;
      }
      return true;
    });
    return { plan: { ...plan, consolidations, prunings }, failures };
  }

  /** Optional LLM umbrella-consolidation pass. Never throws into maybeRun. */
  async #consolidate() {
    if (!this.consolidate)
      return null;
    if (this.store.managedSkills().length < 2)
      return { status: 'skipped', summary: '受管技能不足 2 个，无需合并', lines: ['状态：跳过（受管技能不足 2 个）'] };
    const budget = budgetStatus(this.store, this.config);
    if (budget.exceeded)
      return { status: 'budget-exceeded', summary: `模型预算已用尽：${budget.reason}`, lines: [`状态：跳过（模型预算已用尽：${budget.reason}）`] };
    const model = await resolveModel(this.ctx, this.config);
    if (model.llm === null || model.provider === null)
      return { status: 'no-model', summary: model.reason ?? '没有可用模型', lines: [`状态：跳过（${model.reason ?? '没有可用模型'}）`] };
    const result = await planConsolidation(this.store, this.config, {
      llm: model.llm,
      provider: model.provider,
      model: model.model,
    });
    if (result.metrics) {
      recordModelCall(this.store, {
        trigger: 'auto-curate:consolidate',
        provider: model.provider,
        model: model.model,
        attempts: result.metrics.attempts,
        durationMs: result.metrics.durationMs,
        usage: result.metrics.usage,
        error: result.ok ? null : (result.error ?? null),
        truncated: result.metrics.truncated === true,
      });
    }
    if (!result.ok || !result.plan) {
      const error = result.error ?? 'unknown';
      this.logger?.warn?.(`[skill-evolve] auto consolidation failed: ${error}`);
      return { status: 'error', summary: error, lines: [`状态：失败（${error}）`] };
    }
    const rawPlan = result.plan;
    const counts = planCounts(rawPlan);
    const plannedText = `新建伞 ${counts.newUmbrellas} 个，合并 ${counts.consolidations} 组，归档 ${counts.prunings} 个`;
    const guarded = this.#guardAutoPlan(rawPlan);
    const lines = [
      `模型计划：${plannedText}`,
      ...describePlan(rawPlan),
      ...guarded.failures.map((f) => `自动安全检查拒绝：${f.op} ${f.from ?? f.skill}${f.into ? ` → ${f.into}` : ''} — ${f.error}`),
    ];
    if (!this.apply) {
      lines.unshift('状态：仅计划（未修改技能库）');
      return { status: 'planned', summary: plannedText, planned: counts, lines };
    }
    let applied = { actions: [], failures: [], skipped: [] };
    const total = (guarded.plan.newUmbrellas?.length ?? 0)
      + (guarded.plan.consolidations?.length ?? 0)
      + (guarded.plan.prunings?.length ?? 0);
    if (total > 0) {
      applied = await applyCuratorPlan(this.store, guarded.plan, {
        actor: 'auto-curator',
        runtime: { ctx: this.ctx, store: this.store, config: this.config, logger: this.logger },
      });
    }
    const appliedFailures = [...guarded.failures, ...applied.failures];
    const appliedSkipped = applied.skipped ?? [];
    const failed = applied.actions.length === 0 && appliedFailures.length > 0;
    const skippedText = appliedSkipped.length > 0 ? `，幂等跳过 ${appliedSkipped.length} 项` : '';
    const summary = `${plannedText}；执行 ${applied.actions.length} 项，失败 ${appliedFailures.length} 项${skippedText}`;
    this.store.audit({
      op: 'curator.consolidate-applied',
      skill: '',
      actor: 'auto-curator',
      reason: `${failed ? '应用失败' : '已自动应用'}：${summary}`,
    });
    return {
      status: failed ? 'error' : 'applied',
      summary,
      planned: counts,
      lines: [
        `状态：${failed ? '应用失败' : '已自动应用'}（执行 ${applied.actions.length} 项，失败 ${appliedFailures.length} 项${skippedText}）`,
        ...appliedSkipped.map((s) => `幂等跳过：${s.op} ${s.from ?? s.skill ?? ''}${s.into ? ` → ${s.into}` : ''} — ${s.reason}`),
        ...lines,
      ],
      appliedActions: applied.actions,
      appliedFailures,
      appliedSkipped,
    };
  }

  /** Telemetry bucket in plugin state (created lazily). */
  #auto() {
    const curator = this.store.state.curator;
    if (!curator.auto || typeof curator.auto !== 'object')
      curator.auto = {};
    return curator.auto;
  }

  #skip(reason) {
    // A skipped tick is cheap and silent: no disk write, no state churn.
    this.logger?.info?.(`[skill-evolve] auto curation skipped: ${reason}`);
    return { ran: false, reason };
  }

  /**
   * Run one curation pass if the host is idle and the interval gate allows.
   * @param {object} [opts] { force?: boolean } — bypass the idle/interval gates (manual/test invocation).
   * @returns {Promise<{ran:boolean, reason?:string, ...}>}
   */
  async maybeRun({ force = false } = {}) {
    if (!this.enabled && !force)
      return { ran: false, reason: 'disabled' };
    if (this.running)
      return { ran: false, reason: 'already-running' };
    const now = this.now();
    if (this.isBusy())
      return this.#skip('review-busy');
    if (!force && now - this.lastActivityAt < this.idleMs)
      return this.#skip('active');
    const lastRun = Date.parse(this.store.state.curator?.lastAutoRunAt ?? '');
    // A pass whose only consolidation attempt ended in `no-model` (provider
    // momentarily not registered / still warming up) must not swallow the
    // whole 24h interval. Retry after the normal tick delay instead; real runs
    // keep the configured interval.
    const lastConsolidationStatus = this.store.state.curator?.auto?.lastConsolidate?.status;
    const effectiveIntervalMs = lastConsolidationStatus === 'no-model'
      ? Math.min(this.minIntervalMs, this.tickMs)
      : this.minIntervalMs;
    if (!force && Number.isFinite(lastRun) && now - lastRun < effectiveIntervalMs)
      return this.#skip('cooldown');
    const managed = this.store.managedSkills();
    if (managed.length === 0)
      return this.#skip('no-managed-skills');

    this.running = true;
    const mode = this.apply ? 'apply' : 'plan';
    const at = new Date(now).toISOString();
    try {
      const plan = planDeterministic(this.store, this.config);
      const actions = [];
      const failures = [];
      if (this.apply) {
        for (const candidate of plan.archiveCandidates) {
          const res = archiveDeterministic(this.store, candidate, { force: this.forceArchive });
          if (res.ok) {
            actions.push({ op: 'archive-stale', skill: candidate.name, reason: candidate.reason });
            this.store.audit({ op: 'curator.auto-archive', skill: candidate.name, reason: candidate.reason, actor: 'auto-curator' });
          } else {
            failures.push({ op: 'archive-stale', skill: candidate.name, error: res.error });
          }
        }
      }
      let consolidation = null;
      if (this.consolidate) {
        try {
          consolidation = await this.#consolidate();
        } catch (error) {
          const message = String(error?.message ?? error);
          this.logger?.warn?.(`[skill-evolve] auto consolidation failed: ${message}`);
          consolidation = { status: 'error', summary: message, lines: [`状态：失败（${message}）`] };
        }
        if (consolidation?.appliedActions)
          actions.push(...consolidation.appliedActions);
        if (consolidation?.appliedFailures)
          failures.push(...consolidation.appliedFailures);
      }
      const reportFile = writeReport(this.store, {
        automatic: true,
        mode,
        flagged: plan.flagged,
        archiveCandidates: plan.archiveCandidates,
        skipped: plan.skipped,
        actions,
        failures,
        consolidationLines: consolidation?.lines ?? [],
      });
      const archived = actions.filter((a) => a.op === 'archive-stale' || a.op === 'archive').length;
      const merged = actions.filter((a) => a.op === 'merge').length;
      const umbrellas = actions.filter((a) => a.op === 'create-umbrella').length;
      const summary = this.apply
        ? `自动策展：归档 ${archived} 项，合并 ${merged} 组，新建伞 ${umbrellas} 个，失败 ${failures.length} 项`
        : `自动策展（仅计划）：老化标记 ${plan.flagged.length} 个，归档候选 ${plan.archiveCandidates.length} 个${consolidation ? `；合并策展：${consolidation.status}` : ''}`;
      const curator = this.store.state.curator;
      curator.lastAutoRunAt = at;
      curator.lastAutoSummary = summary;
      curator.lastAutoMode = mode;
      curator.lastReport = reportFile;
      const auto = this.#auto();
      auto.runs = (Number(auto.runs) || 0) + 1;
      auto.lastTickAt = at;
      auto.lastRunAt = at;
      auto.lastMode = mode;
      auto.lastSummary = summary;
      auto.lastReport = reportFile;
      auto.consolidateEnabled = this.consolidate;
      if (consolidation !== null) {
        auto.lastConsolidate = {
          at,
          status: consolidation.status,
          summary: consolidation.summary ?? consolidation.reason ?? '',
          ...(consolidation.planned ? { planned: consolidation.planned } : {}),
          actions: consolidation.appliedActions?.length ?? 0,
          failures: consolidation.appliedFailures?.length ?? 0,
        };
      }
      delete auto.lastError;
      this.store.audit({
        op: 'curator.auto-run',
        skill: '',
        actor: 'auto-curator',
        mode,
        reason: summary,
        report: reportFile ?? '',
        consolidate: this.consolidate ? (consolidation?.status ?? 'off') : 'off',
      });
      this.store.saveState();
      this.logger?.info?.(`[skill-evolve] ${summary}${reportFile ? ` → ${reportFile}` : ''}`);
      return { ran: true, mode, plan, actions, failures, reportFile, summary, consolidation };
    } catch (error) {
      const message = String(error?.message ?? error);
      const auto = this.#auto();
      auto.lastTickAt = at;
      auto.lastError = message;
      auto.errors = (Number(auto.errors) || 0) + 1;
      this.store.audit({ op: 'curator.auto-failed', skill: '', actor: 'auto-curator', reason: message });
      this.store.saveState();
      this.logger?.warn?.(`[skill-evolve] auto curation failed: ${message}`);
      return { ran: false, reason: 'error', error: message };
    } finally {
      this.running = false;
    }
  }
}
