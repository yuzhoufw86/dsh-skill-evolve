/**
 * Proposal engine.
 *
 * The LLM never touches the filesystem here. It returns a JSON proposal; this
 * module validates it against the authoring standards and the current skill
 * inventory, and only then does the host write anything. That separation is
 * the main safety difference from Hermes, where the model calls
 * `skill_manage` directly.
 */
import {
  MAX_SKILL_CHARS, MAX_SKILL_SECTIONS, PLUGIN_ID, descriptionSimilarity, parseTopSections, skillHash, validateDescription, validateSkillName, validateSupportFilePath,
} from './store.js';
import {
  writeSkillMemory,
} from './memory.js';
import { scanProposalSafety } from './safety.js';
import { registerWatch } from './watch.js';

/** Resolve a provider/model pair for the LLM call. */
export async function resolveModel(ctx, config) {
  const llm = ctx?.get?.('llm');
  if (!llm)
    return { llm: null, provider: null, model: null, reason: '当前会话没有 llm 服务' };
  let providers = [];
  try {
    providers = llm.listProviders?.() ?? [];
  } catch {
    providers = [];
  }
  const wanted = typeof config.provider === 'string' ? config.provider.trim() : '';
  const wantedModel = typeof config.model === 'string' ? config.model.trim() : '';
  const providerIds = providers.map((p) => (typeof p === 'string' ? p : p?.id)).filter(Boolean);
  const pick = (pid) => providerIds.find((id) => id === pid);

  const tryProvider = async (pid, modelId) => {
    if (!pid)
      return null;
    let models = [];
    try {
      // `llm.listModels()` is async in the DSH llm service contract.
      models = await llm.listModels?.(pid);
    } catch {
      models = [];
    }
    if (!Array.isArray(models))
      models = [];
    const ids = models.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean);
    if (modelId !== '' && ids.includes(modelId))
      return { provider: pid, model: modelId };
    if (ids.length > 0)
      return { provider: pid, model: ids[0] };
    return null;
  };

  // Honour an explicitly configured provider: never fall through to an
  // unrelated provider (or another API key) just because it models-list call
  // failed. Fallback is only for an omitted or unknown provider id.
  const explicit = pick(wanted);
  let resolved = explicit ? await tryProvider(explicit, wantedModel) : null;
  if (!resolved && explicit)
    resolved = await tryProvider(explicit, '');
  if (!resolved && !explicit && wanted === '') {
    for (const pid of providerIds) {
      resolved = await tryProvider(pid, wantedModel);
      if (resolved)
        break;
    }
  }
  if (!resolved)
    return {
      llm,
      provider: null,
      model: null,
      reason: wanted !== ''
        ? (explicit ? `provider ${wanted} 没有可用模型${wantedModel ? `（请求 ${wantedModel}）` : ''}` : `provider ${wanted} 未注册`)
        : '没有可用的 provider/model',
    };
  return { llm, provider: resolved.provider, model: resolved.model, reason: '' };
}

/**
 * Call the model and return the raw text.
 *
 * DSH's llm service reports adapter/dispatch failures as a terminal
 * `finish` chunk whose reason is `{kind:'error'|'aborted', failure}` — they
 * do NOT throw. A `max-tokens` finish is not fatal but means the JSON was
 * cut off, so the caller is told through `truncated`.
 *
 * @returns {Promise<{text:string,error?:string,truncated?:boolean}>}
 *
 * `metrics.usage` (optional) receives token usage. Real usage is read from
 * the provider's `usage` chunk/finish payload when present; otherwise it is
 * estimated from character count (chars / 4) and marked `estimated: true`.
 */

const USAGE_KEYS_INPUT = ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens', 'input'];
const USAGE_KEYS_OUTPUT = ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens', 'output'];
const USAGE_KEYS_TOTAL = ['totalTokens', 'total_tokens', 'total'];

/** Accept the common token-usage shapes used by LLM adapters. */
function normalizeUsage(raw) {
  if (raw === null || typeof raw !== 'object')
    return null;
  const pick = (keys) => {
    for (const key of keys) {
      const n = Number(raw[key]);
      if (Number.isFinite(n) && n >= 0)
        return Math.round(n);
    }
    return 0;
  };
  const input = pick(USAGE_KEYS_INPUT);
  const output = pick(USAGE_KEYS_OUTPUT);
  const total = pick(USAGE_KEYS_TOTAL) || input + output;
  if (total <= 0)
    return null;
  return { input, output, total, estimated: false };
}

function estimateUsage(prompt, system, output) {
  const input = Math.ceil((String(prompt ?? '').length + String(system ?? '').length) / 4);
  const outputTokens = Math.ceil(String(output ?? '').length / 4);
  return { input, output: outputTokens, total: input + outputTokens, estimated: true };
}

export async function callModel(llm, { provider, model, system, prompt, maxTokens, signal, metrics }) {
  let text = '';
  let failure = null;
  let truncated = false;
  let rawUsage = null;
  try {
    for await (const chunk of llm.stream({
      provider,
      model,
      system,
      // DSH's llm contract types `RequestMessage.content` as a ContentBlock
      // array (`RequestUserInput.content: UserMessage['content']`), never a
      // bare string. Adapters call `content.some(...)`, so a string here
      // crashes with "content.some is not a function".
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: maxTokens ?? 4096,
      temperature: 0,
      ...(signal === undefined ? {} : { signal }),
    })) {
      if (chunk?.usage && typeof chunk.usage === 'object')
        rawUsage = chunk.usage;
      else if (chunk?.type === 'finish' && chunk.reason?.usage && typeof chunk.reason.usage === 'object')
        rawUsage = chunk.reason.usage;
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text;
      } else if (chunk?.type === 'finish') {
        const reason = chunk.reason;
        if (reason?.kind === 'error' || reason?.kind === 'aborted')
          failure = reason.failure?.message ?? reason.kind;
        else if (reason?.kind === 'max-tokens')
          truncated = true;
      }
    }
  } catch (error) {
    if (metrics && typeof metrics === 'object')
      metrics.usage = estimateUsage(prompt, system, text);
    return { text: '', error: `model call failed: ${error?.message ?? error}` };
  }
  if (metrics && typeof metrics === 'object')
    metrics.usage = normalizeUsage(rawUsage) ?? estimateUsage(prompt, system, text);
  if (failure)
    return { text, error: `model call failed: ${failure}` };
  return truncated ? { text, truncated: true } : { text };
}

/** Errors that a retry cannot fix (bad key, wrong route, missing model). */
function isFatalModelError(message) {
  return /invalid api key|unauthorized|forbidden|\b401\b|\b403\b|not configured|no such model|model not found|unknown provider/i
    .test(String(message ?? ''));
}

/**
 * One attempt with a hard timeout. A parent abort signal (the tool call's)
 * is forwarded; the timer's abort is reported as a timeout.
 */
async function callModelOnce(llm, options, timeoutMs) {
  const controller = new AbortController();
  const parent = options.signal;
  if (parent?.aborted)
    return { text: '', error: 'model call aborted', durationMs: 0, usage: null };
  const onAbort = () => controller.abort(parent?.reason);
  if (parent)
    parent.addEventListener('abort', onAbort, { once: true });
  const timer = timeoutMs > 0
    ? setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs)
    : null;
  timer?.unref?.();
  const metrics = {};
  const startedAt = Date.now();
  try {
    const result = await callModel(llm, { ...options, signal: controller.signal, metrics });
    return { ...result, durationMs: Math.max(0, Date.now() - startedAt), usage: metrics.usage ?? null };
  } catch (error) {
    return {
      text: '',
      error: `model call failed: ${error?.message ?? error}`,
      durationMs: Math.max(0, Date.now() - startedAt),
      usage: metrics.usage ?? null,
    };
  } finally {
    if (timer)
      clearTimeout(timer);
    if (parent)
      parent.removeEventListener('abort', onAbort);
  }
}

/**
 * Resilient model call for the evolution loop.
 *
 * - hard per-attempt timeout (`timeoutMs`, default 120 s)
 * - one retry on transport/rate-limit errors (never on auth/route errors)
 * - retry with a doubled token budget when the JSON was cut off
 * - retry with a stricter "JSON only" reminder when the output was prose
 *
 * @returns {Promise<{text:string,error?:string,truncated?:boolean,attempts:number,durationMs:number,usage:object}>}
 */
export async function callModelResilient(llm, options, {
  timeoutMs = 120000,
  retries = 1,
  expectJSON = true,
  maxTokensCap = 8192,
  truncationHint = '（上次输出超过 token 上限被截断。本次只保留最重要的 1–2 个技能，并确保 JSON 完整闭合。）',
} = {}) {
  let current = { ...options };
  let last = { text: '', error: undefined, truncated: false };
  let attempts = 0;
  let durationMs = 0;
  const usage = { input: 0, output: 0, total: 0, estimated: false };
  const addUsage = (u) => {
    if (!u)
      return;
    usage.input += Number(u.input) || 0;
    usage.output += Number(u.output) || 0;
    usage.total += Number(u.total) || 0;
    if (u.estimated === true)
      usage.estimated = true;
  };
  while (attempts <= retries) {
    attempts += 1;
    const result = await callModelOnce(llm, current, timeoutMs);
    durationMs += Number(result.durationMs) || 0;
    addUsage(result.usage);
    last = { text: result.text ?? '', error: result.error, truncated: result.truncated === true };
    const parsed = expectJSON ? extractJSON(last.text) : true;
    if (!last.error && !last.truncated && parsed !== null)
      return { ...last, attempts, durationMs, usage: { ...usage } };
    if (attempts > retries)
      break;
    if (last.error && (isFatalModelError(last.error) || /aborted/i.test(last.error)))
      break;
    if (last.truncated) {
      const base = Number(current.maxTokens) > 0 ? Number(current.maxTokens) : 4096;
      current = {
        ...current,
        maxTokens: Math.min(maxTokensCap, base * 2),
        prompt: `${current.prompt}\n\n${typeof truncationHint === 'string' && truncationHint.trim() !== ''
          ? truncationHint
          : '（上次输出超过 token 上限被截断。本次缩短输出并确保 JSON 完整闭合。）'}`,
      };
    } else if (!last.error) {
      current = {
        ...current,
        prompt: `${current.prompt}\n\n（上次输出不是可解析的 JSON。本次只输出一个 JSON 对象，不要解释文字，不要 Markdown 代码围栏。）`,
      };
    }
  }
  const error = last.error
    ?? (last.truncated ? '模型输出在重试后仍被截断' : (expectJSON ? '模型输出无法解析为 JSON' : undefined));
  return {
    text: last.text,
    ...(error ? { error } : {}),
    ...(last.truncated ? { truncated: true } : {}),
    attempts,
    durationMs,
    usage: { ...usage },
  };
}

/**
 * Pull a JSON object out of a model response. Tolerates markdown fences and
 * leading prose.
 */
export function extractJSON(text) {
  const raw = String(text ?? '').trim();
  if (raw === '')
    return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [];
  if (fenced)
    candidates.push(fenced[1].trim());
  candidates.push(raw);
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace)
    candidates.push(raw.slice(firstBrace, lastBrace + 1));
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (parsed !== null && typeof parsed === 'object')
        return parsed;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/**
 * Validate a proposal object against the authoring standards and the
 * current inventory.
 *
 * @returns {{ok:boolean, errors:string[], warnings:string[], skills:object[]}}
 */
export function validateProposal(proposal, store, config, { existingNames = null } = {}) {
  const errors = [];
  const warnings = [];
  const skills = [];
  if (proposal === null || typeof proposal !== 'object')
    return { ok: false, errors: ['提案不是 JSON 对象'], warnings, skills };
  const list = Array.isArray(proposal.skills) ? proposal.skills : [];
  if (list.length === 0)
    return { ok: true, errors: [], warnings: ['模型判定：没有值得沉淀的技能'], skills: [] };
  if (list.length > 5) {
    errors.push(`一次提案最多 5 个技能，收到 ${list.length} 个`);
    return { ok: false, errors, warnings, skills: [] };
  }

  // P0 safety gate: dangerous instructions (prompt injection, credential theft,
  // destructive or persistence commands, embedded secrets) never reach disk.
  const safety = scanProposalSafety(list);
  warnings.push(...safety.warnings);
  errors.push(...safety.errors);

  const maxDesc = Number(config.maxDescriptionChars) > 0 ? Number(config.maxDescriptionChars) : 60;
  const inventory = existingNames ?? store.scanSkills().map((s) => ({ name: s.name, description: s.description, data: s.data, raw: s.raw, body: s.body }));
  const seenNames = new Set();

  for (const [index, raw] of list.entries()) {
    const label = `#${index + 1}`;
    if (raw === null || typeof raw !== 'object') {
      errors.push(`${label} 不是对象`);
      continue;
    }
    const action = raw.action === 'patch' ? 'patch' : 'create';
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    const body = typeof raw.body === 'string' ? raw.body : '';
    const section = typeof raw.section === 'string' ? raw.section.trim() : '';
    const supportFiles = Array.isArray(raw.support_files) ? raw.support_files : [];
    const edits = Array.isArray(raw.edits) ? raw.edits : [];
    const baseHash = typeof raw.base_hash === 'string' ? raw.base_hash.trim() : '';

    const nameErr = validateSkillName(name);
    if (nameErr)
      errors.push(`${label} ${name || '(空名)'}：${nameErr}`);
    // A patch usually only carries a new section — it inherits the existing
    // description. Only a create must ship a description, and a patch that
    // does carry one must still be valid.
    if (action === 'create' || description !== '') {
      const descErr = validateDescription(description, maxDesc);
      if (descErr)
        errors.push(`${label} ${name || '(空名)'}：${descErr}`);
    }

    if (seenNames.has(name))
      errors.push(`${label} ${name}：同一次提案里出现重复技能名`);
    seenNames.add(name);
    const target = inventory.find((s) => s.name === name);
    const targetRaw = typeof target?.raw === 'string' ? target.raw : (target ? store.readSkill(name)?.raw : undefined);

    if (action === 'create') {
      const exists = inventory.find((s) => s.name === name);
      if (exists)
        errors.push(`${label} ${name}：技能已存在，应改用 action=patch`);
      if (body.trim() === '')
        errors.push(`${label} ${name}：create 缺少 body`);
      else if (body.length < 120)
        warnings.push(`${label} ${name}：body 只有 ${body.length} 字符，可能过薄`);
      if (body.length > MAX_SKILL_CHARS)
        errors.push(`${label} ${name}：body ${body.length} 字符，超过 ${MAX_SKILL_CHARS} 上限`);
      if (!/^#\s+/m.test(body))
        errors.push(`${label} ${name}：body 必须以 "# 标题" 开头`);
      for (const required of ['## When to Use', '## Procedure', '## Verification']) {
        if (!body.includes(required))
          warnings.push(`${label} ${name}：body 缺少「${required}」小节`);
      }
    } else {
      if (!target)
        errors.push(`${label} ${name}：patch 的目标技能不存在`);
      if (edits.length > 5)
        errors.push(`${label} ${name}：patch 的 edits 最多 5 条，收到 ${edits.length} 条`);
      for (const [i, edit] of edits.entries()) {
        if (edit === null || typeof edit !== 'object') {
          errors.push(`${label} ${name}：edits[${i}] 不是对象`);
          continue;
        }
        if (typeof edit.old_text !== 'string' || edit.old_text === '')
          errors.push(`${label} ${name}：edits[${i}].old_text 不能为空`);
        else if (typeof edit.new_text !== 'string')
          errors.push(`${label} ${name}：edits[${i}].new_text 必须是字符串`);
        else if (edit.old_text === edit.new_text)
          errors.push(`${label} ${name}：edits[${i}] 新旧内容相同`);
        else if (typeof targetRaw === 'string') {
          let hits = 0;
          let from = 0;
          for (;;) {
            const at = targetRaw.indexOf(edit.old_text, from);
            if (at === -1)
              break;
            hits += 1;
            from = at + edit.old_text.length;
          }
          if (hits !== 1)
            errors.push(`${label} ${name}：edits[${i}].old_text 必须在原文中恰好出现一次（实际 ${hits} 次）`);
        }
      }
      if (section !== '' && section.length > MAX_SKILL_CHARS / 2)
        warnings.push(`${label} ${name}：section 很长（${section.length} 字符）`);
      // Reject an append that would pass the section ceiling HERE, before the
      // proposal is accepted, instead of letting applyProposal fail after the
      // model already committed to a section append. Live observation: the
      // tool-call-reliability skill reached 24 sections and two consecutive
      // proposals were accepted at validation, then failed at apply time.
      if (section !== '' && typeof targetRaw === 'string') {
        const targetTitles = new Set(parseTopSections(targetRaw).filter((s) => s.title !== '').map((s) => s.title));
        const incomingTitles = new Set(parseTopSections(section).filter((s) => s.title !== '').map((s) => s.title));
        const projected = new Set([...targetTitles, ...incomingTitles]).size;
        if (projected > MAX_SKILL_SECTIONS)
          errors.push(`${label} ${name}：追加 section 后将达到 ${projected} 个二级小节，超过上限 ${MAX_SKILL_SECTIONS}；请改用 edits 改写已有小节或先合并精简`);
      }
      if (edits.length === 0 && section === '' && description === '' && supportFiles.length === 0)
        errors.push(`${label} ${name}：patch 没有任何修改（需要 section、edits、description 或 support_files 之一）`);
      if (edits.length > 0 || section !== '' || description !== '' || supportFiles.length > 0) {
        if (typeof targetRaw === 'string') {
          const targetHash = skillHash(targetRaw);
          const unowned = target?.data?.managed_by !== PLUGIN_ID;
          if ((edits.length > 0 || unowned) && baseHash === '')
            errors.push(`${label} ${name}：就地修改（edits）必须带 base_hash`);
          else if (baseHash !== '' && baseHash !== targetHash)
            errors.push(`${label} ${name}：base_hash 与当前内容不一致（应为 ${targetHash}），请重新读取后再修改`);
        }
      }
    }

    // Near-duplicate detection: a new skill whose description overlaps an
    // existing one by ≥0.75 is very likely a duplicate.
    if (action === 'create') {
      for (const s of inventory) {
        if (s.name === name)
          continue;
        const sim = descriptionSimilarity(description, s.description);
        if (sim >= 0.75)
          errors.push(`${label} ${name}：与已有技能 ${s.name} 高度相似（${sim.toFixed(2)} ≥ 0.75），应改为 patch`);
      }
    }

    for (const file of supportFiles) {
      if (file === null || typeof file !== 'object')
        continue;
      const path = typeof file.path === 'string' ? file.path.trim() : '';
      const pathErr = validateSupportFilePath(path);
      if (pathErr)
        errors.push(`${label} ${name}：${pathErr}`);
      if (typeof file.content !== 'string' || file.content.trim() === '')
        errors.push(`${label} ${name}：support file ${path} 内容为空`);
    }

    skills.push({
      action,
      name,
      description,
      body,
      section,
      edits: edits
        .filter((e) => e && typeof e === 'object' && typeof e.old_text === 'string' && typeof e.new_text === 'string')
        .map((e) => ({ old_text: e.old_text, new_text: e.new_text })),
      baseHash,
      ...(action === 'patch' && target && target.data && target.data.managed_by !== PLUGIN_ID ? { unowned: true } : {}),
      category: typeof raw.category === 'string' ? raw.category.trim() : '',
      rationale: typeof raw.rationale === 'string' ? raw.rationale.trim() : '',
      supportFiles: supportFiles
        .filter((f) => f && typeof f === 'object')
        .map((f) => ({ path: String(f.path ?? '').trim(), content: String(f.content ?? '') }))
        .filter((f) => f.path !== ''),
    });
  }

  return { ok: errors.length === 0, errors, warnings, skills, safety: safety.findings };
}

/**
 * Apply a validated proposal to the skill store.
 * @param {object} opts - Options including runtime for memory writes
 * @returns {{applied:object[], failed:object[]}}
 */
export async function applyProposal(skills, store, { allowCreate = true, allowPatch = true, runtime = null } = {}) {
  const applied = [];
  const failed = [];
  for (const s of skills) {
    // Re-check at the write boundary: cached pending proposals may predate the
    // safety gate, and the model is never trusted to have obeyed the prompt.
    const recheck = scanProposalSafety([s]);
    if (recheck.errors.length > 0) {
      const message = recheck.errors.join('；');
      store.audit({ op: 'skill.apply-blocked', skill: s.name, reason: message });
      failed.push({ ...s, error: `安全校验未通过：${message}` });
      continue;
    }
    try {
      const provenance = runtime?.provenance ?? null;
      const evidence = provenance
        ? { proposalId: provenance.id, trigger: provenance.trigger, signalIds: (provenance.signalIds ?? []).slice(-20) }
        : {};
      const watchConfig = runtime?.config ?? {};
      const watchAgent = runtime?.agent?.id ?? provenance?.agentId ?? null;
      const startWatch = (name, action, version) => {
        try {
          registerWatch(store, { name, action, proposalId: provenance?.id ?? null, backupVersion: version, config: watchConfig, agentId: watchAgent });
        } catch (error) {
          store.audit({ op: 'skill.watch-failed', skill: name, reason: String(error?.message ?? error) });
        }
      };
      if (s.action === 'create') {
        if (!allowCreate)
          throw new Error('当前模式禁止新建技能');
        // Support files are written inside the staged package before the
        // rename, so a create either lands whole or not at all.
        const res = store.createSkill({
          name: s.name,
          description: s.description,
          body: s.body,
          extra: { category: s.category },
          supportFiles: s.supportFiles,
        });
        store.audit({ op: 'skill.create', skill: s.name, reason: s.rationale, ...evidence });
        applied.push({ ...s, result: res });
        startWatch(s.name, 'create', null);
        // Write to shared memory
        if (runtime) {
          await writeSkillMemory(runtime, { ...s, action: 'create', proposalId: provenance?.id ?? null }, {
            scope: runtime.memoryScope ?? 'global',
            agent: runtime.agent ?? null,
          }).catch(() => {});
        }
      } else {
        if (!allowPatch)
          throw new Error('当前模式禁止修改技能');
        // SKILL.md plus support files are one transaction inside patchSkill.
        // A patch that changes an existing skill's body/description requires
        // the base_hash of the content the model was shown, and only an
        // unowned skill is edited in place — owned skills keep the append path.
        const unowned = store.readSkill(s.name)?.data?.managed_by !== PLUGIN_ID;
        const edits = Array.isArray(s.edits) ? s.edits : [];
        const needsHash = edits.length > 0 || unowned;
        if (needsHash && !s.baseHash)
          throw new Error('缺少 base_hash：修改已有技能前必须先读取原文');
        const res = store.patchSkill({
          name: s.name,
          section: s.section,
          supportFiles: s.supportFiles,
          edits,
          description: s.description,
          baseHash: s.baseHash,
          allowUnowned: unowned,
        });
        store.audit({ op: 'skill.patch', skill: s.name, reason: s.rationale, ...(unowned ? { unowned: true } : {}), ...evidence });
        applied.push({ ...s, result: res });
        startWatch(s.name, 'patch', res.version);
        // Write to shared memory
        if (runtime) {
          await writeSkillMemory(runtime, { ...s, action: 'patch', proposalId: provenance?.id ?? null }, {
            scope: runtime.memoryScope ?? 'global',
            agent: runtime.agent ?? null,
          }).catch(() => {});
        }
      }
    } catch (error) {
      store.audit({ op: 'skill.apply-failed', skill: s.name, error: String(error?.message ?? error) });
      failed.push({ ...s, error: String(error?.message ?? error) });
    }
  }
  return { applied, failed };
}
