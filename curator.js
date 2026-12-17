/**
 * Curator — the aging / consolidation half of self-evolution.
 *
 * Two passes, deliberately separated:
 *
 *   1. **Deterministic staleness** (no LLM). Skills the plugin owns that
 *      have not been touched for `staleAfterDays` are flagged; past
 *      `archiveAfterDays` they become archive candidates. This mirrors
 *      Hermes' deterministic curator pass and is what actually keeps the
 *      skill library from growing without bound.
 *
 *   2. **LLM umbrella consolidation** (optional, `consolidate: true`).
 *      Adapted from Hermes' CURATOR_REVIEW_PROMPT: a skill library should
 *      converge toward class-level umbrella skills, not hundreds of narrow
 *      ones. The model proposes merges and prunings; the host applies them
 *      (archive, never delete).
 *
 * Invariants inherited from Hermes:
 *   - never delete; archive is the strongest action, and it is reversible
 *   - only skills this plugin owns (frontmatter `managed_by: dsh-skill-evolve`)
 *   - pinned / protected / cron-bound skills are never pruned
 *   - use_count is NOT a reason to prune (use=0 means "no evidence", not "stale")
 *   - a skill with support files is never flattened into a bare SKILL.md
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildConsolidationPrompt } from './prompts.js';
import { callModelResilient, extractJSON } from './propose.js';
import { writeCuratorMemory } from './memory.js';
import { skillHash, validateSkillName } from './store.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function parseProtected(config) {
  const raw = typeof config.protectedSkills === 'string' ? config.protectedSkills : '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

function isPinned(skill) {
  const pinned = skill.data?.pinned;
  return pinned === true || pinned === 'yes' || pinned === 'true';
}

function isCronBound(skill) {
  const cron = skill.data?.cron;
  return cron === true || cron === 'yes' || cron === 'true';
}

/**
 * The timestamp a skill's age is measured from.
 *
 * `lastUsedAt` comes first: a skill that an agent actually loaded is alive,
 * even if nobody edited its file. `lastActivityAt` then covers creates and
 * patches. File mtime is only a fallback for skills with no state record —
 * otherwise restoring an archive (which preserves the old mtime) would
 * resurrect a stale skill as "fresh".
 */
export function anchorOf(skill, record) {
  const candidates = [
    record?.lastUsedAt,
    record?.lastActivityAt,
    record?.createdAt,
    skill.data?.updated_at,
    skill.data?.created_at,
    skill.mtimeMs ? new Date(skill.mtimeMs).toISOString() : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c !== '' && !Number.isNaN(Date.parse(c)))
      return Date.parse(c);
  }
  return Date.now();
}

/**
 * Deterministic staleness pass.
 * @returns {{flagged:object[], archiveCandidates:object[], skipped:object[]}}
 */
export function planDeterministic(store, config) {
  const staleDays = Number(config.staleAfterDays) > 0 ? Number(config.staleAfterDays) : 14;
  const archiveDays = Number(config.archiveAfterDays) > 0 ? Number(config.archiveAfterDays) : 30;
  const protectedNames = new Set(parseProtected(config));
  const now = Date.now();
  const flagged = [];
  const archiveCandidates = [];
  const skipped = [];

  for (const skill of store.managedSkills()) {
    const record = store.state.skills?.[skill.name];
    if (protectedNames.has(skill.name)) {
      skipped.push({ name: skill.name, reason: 'protectedSkills 名单内' });
      continue;
    }
    if (isPinned(skill)) {
      skipped.push({ name: skill.name, reason: 'pinned' });
      continue;
    }
    if (isCronBound(skill)) {
      skipped.push({ name: skill.name, reason: 'cron 绑定，不可剪枝' });
      continue;
    }
    if (record?.state === 'archived')
      continue;
    const anchor = anchorOf(skill, record);
    const ageDays = (now - anchor) / DAY_MS;
    const useCount = record?.useCount ?? 0;
    // Defensive: a recorded use newer than the archive window vetoes archiving
    // even when another timestamp field made the skill look old.
    const lastUsedAt = typeof record?.lastUsedAt === 'string' ? Date.parse(record.lastUsedAt) : NaN;
    if (useCount > 0 && !Number.isNaN(lastUsedAt) && lastUsedAt > now - archiveDays * DAY_MS)
      continue;
    const entry = {
      name: skill.name,
      ageDays: Math.round(ageDays * 10) / 10,
      useCount,
      lastUsedAt: record?.lastUsedAt ?? null,
      description: skill.description,
    };
    if (ageDays >= archiveDays) {
      // Hermes: use=0 alone is not a reason; but ≥30 days AND no use is the
      // exact condition under which a never-used skill may be archived.
      archiveCandidates.push({ ...entry, reason: `自最后活动已 ${entry.ageDays} 天未更新（阈值 ${archiveDays} 天）` });
    } else if (ageDays >= staleDays) {
      flagged.push({ ...entry, reason: `自最后活动已 ${entry.ageDays} 天未更新（阈值 ${staleDays} 天）` });
    }
  }

  archiveCandidates.sort((a, b) => b.ageDays - a.ageDays);
  flagged.sort((a, b) => b.ageDays - a.ageDays);
  return { flagged, archiveCandidates, skipped };
}

/**
 * Run the LLM consolidation pass and return a *plan* (nothing is written).
 * @returns {Promise<{ok:boolean,error?:string,plan:object}>}
 */
export async function planConsolidation(store, config, { llm, provider, model, signal } = {}) {
  if (!llm)
    return { ok: false, error: '当前会话没有 llm 服务', plan: null };
  const managed = store.managedSkills().map((s) => ({
    name: s.name,
    description: s.description,
    bytes: s.bytes,
    useCount: store.state.skills?.[s.name]?.useCount ?? 0,
    data: s.data,
  }));
  if (managed.length < 2)
    return { ok: true, error: '', plan: { consolidations: [], prunings: [], new_umbrellas: [], note: '可合并的技能不足 2 个' } };

  const prompt = buildConsolidationPrompt({ managedSkills: managed });
  // Curator plans are model-written JSON too: give them the same timeout,
  // truncation-budget retry and "JSON only" retry as the evolution loop.
  const { text, error, truncated, attempts, durationMs, usage } = await callModelResilient(llm, {
    provider,
    model,
    system: '你是一个技能库策展器。只输出 JSON。',
    prompt,
    maxTokens: Number(config.maxTokens) > 0 ? Number(config.maxTokens) : 4096,
    signal,
  }, {
    timeoutMs: Number(config.reviewTimeoutMs) > 0 ? Number(config.reviewTimeoutMs) : 120000,
    retries: Number(config.reviewRetries) >= 0 ? Number(config.reviewRetries) : 1,
  });
  // Returned to every caller so the shared model-call budget can account for
  // consolidation even when its output is rejected or truncated.
  const metrics = {
    attempts,
    durationMs,
    usage: usage ? { ...usage } : undefined,
    truncated: truncated === true,
  };
  if (error)
    return { ok: false, error: `${error}（attempts=${attempts}）`, plan: null, metrics };
  const parsed = extractJSON(text);
  if (parsed === null)
    return { ok: false, error: `模型输出不是可解析的 JSON（truncated=${truncated === true}）`, plan: null, metrics };

  const managedNames = new Set(managed.map((s) => s.name));
  const consolidations = [];
  const prunings = [];
  const newUmbrellas = [];
  const errors = [];

  for (const c of Array.isArray(parsed.consolidations) ? parsed.consolidations : []) {
    const from = String(c?.from ?? '').trim();
    const into = String(c?.into ?? '').trim();
    if (!from || !into)
      continue;
    if (!managedNames.has(from)) {
      errors.push(`consolidation.from=${from} 不在本插件管理的技能清单里，忽略`);
      continue;
    }
    if (from === into)
      continue;
    consolidations.push({
      from,
      into,
      reason: String(c?.reason ?? '').trim(),
      section: String(c?.section ?? '').trim(),
    });
  }

  const prunedSeen = new Set();
  for (const p of Array.isArray(parsed.prunings) ? parsed.prunings : []) {
    const name = String(p?.name ?? '').trim();
    if (!name)
      continue;
    if (prunedSeen.has(name)) {
      errors.push(`prunings 里 ${name} 出现多次，只保留第一条`);
      continue;
    }
    prunedSeen.add(name);
    if (!managedNames.has(name)) {
      errors.push(`prunings.name=${name} 不在本插件管理的技能清单里，忽略`);
      continue;
    }
    prunings.push({
      name,
      reason: String(p?.reason ?? '').trim(),
      absorbedInto: String(p?.absorbed_into ?? '').trim(),
    });
  }

  for (const u of Array.isArray(parsed.new_umbrellas) ? parsed.new_umbrellas : []) {
    const name = String(u?.name ?? '').trim();
    const description = String(u?.description ?? '').trim();
    const body = String(u?.body ?? '').trim();
    if (!name || !description || body === '')
      continue;
    const nameError = validateSkillName(name);
    if (nameError) {
      errors.push(`new_umbrellas.${name}：${nameError}`);
      continue;
    }
    newUmbrellas.push({ name, description, body, reason: String(u?.reason ?? '').trim() });
  }

  // Rule: a pruning without an absorption target is the deterministic pass's
  // job, not the LLM's. Move it to the deterministic candidate list instead
  // of acting on it.
  const orphanPrunings = prunings.filter((p) => p.absorbedInto === '');
  for (const p of orphanPrunings)
    errors.push(`prunings.${p.name} 没有 absorbed_into，交给确定性老化通道处理`);

  return {
    ok: true,
    error: '',
    plan: {
      consolidations,
      prunings: prunings.filter((p) => p.absorbedInto !== ''),
      newUmbrellas,
      orphanPrunings,
      errors,
    },
    metrics,
  };
}

/**
 * Apply a curator plan: merge sections into umbrellas, archive merged
 * skills. Archiving is reversible (`.archive/<name>__<ts>`).
 * @param {object} store - The skill store
 * @param {object} plan - The curator plan
 * @param {object} opts - Options { actor, runtime }
 * @returns {{actions:object[], failures:object[]}}
 */
export async function applyCuratorPlan(store, plan, { actor = 'curator', runtime = null } = {}) {
  const actions = [];
  const failures = [];
  const config = runtime?.config ?? {};
  const protectedNames = new Set(parseProtected(config));
  const assertArchivable = (name, verb) => {
    const skill = store.readSkill(name);
    if (skill === null)
      throw new Error(`技能 ${name} 不存在`);
    if (protectedNames.has(name))
      throw new Error(`技能 ${name} 在 protectedSkills 名单内，拒绝${verb}`);
    if (isPinned(skill))
      throw new Error(`技能 ${name} 已 pinned，拒绝${verb}`);
    if (isCronBound(skill))
      throw new Error(`技能 ${name} 已 cron 绑定，拒绝${verb}`);
  };

  // 1) new umbrellas first (a consolidation may target one)
  for (const u of plan.newUmbrellas ?? []) {
    try {
      if (store.readSkill(u.name) !== null) {
        throw new Error(`技能 ${u.name} 已存在，跳过新建`);
      }
      store.createSkill({ name: u.name, description: u.description, body: u.body, extra: { category: 'curator-umbrella' } });
      store.audit({ op: 'curator.create-umbrella', skill: u.name, actor });
      actions.push({ op: 'create-umbrella', skill: u.name });
    } catch (error) {
      failures.push({ op: 'create-umbrella', skill: u.name, error: String(error?.message ?? error) });
    }
  }

  // 2) consolidations: patch the umbrella, then archive the source
  for (const c of plan.consolidations ?? []) {
    let before = null;
    let patched = false;
    try {
      assertArchivable(c.from, '合并归档');
      const intoExists = store.readSkill(c.into) !== null;
      if (!intoExists)
        throw new Error(`目标技能 ${c.into} 不存在`);
      if (c.section !== '') {
        // Hand the model-written section to the store with the hash of the
        // document it was planned against, so an umbrella changed in the
        // meantime fails the merge instead of silently drifting.
        const target = store.readSkill(c.into);
        before = { file: target.file, raw: target.raw };
        store.patchSkill({ name: c.into, section: c.section, baseHash: skillHash(target.raw) });
        patched = true;
        store.audit({ op: 'curator.merge', skill: c.from, into: c.into, reason: c.reason, actor });
      } else {
        store.audit({ op: 'curator.merge-no-section', skill: c.from, into: c.into, reason: c.reason, actor });
      }
      const dest = store.archive(c.from, `merged into ${c.into}: ${c.reason}`);
      actions.push({ op: 'merge', from: c.from, into: c.into, archivedTo: dest, reason: c.reason });
    } catch (error) {
      // A merge is one logical write: if archiving the source failed after
      // the umbrella was already patched, put the umbrella back so the same
      // section cannot be appended twice by a later retry.
      if (patched && before !== null) {
        try {
          writeFileSync(before.file, before.raw, 'utf8');
          store.audit({ op: 'curator.merge-rolled-back', skill: c.into, from: c.from, reason: String(error?.message ?? error), actor });
        } catch (rollbackError) {
          failures.push({ op: 'merge-rollback', skill: c.into, error: String(rollbackError?.message ?? rollbackError) });
        }
      }
      failures.push({ op: 'merge', from: c.from, into: c.into, error: String(error?.message ?? error) });
    }
  }

  // 3) prunings (only those with an absorption target)
  for (const p of plan.prunings ?? []) {
    try {
      assertArchivable(p.name, '剪枝归档');
      if (typeof p.absorbedInto !== 'string' || p.absorbedInto.trim() === '')
        throw new Error('缺少吸收目标 absorbed_into');
      const dest = store.archive(p.name, `absorbed into ${p.absorbedInto}: ${p.reason}`);
      store.audit({ op: 'curator.archive', skill: p.name, absorbedInto: p.absorbedInto, reason: p.reason, actor });
      actions.push({ op: 'archive', skill: p.name, absorbedInto: p.absorbedInto, archivedTo: dest, reason: p.reason });
    } catch (error) {
      failures.push({ op: 'archive', skill: p.name, error: String(error?.message ?? error) });
    }
  }

  // Write curator actions to shared memory
  if (runtime && (actions.length > 0 || failures.length > 0)) {
    await writeCuratorMemory(runtime, {
      flagged: [],
      archiveCandidates: [],
      actions,
      failures,
    }).catch(() => {});
  }

  return { actions, failures };
}

/**
 * Archive a deterministic candidate. Refuses when the skill has support
 * files (Hermes rule: never flatten a package into a bare SKILL.md).
 */
export function archiveDeterministic(store, candidate, { force = false } = {}) {
  const skill = store.readSkill(candidate.name);
  if (skill === null)
    return { ok: false, error: '技能不存在' };
  const dir = join(store.paths.skillsRoot, candidate.name);
  const hasSupport = ['references', 'templates', 'scripts', 'assets']
    .some((d) => existsSync(join(dir, d)));
  if (hasSupport && !force)
    return { ok: false, error: '该技能带支持文件，需人工确认（force=true 才会归档）' };
  const dest = store.archive(candidate.name, candidate.reason);
  store.audit({ op: 'curator.archive-stale', skill: candidate.name, reason: candidate.reason, actor: 'curator' });
  return { ok: true, archivedTo: dest };
}

/** Write a human-readable curator report next to the audit log. */
export function writeReport(store, report) {
  try {
    mkdirSync(store.paths.reportsRoot, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(store.paths.reportsRoot, `${report.automatic === true ? 'auto-curate' : 'curator'}-${ts}.md`);
    const lines = [
      `# ${report.automatic === true ? '自动' : ''}技能策展报告 ${new Date().toISOString()}`,
      '',
      ...(report.automatic === true
        ? [`运行方式：${report.mode === 'apply' ? '自动写盘' : '仅计划（不修改技能库）'}`, '']
        : []),
      `## 确定性老化`,
      ...(report.flagged ?? []).map((f) => `- 老化（未到归档阈值）：${f.name} — ${f.reason}，使用 ${f.useCount} 次`),
      ...(report.archiveCandidates ?? []).map((f) => `- 归档候选：${f.name} — ${f.reason}，使用 ${f.useCount} 次`),
      '',
      `## 动作（老化归档 / 合并）`,
      ...(report.actions ?? []).map((a) => `- ${a.op}：${a.from ?? a.skill}${a.into ? ` → ${a.into}` : ''}${a.reason ? `（${a.reason}）` : ''}`),
      '',
      ...(report.consolidationLines?.length
        ? ['## 合并策展', ...report.consolidationLines.map((line) => `- ${line}`), '']
        : []),
      ...(report.failures?.length
        ? ['## 失败', ...report.failures.map((f) => `- ${f.op} ${f.skill ?? f.from}：${f.error}`)]
        : []),
    ];
    writeFileSync(file, lines.join('\n'), 'utf8');
    return file;
  } catch {
    return null;
  }
}
