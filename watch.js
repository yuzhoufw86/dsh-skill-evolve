// Post-apply outcome tracking. A write starts a watch on the skill it touched;
// the watch activates when the skill is next actually loaded, counts tool outcomes
// for the same agent, and reverses clearly regressed changes.
//
// This is a heuristic guard (failure-rate comparison against the recent baseline
// of this agent), not causal proof that the skill caused a failure. That is why a
// rollback is recorded in the audit log and stays reversible through the normal
// rollback / restore / archive paths.

import { randomBytes } from 'node:crypto';
import { PLUGIN_ID } from './store.js';

const RECENT_LIMIT = 200;
const WATCH_LIMIT = 100;

function watchId() {
  return `watch-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

function pct(rate) {
  return `${Math.round(rate * 100)}%`;
}

export function ensureWatches(store) {
  if (!Array.isArray(store.state.watches)) store.state.watches = [];
  if (!store.state.outcomes || typeof store.state.outcomes !== 'object' || Array.isArray(store.state.outcomes))
    store.state.outcomes = {};
  return store.state.watches;
}

/**
 * Start watching a skill write. Returns the watch record or null when watching
 * is disabled. Superseded watches on the same skill are closed first so only
 * the newest write is blamed/reverted.
 */
export function registerWatch(store, { name, action, proposalId = null, backupVersion = null, config = {}, agentId = null, now = Date.now() } = {}) {
  if (config?.regressionWatch === false) return null;
  if (!name) return null;
  const watches = ensureWatches(store);
  for (const old of watches) {
    if (old.name === name && old.status === 'watching') {
      old.status = 'superseded';
      old.finalizedAt = now;
    }
  }
  const watch = {
    id: watchId(),
    name,
    action: action === 'create' ? 'create' : 'patch',
    proposalId,
    backupVersion: action === 'patch' ? backupVersion : null,
    agentId: agentId ?? null,
    status: 'watching',
    startedAt: now,
    activatedAt: null,
    finalizedAt: null,
    windowMs: (Number(config.watchWindowMinutes) > 0 ? Number(config.watchWindowMinutes) : 30) * 60000,
    minFailures: Number(config.watchMinFailures) > 0 ? Number(config.watchMinFailures) : 3,
    minTotal: Number(config.watchMinTotal) > 0 ? Number(config.watchMinTotal) : 5,
    minRate: Number(config.watchMinRate) > 0 ? Number(config.watchMinRate) : 0.25,
    baselineMargin: Number(config.watchBaselineMargin) > 0 ? Number(config.watchBaselineMargin) : 0.15,
    baseline: null,
    attempts: 0,
    failures: 0,
    lastError: null,
  };
  watches.push(watch);
  while (watches.length > WATCH_LIMIT) watches.shift();
  store.saveState();
  store.audit({
    op: 'skill.watch-started',
    skill: name,
    proposalId,
    reason: `写后观察：${watch.windowMs / 60000} 分钟内失败 ≥${watch.minFailures} 次且失败率超过阈值时自动回退/归档（动作 ${watch.action}）`,
  });
  return watch;
}

/** Close active watches of one skill (manual rollback/archive/restore paths). */
export function closeWatchesForSkill(store, name, status = 'closed', now = Date.now()) {
  const watches = ensureWatches(store);
  let changed = false;
  for (const watch of watches) {
    if (watch.name === name && watch.status === 'watching') {
      watch.status = status;
      watch.finalizedAt = now;
      changed = true;
    }
  }
  if (changed) store.saveState();
  return changed;
}

export function activeWatches(store) {
  return ensureWatches(store).filter((watch) => watch.status === 'watching');
}

export class RegressionMonitor {
  constructor({ store, config = {}, logger = null, now = () => Date.now() } = {}) {
    this.store = store;
    this.config = config;
    this.logger = logger;
    this.now = now;
    /** Recent outcomes of this plugin instance: [{at, ok, agentId}] (in memory only). */
    this.recent = [];
  }

  #log(level, message) {
    try { this.logger?.[level]?.(`[dsh-skill-evolve] ${message}`); } catch { /* logging must never break */ }
  }

  /** Rolling failure baseline for one agent from observed outcomes before activation. */
  #baseline(agentId) {
    const relevant = this.recent.filter((r) => r.agentId === agentId);
    const total = relevant.length;
    if (total === 0) return { rate: 0, failures: 0, total: 0 };
    const failures = relevant.filter((r) => !r.ok).length;
    return { rate: failures / total, failures, total };
  }

  /**
   * Called before a skill is recorded as used. Activates any pending watch for
   * that skill and snapshots the agent's current failure baseline.
   */
  onSkillUsed(name, { agentId = 'unknown' } = {}) {
    const watches = ensureWatches(this.store);
    let changed = false;
    for (const watch of watches) {
      if (watch.name !== name || watch.status !== 'watching' || watch.activatedAt !== null) continue;
      if (watch.agentId && watch.agentId !== 'unknown' && agentId !== 'unknown' && watch.agentId !== agentId) continue;
      const now = this.now();
      watch.activatedAt = now;
      if (!watch.agentId || watch.agentId === 'unknown') watch.agentId = agentId;
      watch.baseline = this.#baseline(agentId);
      watch.attempts = 0;
      watch.failures = 0;
      changed = true;
      this.#log('info', `outcome watch ${watch.id} activated on use of ${name} (baseline ${watch.baseline.failures}/${watch.baseline.total})`);
      this.store.audit({
        op: 'skill.watch-activated',
        skill: name,
        proposalId: watch.proposalId,
        reason: `技能被加载，开始统计结局；基线失败率 ${pct(watch.baseline.rate)}（${watch.baseline.failures}/${watch.baseline.total}）`,
      });
    }
    if (changed) this.store.saveState();
    return changed;
  }

  /**
   * Record one tool outcome. Updates recent baseline history and every active
   * watch owned by the same agent, then evaluates thresholds.
   */
  recordOutcome({ toolName = 'unknown', agentId = 'unknown', isError = false, errorMessage = '' } = {}) {
    const now = this.now();
    this.recent.push({ at: now, ok: !isError, agentId, toolName });
    while (this.recent.length > RECENT_LIMIT) this.recent.shift();
    const watches = ensureWatches(this.store);
    let changed = false;
    for (const watch of watches) {
      if (watch.status !== 'watching' || watch.activatedAt === null) continue;
      if (watch.agentId && watch.agentId !== 'unknown' && agentId !== 'unknown' && watch.agentId !== agentId) continue;
      // Loading a skill is bookkeeping, not evidence about the skill's quality.
      if (toolName === 'skill' || toolName === 'skills') continue;
      watch.attempts = (watch.attempts ?? 0) + 1;
      if (isError) {
        watch.failures = (watch.failures ?? 0) + 1;
        watch.lastError = String(errorMessage ?? '').slice(0, 160);
      }
      changed = true;
      this.#evaluate(watch, now);
    }
    if (changed) this.store.saveState();
    return changed;
  }

  #evaluate(watch, now) {
    const elapsed = now - watch.activatedAt;
    if (elapsed > watch.windowMs) {
      this.#finalize(watch, 'stable', now);
      return;
    }
    if (watch.attempts < watch.minTotal || watch.failures < watch.minFailures) return;
    const rate = watch.failures / watch.attempts;
    const baselineRate = watch.baseline?.rate ?? 0;
    const threshold = Math.min(0.95, Math.max(watch.minRate, baselineRate + watch.baselineMargin));
    if (rate < threshold) return;
    this.#revert(watch, { rate, baselineRate, threshold }, now);
  }

  #finalize(watch, status, now) {
    watch.status = status;
    watch.finalizedAt = now;
    const outcome = {
      status,
      at: new Date(now).toISOString(),
      proposalId: watch.proposalId,
      attempts: watch.attempts,
      failures: watch.failures,
      rate: watch.attempts > 0 ? watch.failures / watch.attempts : 0,
    };
    const rec = this.store.state.skills?.[watch.name];
    if (rec) rec.lastOutcome = outcome;
    this.store.state.outcomes[watch.proposalId ?? watch.id] = { skill: watch.name, ...outcome };
    this.store.audit({
      op: 'skill.watch-stable',
      skill: watch.name,
      proposalId: watch.proposalId,
      reason: `观察窗口结束：${watch.attempts} 次工具调用，失败 ${watch.failures} 次（${pct(outcome.rate)}）`,
    });
    this.#log('info', `outcome watch ${watch.id} finalized for ${watch.name}: ${status}`);
  }

  #revert(watch, metrics, now) {
    watch.finalizedAt = now;
    const detail = `失败率 ${pct(metrics.rate)} ≥ 阈值 ${pct(metrics.threshold)}（基线 ${pct(metrics.baselineRate)}；${watch.failures}/${watch.attempts} 次工具调用失败）`;
    let status = 'regressed';
    try {
      if (watch.action === 'patch' && watch.backupVersion) {
        const current = this.store.readSkill(watch.name);
        if (!current) {
          status = 'missing';
        } else if (current.data?.managed_by !== PLUGIN_ID) {
          status = 'regressed';
          this.store.audit({
            op: 'skill.regression-detected',
            skill: watch.name,
            proposalId: watch.proposalId,
            reason: `回归监视触发：${detail}。技能非本插件受管或无法回滚，请人工检查。`,
          });
        } else {
          this.store.rollback(watch.name, watch.backupVersion);
          status = 'rolled-back';
          this.store.audit({
            op: 'skill.auto-rollback',
            skill: watch.name,
            proposalId: watch.proposalId,
            version: watch.backupVersion,
            reason: `回归监视触发，已回滚到 ${watch.backupVersion}：${detail}`,
          });
        }
      } else if (watch.action === 'create') {
        const current = this.store.readSkill(watch.name);
        if (!current) {
          status = 'missing';
        } else if (current.data?.managed_by !== PLUGIN_ID) {
          status = 'regressed';
          this.store.audit({
            op: 'skill.regression-detected',
            skill: watch.name,
            proposalId: watch.proposalId,
            reason: `回归监视触发：${detail}。新建技能非本插件受管或无法归档，请人工检查。`,
          });
        } else {
          this.store.archive(watch.name, `回归监视自动归档：${detail}`);
          status = 'auto-archived';
          this.store.audit({
            op: 'skill.auto-archive',
            skill: watch.name,
            proposalId: watch.proposalId,
            reason: `回归监视触发，已自动归档（可恢复）：${detail}`,
          });
        }
      } else {
        this.store.audit({
          op: 'skill.regression-detected',
          skill: watch.name,
          proposalId: watch.proposalId,
          reason: `回归监视触发（无可回退备份）：${detail}`,
        });
      }
    } catch (error) {
      status = 'revert-failed';
      watch.error = String(error?.message ?? error).slice(0, 200);
      this.store.audit({
        op: 'skill.auto-rollback-failed',
        skill: watch.name,
        proposalId: watch.proposalId,
        reason: `回归监视尝试回退失败：${watch.error}（${detail}）`,
      });
    }
    watch.status = status;
    const outcome = {
      status,
      at: new Date(now).toISOString(),
      proposalId: watch.proposalId,
      attempts: watch.attempts,
      failures: watch.failures,
      rate: metrics.rate,
      baselineRate: metrics.baselineRate,
      threshold: metrics.threshold,
    };
    const rec = this.store.state.skills?.[watch.name];
    if (rec) rec.lastOutcome = outcome;
    this.store.state.outcomes[watch.proposalId ?? watch.id] = { skill: watch.name, ...outcome };
    this.store.saveState();
    this.#log('warn', `outcome watch ${watch.id} triggered for ${watch.name}: ${status} (${detail})`);
  }
}

/** Compact view for status/telemetry output. */
export function describeOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object') return '';
  const label = {
    stable: '稳定',
    'rolled-back': '已自动回滚',
    'auto-archived': '已自动归档',
    regressed: '疑似回归（需人工处理）',
    'revert-failed': '自动回退失败',
    superseded: '已被更新的写入取代',
    closed: '已关闭',
    missing: '技能已不存在',
  }[outcome.status] ?? outcome.status;
  const counts = outcome.attempts !== undefined ? `，${outcome.failures}/${outcome.attempts} 次失败` : '';
  return `${label}${counts} · ${outcome.at ?? ''}`;
}
