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
import {
  buildConsolidationPrompt,
  buildConsolidationOutlinePrompt,
  buildConsolidationSectionPrompt,
  buildUmbrellaBodyPrompt,
} from './prompts.js';
import { callModelResilient, extractJSON } from './propose.js';
import { writeCuratorMemory } from './memory.js';
import {
  MAX_SKILL_CHARS,
  MAX_SKILL_SECTIONS,
  parseTopSections,
  skillHash,
  topSectionCount,
  validateDescription,
  validateSkillName,
} from './store.js';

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

function freshModelMetrics() {
  return {
    attempts: 0,
    durationMs: 0,
    usage: { input: 0, output: 0, total: 0, estimated: false },
    truncated: false,
  };
}

function addModelMetrics(total, part) {
  if (!total || !part)
    return total;
  total.attempts += Number(part.attempts) || 0;
  total.durationMs += Number(part.durationMs) || 0;
  total.truncated = total.truncated === true || part.truncated === true;
  if (part.usage) {
    const usage = total.usage ?? { input: 0, output: 0, total: 0, estimated: false };
    usage.input += Number(part.usage.input) || 0;
    usage.output += Number(part.usage.output) || 0;
    usage.total += Number(part.usage.total) || 0;
    usage.estimated = usage.estimated === true || part.usage.estimated === true;
    total.usage = usage;
  }
  return total;
}

/** Named `##` section titles in a raw skill body, matching the store's ceiling check. */
function namedSectionTitles(raw) {
  return new Set(
    parseTopSections(String(raw ?? ''))
      .filter((section) => section.title !== '')
      .map((section) => section.title),
  );
}

/** Named `##` titles inside a proposed appended section. */
function incomingSectionTitles(section) {
  return new Set(
    parseTopSections(String(section ?? ''))
      .filter((section) => section.title !== '')
      .map((section) => section.title),
  );
}

/**
 * Bounded fallback for consolidation when a single all-in-one JSON response
 * hits the model's output ceiling. The outline proposes only decisions; each
 * umbrella body and each appended section is then authored in its own small
 * JSON call. A failed item is skipped instead of losing the whole plan.
 */
async function planConsolidationStaged(store, config, { llm, provider, model, signal, managed }) {
  const metrics = freshModelMetrics();
  const timeoutMs = Number(config.reviewTimeoutMs) > 0 ? Number(config.reviewTimeoutMs) : 120000;
  const retries = Number(config.reviewRetries) >= 0 ? Number(config.reviewRetries) : 1;
  const maxTokens = Number(config.maxTokens) > 0 ? Number(config.maxTokens) : 4096;
  const stage = async (prompt, truncationHint) => {
    const result = await callModelResilient(llm, {
      provider,
      model,
      system: '你是一个技能库策展器。只输出 JSON。',
      prompt,
      maxTokens,
      signal,
    }, { timeoutMs, retries, truncationHint });
    addModelMetrics(metrics, {
      attempts: result.attempts,
      durationMs: result.durationMs,
      usage: result.usage,
      truncated: result.truncated,
    });
    return result;
  };
  const errors = [];

  const outlineResult = await stage(
    buildConsolidationOutlinePrompt({ managedSkills: managed }),
    '（上次输出超过 token 上限被截断。本次只输出决策提纲，最多 1–2 项合并，不要写 body 或 section，并确保 JSON 完整闭合。）',
  );
  if (outlineResult.error || outlineResult.truncated)
    return { ok: false, error: `分阶段提纲生成失败：${outlineResult.error ?? '输出被截断'}`, plan: null, metrics };
  const outline = extractJSON(outlineResult.text);
  if (outline === null || typeof outline !== 'object')
    return { ok: false, error: '分阶段提纲不是可解析的 JSON', plan: null, metrics };

  const managedNames = new Set(managed.map((s) => s.name));
  const umbrellaOutlines = [];
  const proposedNames = new Set();
  for (const raw of Array.isArray(outline.new_umbrellas) ? outline.new_umbrellas : []) {
    const name = String(raw?.name ?? '').trim();
    const description = String(raw?.description ?? '').trim();
    if (!name || !description)
      continue;
    const nameError = validateSkillName(name);
    if (nameError) {
      errors.push(`new_umbrellas.${name}：${nameError}`);
      continue;
    }
    // Validate the description against the plugin's own ceiling HERE. In the
    // live 2026-12-23 run an over-long description (68 > 60 chars) passed the
    // planner, failed at create-umbrella, and then every merge/prune aimed at
    // that umbrella failed too with "目标技能 ... 不存在".
    const maxDesc = Number(config.maxDescriptionChars) > 0 ? Number(config.maxDescriptionChars) : 60;
    const descError = validateDescription(description, maxDesc);
    if (descError) {
      errors.push(`new_umbrellas.${name}：${descError}`);
      continue;
    }
    if (proposedNames.has(name) || managedNames.has(name) || store.readSkill(name) !== null) {
      errors.push(`new_umbrellas.${name} 已存在或重复，忽略`);
      continue;
    }
    if (umbrellaOutlines.length >= 2) {
      errors.push(`new_umbrellas 超过分阶段上限 2 个，忽略 ${name}`);
      continue;
    }
    proposedNames.add(name);
    umbrellaOutlines.push({ name, description, reason: String(raw?.reason ?? '').trim() });
  }

  const allowedTarget = (name) => managedNames.has(name) || proposedNames.has(name) || store.readSkill(name) !== null;
  const consolidations = [];
  const seenSources = new Set();
  // Every source named by a consolidation is claimed by that merge, even if
  // the merge is later rejected. A duplicate pruning entry must not archive
  // the source without merging its content.
  const declaredSources = new Set();
  for (const raw of Array.isArray(outline.consolidations) ? outline.consolidations : []) {
    const from = String(raw?.from ?? '').trim();
    const into = String(raw?.into ?? '').trim();
    if (!from || !into)
      continue;
    if (!managedNames.has(from)) {
      errors.push(`consolidation.from=${from} 不在本插件管理的技能清单里，忽略`);
      continue;
    }
    if (from === into)
      continue;
    declaredSources.add(from);
    if (seenSources.has(from)) {
      errors.push(`consolidations 里源技能 ${from} 出现多次，只保留第一条`);
      continue;
    }
    if (!allowedTarget(into)) {
      // If the target was proposed as a new umbrella but failed its own
      // validation (e.g. description too long), say so instead of a generic
      // rejection: the model can correct the umbrella and keep the merge.
      const proposedButInvalid = (Array.isArray(outline.new_umbrellas) ? outline.new_umbrellas : [])
        .some((u) => String(u?.name ?? '').trim() === into);
      if (proposedButInvalid)
        errors.push(`合并 ${from} → ${into} 已跳过：新伞 ${into} 未通过校验（名称或 description 无效），无法创建`);
      else
        errors.push(`consolidation.into=${into} 不是现有技能或本次将新建的伞式技能，忽略 ${from}`);
      continue;
    }
    if (consolidations.length >= 3) {
      errors.push(`consolidations 超过分阶段上限 3 组，忽略 ${from} → ${into}`);
      continue;
    }
    seenSources.add(from);
    consolidations.push({ from, into, reason: String(raw?.reason ?? '').trim() });
  }
  // Sources already scheduled for merge/archival must not also be pruned;
  // keep only the merge so one plan never lists a skill twice.
  const mergedOutlineSources = new Set(consolidations.map((c) => c.from));

  const prunings = [];
  const prunedSeen = new Set();
  for (const raw of Array.isArray(outline.prunings) ? outline.prunings : []) {
    const name = String(raw?.name ?? '').trim();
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
    if (mergedOutlineSources.has(name)) {
      errors.push(`prunings.${name} 已列入合并归档，忽略重复的剪枝项`);
      continue;
    }
    const absorbedInto = String(raw?.absorbed_into ?? '').trim();
    if (absorbedInto !== '' && !allowedTarget(absorbedInto)) {
      const proposedButInvalid = (Array.isArray(outline.new_umbrellas) ? outline.new_umbrellas : [])
        .some((u) => String(u?.name ?? '').trim() === absorbedInto);
      if (proposedButInvalid)
        errors.push(`prunings.${name} 已跳过：吸收目标 ${absorbedInto} 未通过校验（名称或 description 无效），无法创建`);
      else
        errors.push(`prunings.${name} 的 absorbed_into=${absorbedInto} 不是现有技能或本次将新建的伞式技能，忽略`);
      continue;
    }
    prunings.push({ name, reason: String(raw?.reason ?? '').trim(), absorbedInto });
  }

  let authoredAttempts = 0;
  let authoredOk = 0;
  const newUmbrellas = [];
  const createdNames = new Set();
  for (const umbrella of umbrellaOutlines) {
    authoredAttempts += 1;
    const result = await stage(
      buildUmbrellaBodyPrompt({ umbrella }),
      '（上次输出超过 token 上限被截断。本次只为当前这一个伞式技能写正文，压缩到约 2000 字符以内，只输出 {"body":"..."} 并确保 JSON 完整闭合。）',
    );
    if (result.error || result.truncated) {
      errors.push(`new_umbrellas.${umbrella.name} 正文生成失败：${result.error ?? '输出被截断'}`);
      continue;
    }
    const bodyPayload = extractJSON(result.text);
    if (!bodyPayload || typeof bodyPayload.body !== 'string' || bodyPayload.body.trim() === '') {
      errors.push(`new_umbrellas.${umbrella.name} 正文不是合法的 body JSON`);
      continue;
    }
    if (bodyPayload.body.trim().length > MAX_SKILL_CHARS) {
      errors.push(`new_umbrellas.${umbrella.name}：正文 ${bodyPayload.body.trim().length} 字符，超过上限 ${MAX_SKILL_CHARS}`);
      continue;
    }
    const bodySections = topSectionCount(bodyPayload.body.trim());
    if (bodySections > MAX_SKILL_SECTIONS) {
      errors.push(`new_umbrellas.${umbrella.name}：正文已有 ${bodySections} 个二级小节，超过上限 ${MAX_SKILL_SECTIONS}`);
      continue;
    }
    newUmbrellas.push({ ...umbrella, body: bodyPayload.body.trim() });
    createdNames.add(umbrella.name);
    authoredOk += 1;
  }

  const finalConsolidations = [];
  const umbrellaByName = new Map(newUmbrellas.map((u) => [u.name, u]));
  const sourceByName = new Map(managed.map((s) => [s.name, s]));
  // Reserve a section slot for each authoring call so two merges into a
  // 23-section umbrella cannot both reach a model call and then fail at
  // apply time. A placeholder is swapped for the real title on success and
  // released on failure.
  const plannedSectionTitles = new Map();
  for (const consolidation of consolidations) {
    if (proposedNames.has(consolidation.into) && !createdNames.has(consolidation.into)) {
      errors.push(`合并 ${consolidation.from} → ${consolidation.into} 已跳过：新伞正文未生成`);
      continue;
    }
    const source = { ...(sourceByName.get(consolidation.from) ?? { name: consolidation.from }), reason: consolidation.reason };
    const targetRecord = umbrellaByName.get(consolidation.into);
    const target = targetRecord
      ?? { name: consolidation.into, description: store.readSkill(consolidation.into)?.description ?? '' };
    const targetRaw = targetRecord?.body ?? store.readSkill(consolidation.into)?.raw ?? null;
    let pendingTitle = null;
    let reservedTarget = null;
    if (targetRaw !== null) {
      if (!plannedSectionTitles.has(consolidation.into))
        plannedSectionTitles.set(consolidation.into, namedSectionTitles(targetRaw));
      reservedTarget = plannedSectionTitles.get(consolidation.into);
      if (reservedTarget.size + 1 > MAX_SKILL_SECTIONS) {
        errors.push(`合并 ${consolidation.from} → ${consolidation.into} 已跳过：合并目标 ${consolidation.into} 已有 ${reservedTarget.size}/${MAX_SKILL_SECTIONS} 个二级小节，没有剩余追加位；请改为新建伞式技能或先精简目标`);
        continue;
      }
      pendingTitle = `__pending_merge__${consolidation.from}`;
      reservedTarget.add(pendingTitle);
    }
    authoredAttempts += 1;
    const result = await stage(
      buildConsolidationSectionPrompt({ source, target }),
      '（上次输出超过 token 上限被截断。本次只为当前这一组合并写一个小节，压缩到约 1000 字符以内，只输出 {"section":"..."} 并确保 JSON 完整闭合。）',
    );
    if (result.error || result.truncated) {
      if (reservedTarget !== null)
        reservedTarget.delete(pendingTitle);
      errors.push(`合并 ${consolidation.from} → ${consolidation.into} 小节生成失败：${result.error ?? '输出被截断'}`);
      continue;
    }
    const sectionPayload = extractJSON(result.text);
    if (!sectionPayload || typeof sectionPayload.section !== 'string') {
      if (reservedTarget !== null)
        reservedTarget.delete(pendingTitle);
      errors.push(`合并 ${consolidation.from} → ${consolidation.into} 小节不是合法的 section JSON`);
      continue;
    }
    const section = sectionPayload.section.trim();
    if (reservedTarget !== null) {
      reservedTarget.delete(pendingTitle);
      const incoming = incomingSectionTitles(section);
      const projected = new Set([...reservedTarget, ...incoming]).size;
      if (projected > MAX_SKILL_SECTIONS) {
        errors.push(`合并 ${consolidation.from} → ${consolidation.into} 已跳过：追加后将达到 ${projected} 个二级小节，超过上限 ${MAX_SKILL_SECTIONS}；请改为新建伞式技能或先精简目标`);
        continue;
      }
      for (const title of incoming)
        reservedTarget.add(title);
    }
    finalConsolidations.push({ ...consolidation, section });
    authoredOk += 1;
  }

  if (authoredAttempts > 0 && authoredOk === 0)
    return { ok: false, error: `分阶段合并计划未能生成可用正文：${errors.at(-1) ?? '模型未返回可用的 body/section'}`, plan: null, metrics };

  const finalPrunings = [];
  const orphanPrunings = [];
  const consolidatedSources = declaredSources;
  for (const pruning of prunings) {
    if (pruning.absorbedInto === '') {
      orphanPrunings.push(pruning);
      errors.push(`prunings.${pruning.name} 没有 absorbed_into，交给确定性老化通道处理`);
      continue;
    }
    // A source that is already being merged/archived above needs no second
    // pruning pass; counting it twice reported a false "skill does not exist".
    if (consolidatedSources.has(pruning.name)) {
      errors.push(`prunings.${pruning.name} 已列入合并计划，忽略重复的剪枝项`);
      continue;
    }
    if (proposedNames.has(pruning.absorbedInto) && !createdNames.has(pruning.absorbedInto)) {
      errors.push(`prunings.${pruning.name} 已跳过：并入目标 ${pruning.absorbedInto} 的新伞正文未生成`);
      continue;
    }
    finalPrunings.push(pruning);
  }

  return {
    ok: true,
    error: '',
    plan: {
      consolidations: finalConsolidations,
      prunings: finalPrunings,
      newUmbrellas,
      orphanPrunings,
      errors,
      stagedFallback: true,
    },
    metrics,
  };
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
    sections: topSectionCount(s.raw),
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
  if (error) {
    if (truncated === true) {
      const staged = await planConsolidationStaged(store, config, { llm, provider, model, signal, managed });
      addModelMetrics(metrics, staged.metrics);
      if (staged.ok)
        return { ok: true, error: '', plan: staged.plan, metrics };
      return {
        ok: false,
        error: `${error}（attempts=${attempts}）；分阶段合并计划失败：${staged.error}`,
        plan: null,
        metrics,
      };
    }
    return { ok: false, error: `${error}（attempts=${attempts}）`, plan: null, metrics };
  }
  const parsed = extractJSON(text);
  if (parsed === null)
    return { ok: false, error: `模型输出不是可解析的 JSON（truncated=${truncated === true}）`, plan: null, metrics };

  const managedNames = new Set(managed.map((s) => s.name));
  const allTitles = store.scanSkills().map((s) => s.name);
  const errors = [];
  const newUmbrellas = [];
  const prunings = [];
  const proposedNames = new Set();

  // Parse and validate umbrellas FIRST so that merges/prunings can only target
  // ones that will actually exist. Otherwise a rejected umbrella (bad name,
  // over-long description, duplicate) leaves later actions aimed at a skill
  // that is never created.
  const maxDesc = Number(config.maxDescriptionChars) > 0 ? Number(config.maxDescriptionChars) : 60;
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
    const descError = validateDescription(description, maxDesc);
    if (descError) {
      errors.push(`new_umbrellas.${name}：${descError}`);
      continue;
    }
    if (body.length > MAX_SKILL_CHARS) {
      errors.push(`new_umbrellas.${name}：正文 ${body.length} 字符，超过上限 ${MAX_SKILL_CHARS}`);
      continue;
    }
    const bodySections = topSectionCount(body);
    if (bodySections > MAX_SKILL_SECTIONS) {
      errors.push(`new_umbrellas.${name}：正文已有 ${bodySections} 个二级小节，超过上限 ${MAX_SKILL_SECTIONS}`);
      continue;
    }
    if (proposedNames.has(name) || managedNames.has(name) || allTitles.includes(name)) {
      errors.push(`new_umbrellas.${name} 已存在或重复，忽略`);
      continue;
    }
    proposedNames.add(name);
    newUmbrellas.push({ name, description, body, reason: String(u?.reason ?? '').trim() });
  }
  const allowedTarget = (name) => managedNames.has(name) || (proposedNames.has(name) && newUmbrellas.some((u) => u.name === name));
  const proposedBodies = new Map(newUmbrellas.map((u) => [u.name, u.body]));
  const rawUmbrellaNames = new Set((Array.isArray(parsed.new_umbrellas) ? parsed.new_umbrellas : [])
    .map((u) => String(u?.name ?? '').trim()).filter((n) => n !== ''));
  // Targets named by a rejected umbrella definition are guaranteed not to
  // exist after apply; drop dependants now. Any other unknown target is left
  // for #guardAutoPlan, which refuses it with a clear audit failure.
  const invalidUmbrellaReason = (name) => {
    if (rawUmbrellaNames.has(name) && !allowedTarget(name))
      return `新伞 ${name} 未通过校验（名称或 description 无效，或正文为空/过长），无法创建`;
    return '';
  };

  const consolidations = [];
  const seenSources = new Set();
  const declaredSources = new Set();
  const plannedSectionTitles = new Map();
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
    declaredSources.add(from);
    if (seenSources.has(from)) {
      errors.push(`consolidations 里源技能 ${from} 出现多次，只保留第一条`);
      continue;
    }
    const invalidReason = invalidUmbrellaReason(into);
    if (invalidReason !== '') {
      errors.push(`合并 ${from} → ${into} 已跳过：${invalidReason}`);
      continue;
    }
    seenSources.add(from);
    const section = String(c?.section ?? '').trim();
    if (section !== '') {
      const targetRaw = proposedBodies.get(into) ?? store.readSkill(into)?.raw ?? null;
      if (targetRaw !== null) {
        if (!plannedSectionTitles.has(into))
          plannedSectionTitles.set(into, namedSectionTitles(targetRaw));
        const titles = plannedSectionTitles.get(into);
        const incoming = incomingSectionTitles(section);
        const projected = new Set([...titles, ...incoming]).size;
        if (projected > MAX_SKILL_SECTIONS) {
          errors.push(`合并 ${from} → ${into} 已跳过：追加后将达到 ${projected} 个二级小节，超过上限 ${MAX_SKILL_SECTIONS}；请改为新建伞式技能或先精简目标`);
          continue;
        }
        for (const title of incoming)
          titles.add(title);
      }
    }
    consolidations.push({
      from,
      into,
      reason: String(c?.reason ?? '').trim(),
      section,
    });
  }

  const prunedSeen = new Set();
  const mergedSources = declaredSources;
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
    if (mergedSources.has(name)) {
      errors.push(`prunings.${name} 已列入合并计划，忽略重复的剪枝项`);
      continue;
    }
    const absorbedInto = String(p?.absorbed_into ?? '').trim();
    const invalidAbsorb = invalidUmbrellaReason(absorbedInto);
    if (invalidAbsorb !== '') {
      errors.push(`prunings.${name} 已跳过：吸收目标 ${invalidAbsorb}`);
      continue;
    }
    prunings.push({
      name,
      reason: String(p?.reason ?? '').trim(),
      absorbedInto,
    });
  }

  // Rule: a pruning without an absorption target is the deterministic pass's
  // job, not the LLM's. Move it to the deterministic candidate list instead
  // of acting on it.
  const orphanPrunings = prunings.filter((p) => p.absorbedInto === '');
  const consolidatedSources = new Set(consolidations.map((c) => c.from));
  for (const p of orphanPrunings)
    errors.push(`prunings.${p.name} 没有 absorbed_into，交给确定性老化通道处理`);

  return {
    ok: true,
    error: '',
    plan: {
      consolidations,
      // Same skill listed as both a consolidation source and a pruning: the
      // merge already archives it, so keep only the merge entry.
      prunings: prunings.filter((p) => p.absorbedInto !== '' && !consolidatedSources.has(p.name)),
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
  const skipped = [];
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
  const alreadyArchived = (name) => store.readSkill(name) === null
    && (store.state.skills?.[name]?.state === 'archived' || (store.listArchives(name) ?? []).length > 0);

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
      if (alreadyArchived(c.from)) {
        // A retry or a duplicate pruning entry must not fail: the source is
        // already out of the live library. Do not touch the umbrella.
        skipped.push({ op: 'merge', from: c.from, into: c.into, reason: '源技能已归档，跳过重复合并' });
        continue;
      }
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
      if (plan.consolidations?.some((c) => c.from === p.name && actions.some((a) => a.op === 'merge' && a.from === p.name))) {
        skipped.push({ op: 'archive', skill: p.name, absorbedInto: p.absorbedInto, reason: '已随合并归档，跳过重复剪枝' });
        continue;
      }
      if (alreadyArchived(p.name)) {
        skipped.push({ op: 'archive', skill: p.name, absorbedInto: p.absorbedInto, reason: '技能已归档，跳过重复剪枝' });
        continue;
      }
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

  return { actions, failures, skipped };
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
