/**
 * Offline replay / evaluation over the plugin's own audit trail.
 *
 * No model calls, no network, no mutation: this module only reads audit
 * entries (and optionally the watcher state) and derives a funnel of what the
 * automatic reviews did: how many proposals were produced, auto-applied,
 * parked, rejected by validation, failed, skipped by budget/gate, how many
 * human decisions were made, and how post-apply watches ended.
 *
 * Run as CLI:
 *   node eval.js --logs <logsRoot> [--json] [--out <file>]
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function inc(map, key, by = 1) {
  map[key] = (map[key] ?? 0) + by;
  return map[key];
}

function emptyDay() {
  return {
    autoApplied: 0, autoProposed: 0, autoRejectedByValidation: 0, autoFailed: 0, autoNothing: 0, autoSkipped: 0,
    humanApplied: 0, humanRejected: 0,
    watchStable: 0, autoRollback: 0, autoArchive: 0, rollbackFailed: 0, regressionDetected: 0,
  };
}

/**
 * Summarize an array of audit entries. Pure; entries missing `op` are ignored.
 * @param {Array<object>} entries
 */
export function evaluateHistory(entries = []) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && typeof e === 'object') : [];
  const ops = {};
  const days = {};
  const triggers = {};
  const skills = {};
  const pendingIds = new Set();
  const appliedIds = new Set();
  let firstAt = null;
  let lastAt = null;

  const dayOf = (e) => {
    const s = typeof e.at === 'string' ? e.at : '';
    return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : 'unknown';
  };
  const day = (e) => (days[dayOf(e)] ??= emptyDay());
  const triggerSlot = (e) => {
    const k = String(e.trigger || 'unknown');
    return (triggers[k] ??= { applied: 0, proposed: 0, rejectedByValidation: 0, failed: 0, nothing: 0, skipped: 0 });
  };
  const skillSlot = (name) => (skills[name] ??= { applied: 0, proposed: 0, humanRejected: 0, humanApplied: 0, watchStable: 0, autoRollback: 0, autoArchive: 0, rollbackFailed: 0 });

  for (const e of list) {
    const op = String(e.op ?? '');
    if (!op) continue;
    inc(ops, op);
    if (typeof e.at === 'string') {
      if (firstAt === null || e.at < firstAt) firstAt = e.at;
      if (lastAt === null || e.at > lastAt) lastAt = e.at;
    }
    const d = day(e);
    const t = triggerSlot(e);
    const names = String(e.skill ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    for (const name of names) skillSlot(name);
    switch (op) {
      case 'auto-evolve.applied':
        d.autoApplied += 1; t.applied += 1;
        for (const name of names) skillSlot(name).applied += 1;
        if (e.proposalId) appliedIds.add(e.proposalId);
        break;
      case 'auto-evolve.proposed':
        d.autoProposed += 1; t.proposed += 1;
        for (const name of names) skillSlot(name).proposed += 1;
        if (e.proposalId) pendingIds.add(e.proposalId);
        break;
      case 'auto-evolve.rejected':
        d.autoRejectedByValidation += 1; t.rejectedByValidation += 1;
        break;
      case 'auto-evolve.failed':
        d.autoFailed += 1; t.failed += 1;
        break;
      case 'auto-evolve.nothing':
        d.autoNothing += 1; t.nothing += 1;
        break;
      case 'auto-evolve.skipped':
        d.autoSkipped += 1; t.skipped += 1;
        break;
      case 'review.applied':
        d.humanApplied += 1;
        for (const name of names) skillSlot(name).humanApplied += 1;
        break;
      case 'review.rejected':
        d.humanRejected += 1;
        for (const name of names) skillSlot(name).humanRejected += 1;
        if (e.proposalId) pendingIds.delete(e.proposalId);
        break;
      case 'skill.watch-stable':
        d.watchStable += 1;
        for (const name of names) skillSlot(name).watchStable += 1;
        break;
      case 'skill.auto-rollback':
        d.autoRollback += 1;
        for (const name of names) skillSlot(name).autoRollback += 1;
        if (e.proposalId) pendingIds.delete(e.proposalId);
        break;
      case 'skill.auto-archive':
        d.autoArchive += 1;
        for (const name of names) skillSlot(name).autoArchive += 1;
        if (e.proposalId) pendingIds.delete(e.proposalId);
        break;
      case 'skill.auto-rollback-failed':
        d.rollbackFailed += 1;
        for (const name of names) skillSlot(name).rollbackFailed += 1;
        break;
      case 'skill.regression-detected':
        d.regressionDetected += 1;
        break;
      default:
        break;
    }
  }

  const sum = (key) => Object.values(days).reduce((acc, d) => acc + (d[key] ?? 0), 0);
  const autoApplied = sum('autoApplied');
  const autoProposed = sum('autoProposed');
  const autoRejectedByValidation = sum('autoRejectedByValidation');
  const autoFailed = sum('autoFailed');
  const autoNothing = sum('autoNothing');
  const autoSkipped = sum('autoSkipped');
  const reviewAttempts = autoApplied + autoProposed + autoRejectedByValidation + autoFailed + autoNothing;
  const watchStable = sum('watchStable');
  const autoRollback = sum('autoRollback');
  const autoArchive = sum('autoArchive');
  const watchRolledOrArchived = autoRollback + autoArchive;
  const totals = {
    entries: list.length,
    autoApplied,
    autoProposed,
    autoRejectedByValidation,
    autoFailed,
    autoNothing,
    autoSkipped,
    autoReviewOutcomes: reviewAttempts,
    humanApplied: sum('humanApplied'),
    humanRejected: sum('humanRejected'),
    watchStable,
    autoRollback,
    autoArchive,
    watchRolledOrArchived,
    rollbackFailed: sum('rollbackFailed'),
    regressionDetected: sum('regressionDetected'),
    // Rates are fractions in [0,1]; null when the denominator is zero.
    autoApplyRate: autoApplied + autoProposed > 0 ? autoApplied / (autoApplied + autoProposed) : null,
    validationRejectRate: reviewAttempts > 0 ? autoRejectedByValidation / reviewAttempts : null,
    autoFailureRate: reviewAttempts > 0 ? autoFailed / reviewAttempts : null,
    nothingRate: reviewAttempts > 0 ? autoNothing / reviewAttempts : null,
    watchRegressionRate: watchStable + watchRolledOrArchived > 0 ? watchRolledOrArchived / (watchStable + watchRolledOrArchived) : null,
    humanRejectRate: sum('humanRejected') + sum('humanApplied') > 0 ? sum('humanRejected') / (sum('humanRejected') + sum('humanApplied')) : null,
    pendingProposalsSeen: pendingIds.size,
    appliedProposalIds: appliedIds.size,
  };
  return { firstAt, lastAt, totals, byDay: days, byTrigger: triggers, bySkill: skills, ops };
}

function pct(rate) {
  return rate === null || rate === undefined ? '—（无样本）' : `${(rate * 100).toFixed(1)}%`;
}

/** Plain-text rendering of evaluateHistory() output. */
export function formatEvaluation(summary) {
  const t = summary?.totals ?? {};
  const lines = [];
  lines.push('dsh-skill-evolve 离线回放评测（只读审计日志，不调用模型）');
  lines.push(`时间范围: ${summary.firstAt ?? '—'} → ${summary.lastAt ?? '—'} · 审计条目 ${t.entries ?? 0}`);
  lines.push('');
  lines.push('自动复盘结果漏斗（一次复盘只落一个终态）:');
  lines.push(`- 自动写盘 auto-evolve.applied: ${t.autoApplied ?? 0}`);
  lines.push(`- 待确认 auto-evolve.proposed: ${t.autoProposed ?? 0}`);
  lines.push(`- 校验拦截 auto-evolve.rejected: ${t.autoRejectedByValidation ?? 0}（占复盘结果 ${pct(t.validationRejectRate)}）`);
  lines.push(`- 调用/解析失败 auto-evolve.failed: ${t.autoFailed ?? 0}（占 ${pct(t.autoFailureRate)}）`);
  lines.push(`- 无值得沉淀 auto-evolve.nothing: ${t.autoNothing ?? 0}（占 ${pct(t.nothingRate)}）`);
  lines.push(`- 预算/冷却跳过 auto-evolve.skipped: ${t.autoSkipped ?? 0}`);
  lines.push(`自动写盘率 = applied / (applied + proposed): ${pct(t.autoApplyRate)}（较高说明复核门槛不阻挡有效沉淀，也说明自动写盘比例高，需结合写后回归率看）`);
  lines.push('');
  lines.push('人工决策:');
  lines.push(`- review.applied: ${t.humanApplied ?? 0} · review.rejected: ${t.humanRejected ?? 0} · 人工拒绝率 ${pct(t.humanRejectRate)}`);
  lines.push('');
  lines.push('写后观察结局（启发式回归护栏）:');
  lines.push(`- 稳定通过 skill.watch-stable: ${t.watchStable ?? 0}`);
  lines.push(`- 自动回滚 skill.auto-rollback: ${t.autoRollback ?? 0} · 自动归档 skill.auto-archive: ${t.autoArchive ?? 0}`);
  lines.push(`- 回退失败 skill.auto-rollback-failed: ${t.rollbackFailed ?? 0} · 仅检出回归 skill.regression-detected: ${t.regressionDetected ?? 0}`);
  lines.push(`回归率 = (auto-rollback + auto-archive) / (watch-stable + auto-rollback + auto-archive): ${pct(t.watchRegressionRate)}`);
  lines.push('');
  const triggers = Object.entries(summary.byTrigger ?? {});
  if (triggers.length > 0) {
    lines.push('按触发来源:');
    for (const [k, v] of triggers)
      lines.push(`- ${k}: applied ${v.applied} · proposed ${v.proposed} · rejected ${v.rejectedByValidation} · failed ${v.failed} · nothing ${v.nothing} · skipped ${v.skipped}`);
    lines.push('');
  }
  const days = Object.entries(summary.byDay ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (days.length > 0) {
    lines.push('按日:');
    for (const [d, v] of days)
      lines.push(`- ${d}: applied ${v.autoApplied} · proposed ${v.autoProposed} · rejected ${v.autoRejectedByValidation} · failed ${v.autoFailed} · nothing ${v.autoNothing} · skipped ${v.autoSkipped} · humanApplied ${v.humanApplied} · humanRejected ${v.humanRejected} · stable ${v.watchStable} · rollback ${v.autoRollback} · archive ${v.autoArchive}`);
    lines.push('');
  }
  lines.push('注：这些是过程指标（产出率、拦截率、回归率），不是技能质量的因果证明；样本为 0 时不要解读为 0%。');
  return lines.join('\n');
}

function readEntries(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

/** Evaluate a SkillStore-shaped object ({paths:{auditFile}}). */
export function evaluateStore(store) {
  const file = store?.paths?.auditFile;
  return evaluateHistory(file ? readEntries(file) : []);
}

export function runReplayCli(argv = process.argv.slice(2)) {
  let logsRoot = null;
  let json = false;
  let out = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--logs' || a === '--logs-root') logsRoot = argv[++i];
    else if (a === '--json') json = true;
    else if (a === '--out') out = argv[++i];
    else if (a === '--help' || a === '-h') { return '用法: node eval.js --logs <logsRoot> [--json] [--out <file>]'; }
  }
  if (!logsRoot) return '用法: node eval.js --logs <logsRoot> [--json] [--out <file>]';
  const entries = readEntries(join(resolve(logsRoot), 'audit.jsonl'));
  const summary = evaluateHistory(entries);
  const text = json ? JSON.stringify(summary, null, 2) : formatEvaluation(summary);
  if (out) {
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(resolve(out), text, 'utf8');
    return `${text}\n\n已写入 ${resolve(out)}`;
  }
  return text;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    console.log(runReplayCli());
  } catch (error) {
    console.error(error?.message ?? error);
    process.exitCode = 1;
  }
}
