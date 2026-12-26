/**
 * Tool surface for dsh-skill-evolve.
 *
 * Public tools, each with a **plan** mode by default. The agent can always see
 * what *would* happen before anything is written, and the write itself is
 * performed by the host (validated, backed up, auditable, reversible).
 */
import { buildImprovePrompt, buildLearnPrompt, buildProposalPrompt, buildSourceLearnPrompt } from './prompts.js';
import { applyProposal, callModelResilient, extractJSON, resolveModel, validateProposal } from './propose.js';
import { applyCuratorPlan, archiveDeterministic, planConsolidation, planDeterministic, writeReport } from './curator.js';
import { buildSessionDigest } from './signals.js';
import { writeSkillMemory, writeReviewMemory, writeCuratorMemory, memoryAvailable } from './memory.js';
import { MAX_SKILL_SECTIONS, PLUGIN_ID, topSectionCount, skillHash } from './store.js';
import { closeWatchesForSkill, describeOutcome, ensureWatches } from './watch.js';
import { budgetStatus, formatTelemetry, recordModelCall } from './telemetry.js';
import { writeReviewReport } from './reviewReport.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

function text(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
}

/** Render a proposal as a compact plan the agent can present to the user. */
function renderPlan(proposal, validation, mode) {
  const lines = [];
  lines.push(mode === 'apply' ? '已应用：' : '计划（尚未写盘，mode=apply 才会执行）：');
  if (validation.skills.length === 0) {
    lines.push('（没有需要沉淀的技能）');
  }
  for (const s of validation.skills) {
    lines.push(`- [${s.action}] ${s.name}`);
    lines.push(`    description: ${s.description}`);
    if (s.category !== '')
      lines.push(`    category: ${s.category}`);
    if (s.rationale !== '')
      lines.push(`    rationale: ${s.rationale}`);
    if (s.supportFiles.length > 0)
      lines.push(`    support files: ${s.supportFiles.map((f) => f.path).join(', ')}`);
  }
  if (validation.warnings.length > 0) {
    lines.push('');
    lines.push('警告：');
    for (const w of validation.warnings)
      lines.push(`- ${w}`);
  }
  if (validation.errors.length > 0) {
    lines.push('');
    lines.push('错误（已阻止写盘）：');
    for (const e of validation.errors)
      lines.push(`- ${e}`);
  }
  return lines.join('\n');
}

export function buildTools(runtime) {
  const { ctx, store, config, signals, logger } = runtime;

  const modelFor = async () => resolveModel(ctx, config);
  // Include a short body excerpt plus the content hash the model must echo as
  // base_hash for in-place edits: the model must see enough of an existing
  // skill to patch it coherently and can only rewrite what it was shown.
  const inventory = () => store.scanSkills().map((s) => {
    const excerpt = String(s.body ?? '').slice(0, 600);
    return {
      name: s.name,
      description: s.description,
      excerpt,
      excerptTruncated: String(s.body ?? '').length > 600,
      hash: skillHash(s.raw),
      managed: s.data?.managed_by === PLUGIN_ID,
      sections: topSectionCount(s.body ?? ''),
      sectionLimit: MAX_SKILL_SECTIONS,
    };
  });

  const runProposal = async ({ prompt, mode, exec, trigger = 'manual' }) => {
    const effectiveMode = mode === 'apply' ? 'apply' : 'plan';
    const budget = budgetStatus(store, config);
    if (budget.exceeded) {
      return {
        ok: false,
        output: `今日模型预算已用尽（${budget.reason}），本次未调用模型。用 skill_evolve_status detail=telemetry 查看用量；可等次日额度重置，或在配置调整 dailyModelCallLimit / dailyTokenBudget。`,
      };
    }
    const proposalId = `prop-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
    const baseHashes = Object.fromEntries(inventory().map((s) => [s.name, s.hash]));
    const model = await modelFor();
    if (model.llm === null || model.provider === null) {
      return { ok: false, output: `无法调用模型：${model.reason}` };
    }
    const { text: raw, error, truncated, attempts, durationMs, usage } = await callModelResilient(model.llm, {
      provider: model.provider,
      model: model.model,
      system: '你是一个技能作者。只输出 JSON。',
      prompt,
      maxTokens: Number(config.maxTokens) > 0 ? Number(config.maxTokens) : 4096,
      signal: exec?.signal,
    }, {
      timeoutMs: Number(config.reviewTimeoutMs) > 0 ? Number(config.reviewTimeoutMs) : 120000,
      retries: Number(config.reviewRetries) >= 0 ? Number(config.reviewRetries) : 1,
    });
    recordModelCall(store, {
      trigger,
      provider: model.provider,
      model: model.model,
      attempts,
      durationMs,
      usage,
      error: error ?? null,
      truncated: truncated === true,
    });
    if (truncated)
      return { ok: false, output: `模型输出被 token 上限截断，JSON 不完整。请提高 maxTokens 或缩小摘要范围后重试。\n原始输出片段：\n${raw.slice(0, 800)}` };
    if (error)
      return { ok: false, output: `模型调用失败（尝试 ${attempts} 次）：${error}` };
    const parsed = extractJSON(raw);
    if (parsed === null)
      return { ok: false, output: `模型输出无法解析为 JSON：\n${raw.slice(0, 800)}` };
    const validation = validateProposal(parsed, store, config);
    if (!validation.ok)
      return { ok: false, output: renderPlan(parsed, validation, 'plan'), validation };
    const provenance = {
      id: proposalId,
      trigger,
      agentId: exec?.agent?.id ?? 'manual',
      at: new Date().toISOString(),
      provider: model.provider,
      model: model.model,
      signalCount: 0,
      baseHashes,
    };
    // `autoApply` belongs to the background AutoEvolver only. A tool call
    // without mode=apply must remain a dry-run even when automatic application
    // is enabled in the profile.
    if (effectiveMode !== 'apply')
      return { ok: true, output: `${renderPlan(parsed, validation, 'plan')}\n提案编号：${proposalId}（${trigger}）`, validation, proposal: parsed, provenance };

    const rt = {
      ctx, store, config, signals, logger,
      agent: exec?.agent ?? null,
      memoryScope: config.memoryScope === 'workspace' ? 'workspace' : 'global',
      provenance,
    };
    const result = await applyProposal(validation.skills, store, { runtime: rt });
    const lines = [renderPlan(parsed, validation, 'apply')];
    lines.push(`提案编号：${proposalId}（${trigger}）`);
    for (const a of result.applied)
      lines.push(`✓ ${a.action} ${a.name} 已写入`);
    for (const f of result.failed)
      lines.push(`✗ ${f.action ?? 'apply'} ${f.name} 失败：${f.error}`);
    // applyProposal writes one memory record per applied skill itself.
    if (result.applied.length > 0)
      await writeReviewMemory(rt, exec?.agent?.id ?? 'manual', { skills: result.applied, reason: 'manual apply' }).catch(() => {});
    return { ok: result.failed.length === 0, output: lines.join('\n'), validation, applied: result };
  };

  const tools = [
    {
      name: 'skill_evolve_status',
      description:
        '技能自进化状态：查看本插件管理的技能、最近的观测信号、策展进度、模型配置与落盘路径。'
        + 'detail=summary 只看概览；detail=skills 列出受管技能与版本；detail=signals 看最近的失败/重复/工具链信号；detail=audit 看最近的写盘审计；detail=telemetry 看自动复盘与后台策展的遥测。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          detail: {
            type: 'string',
            enum: ['summary', 'skills', 'signals', 'audit', 'telemetry'],
            description: '查看哪一块明细（默认 summary）。',
          },
        },
        required: [],
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { report: { type: 'string' } } },
        render: (args, value) => text(value?.report ?? ''),
      },
      async execute(args) {
        const detail = args?.detail ?? 'summary';
        ensureWatches(store);
        const managed = store.managedSkills();
        const all = store.scanSkills();
        const state = store.state ?? {};
        const lines = [];
        lines.push('技能自进化 · 状态');
        lines.push(`技能目录: ${store.paths.skillsRoot}`);
        lines.push(`日志目录: ${store.paths.logRoot}`);
        lines.push(`技能总数: ${all.length}（本插件受管: ${managed.length}）`);
        const counts = {};
        for (const s of state.signals ?? [])
          counts[s.kind] = (counts[s.kind] ?? 0) + 1;
        lines.push(`已采集信号: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ') || '（无）'}`);
        lines.push(`策展: 运行 ${state.curator?.runCount ?? 0} 次，上次 ${state.curator?.lastRunAt ?? '（从未）'}`);
        lines.push(`自动复盘: ${config.autoEvolve === true
          ? `开（每 ${config.nudgeInterval ?? 15} 次工具迭代，冷却 ${config.minReviewGapMinutes ?? 10} 分钟，日上限 ${config.maxReviewsPerDay ?? 12} 次）`
          : '关'}`);
        lines.push(`自动策展: ${config.autoCurate !== false
          ? `开（每 ${config.curatorTickMinutes ?? 15} 分钟检查，空闲 ≥ ${config.curatorIdleMinutes ?? 10} 分钟才运行，最小间隔 ${config.curatorIntervalMinutes ?? 1440} 分钟，模式 ${config.autoCurateApply === true ? 'apply' : 'plan（只写报告）'}）`
          : '关'}`);
        const telemetry = state.curator?.auto ?? {};
        const budget = budgetStatus(store, config);
        lines.push(`待确认提案: ${store.pendingProposals().length}`);
        const watches = state.watches ?? [];
        const watching = watches.filter((w) => w.status === 'watching');
        const rolledBack = watches.filter((w) => w.status === 'rolled-back' || w.status === 'auto-archived').length;
        lines.push(`写后观察: ${watching.length} 个观察中 · 已自动回退/归档 ${rolledBack} 次 · 基线 ${config.regressionWatch === false ? '关' : `开（观察 ${config.watchWindowMinutes ?? 30} 分钟，阈值 失败率≥max(${config.watchMinRate ?? 0.25}, 基线+${config.watchBaselineMargin ?? 0.15}) 且失败≥${config.watchMinFailures ?? 3}/${config.watchMinTotal ?? 5} 次）`}`);
        const model = await modelFor();
        lines.push(`模型: ${model.provider ?? '（不可用）'} / ${model.model ?? '（不可用）'}${model.reason ? ` — ${model.reason}` : ''}`);
        lines.push(`自动应用: ${config.autoApply === true ? '是' : '否（默认只给计划）'}`);
        lines.push(`今日模型预算: 调用 ${budget.calls}${budget.callLimit > 0 ? `/${budget.callLimit}` : '（不限）'} · tokens ${budget.totalTokens}${budget.tokenLimit > 0 ? `/${budget.tokenLimit}` : '（不限）'}${budget.exceeded ? ` · 已达上限（${budget.reason}）` : ''}`);
        // Memory backend availability (best-effort; a missing memory plugin is not an error)
        const mem = await memoryAvailable({ ctx, logger });
        lines.push(`记忆同步: ${mem.available ? '可用（memory_update）' : `不可用 — ${mem.error ?? '未知'}`}`);

        if (detail === 'skills') {
          lines.push('', '受管技能：');
          for (const s of managed) {
            const rec = state.skills?.[s.name];
            const versions = store.listVersions(s.name).length;
            lines.push(`- ${s.name} · 使用 ${rec?.useCount ?? 0} 次 · 最近使用 ${rec?.lastUsedAt ?? '从未'} · ${s.bytes ?? 0} 字符 · 版本备份 ${versions} 个`);
            lines.push(`    ${s.description || '(无描述)'}`);
            lines.push(`    写后结局: ${describeOutcome(rec?.lastOutcome)}`);
          }
          if (watching.length > 0) {
            lines.push('', '观察中的技能：');
            for (const w of watching)
              lines.push(`- ${w.name}（${w.action}，提案 ${w.proposalId ?? '—'}）: 已尝试 ${w.attempts} / ${w.minTotal} 次，失败 ${w.failures} / 需要 ${w.minFailures} · 基线 ${w.activatedAt ? `${w.baseline?.failures ?? 0}/${w.baseline?.total ?? 0}` : '待技能首次被使用'}`);
          }
        } else if (detail === 'signals') {
          lines.push('', '最近信号：');
          for (const s of (state.signals ?? []).slice(-20))
            lines.push(`- [${s.kind}] ${s.detail}`);
        } else if (detail === 'audit') {
          lines.push('', '最近写盘审计：');
          for (const a of store.recentAudit(20))
            lines.push(`- ${a.at} ${a.op} ${Array.isArray(a.skill) ? a.skill.join(',') : a.skill ?? ''} ${a.reason ?? ''}${a.proposalId ? ` [${a.proposalId}${a.trigger ? `/${a.trigger}` : ''}]` : ''}`);
        } else if (detail === 'telemetry') {
          lines.push('', '自动遥测：');
          lines.push(`- 后台策展运行次数: ${telemetry.runs ?? 0}，错误 ${telemetry.errors ?? 0}`);
          lines.push(`- 上次运行: ${telemetry.lastRunAt ?? '（从未）'} · 模式 ${telemetry.lastMode ?? '—'}`);
          lines.push(`- 上次摘要: ${telemetry.lastSummary ?? '—'}`);
          lines.push(`- 上次报告: ${telemetry.lastReport ?? '—'}`);
          lines.push(`- 上次错误: ${telemetry.lastError ?? '（无）'}`);
          if (telemetry.lastConsolidate) {
            const c = telemetry.lastConsolidate;
            lines.push(`- 合并策展: ${c.status ?? '—'}${c.summary ? ` · ${c.summary}` : ''}${c.at ? ` · ${c.at}` : ''}`);
          }
          lines.push(`- 手动策展运行次数: ${state.curator?.runCount ?? 0}，上次 ${state.curator?.lastRunAt ?? '（从未）'}`);
          const reviewAudits = store.recentAudit(200).filter((a) => String(a.op ?? '').startsWith('auto-evolve.'));
          lines.push(`- 最近自动复盘审计（最多 200 条中）: ${reviewAudits.length} 条`);
          for (const a of reviewAudits.slice(-10))
            lines.push(`    ${a.at} ${a.op} ${a.reason ?? ''}`);
          lines.push('', ...formatTelemetry(store, config));
        }
        return { report: lines.join('\n') };
      },
    },

    {
      name: 'skill_evolve_scan',
      description:
        '根据观测到的信号（工具失败、重复调用、重复工具链）自动提出技能提案。'
        + 'mode=plan 只返回计划，mode=apply 才真正写入技能文件。'
        + '只有当失败模式反复出现、且修法一致时才应产出技能；偶发错误不产出。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['plan', 'apply'], description: '默认 plan。' },
          signalWindowHours: { type: 'number', description: '只看最近多少小时的信号（默认 24）。' },
          maxSkills: { type: 'number', description: '最多产出几个技能（默认 3）。' },
        },
        required: [],
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { report: { type: 'string' } } },
        render: (args, value) => text(value?.report ?? ''),
      },
      async execute(args, exec) {
        const hours = Number(args?.signalWindowHours) > 0 ? Number(args.signalWindowHours) : 24;
        const since = Date.now() - hours * 60 * 60 * 1000;
        const windowSignals = store.signalsSince(since);
        const minSignals = Number(config.minSignals) > 0 ? Number(config.minSignals) : 2;
        if (windowSignals.length < minSignals)
          return { report: `最近 ${hours} 小时只有 ${windowSignals.length} 条信号，低于阈值 ${minSignals}，不提案。` };
        const digest = signals.buildDigest(windowSignals);
        const maxSkills = Math.min(5, Math.max(1, Number(args?.maxSkills) > 0 ? Math.floor(Number(args.maxSkills)) : 3));
        const prompt = buildProposalPrompt({ digest, existingNames: inventory(), maxSkills });
        const result = await runProposal({ prompt, mode: args?.mode ?? 'plan', exec, trigger: 'manual-scan' });
        return { report: result.output };
      },
    },

    {
      name: 'skill_evolve_learn',
      description:
        '把刚刚完成的工作流蒸馏成可复用技能（对标 Hermes 的 /learn）。'
        + '不传 digest 时自动读取当前会话的对话与工具调用；也可以传 source 指定本地文件路径或要点摘要。'
        + 'mode=plan 只返回计划，mode=apply 才写入。已有同主题技能时会被扩展而不是新建近重复技能。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          focus: { type: 'string', description: '聚焦要求，例如"只沉淀支付对账那部分"。' },
          source: { type: 'string', description: '本地文件路径，或直接写要沉淀的要点摘要。' },
          digest: { type: 'string', description: '直接提供工作流摘录；不传则自动从当前会话生成。' },
          mode: { type: 'string', enum: ['plan', 'apply'], description: '默认 plan。' },
        },
        required: [],
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { report: { type: 'string' } } },
        render: (args, value) => text(value?.report ?? ''),
      },
      async execute(args, exec) {
        let digest = typeof args?.digest === 'string' ? args.digest.trim() : '';
        const source = typeof args?.source === 'string' ? args.source.trim() : '';
        let sourceNote = source;
        // `source` may be a local regular file. Read it before using it as a
        // notes block; ordinary inline notes are passed through unchanged.
        if (source !== '' && !/[\r\n]/.test(source) && existsSync(source)) {
          try {
            const st = statSync(source);
            if (st.isFile() && st.size <= 256 * 1024)
              sourceNote = readFileSync(source, 'utf8').slice(-24000);
          } catch {
            // fall back to treating source as inline notes
          }
        }
        if (digest === '') {
          digest = buildSessionDigest(exec?.agent);
          if (digest === '')
            digest = buildSessionDigest(exec?.agent, { maxTurns: 200, maxChars: 20000 });
        }
        if (digest === '' && sourceNote === '')
          return { report: '当前会话没有可用的对话摘录，请用 digest 或 source 参数直接提供工作流内容。' };
        const prompt = sourceNote !== ''
          ? buildSourceLearnPrompt({ focus: args?.focus ?? '', sourceNote, existingNames: inventory() })
          : buildLearnPrompt({ focus: args?.focus ?? '', digest, existingNames: inventory() });
        const result = await runProposal({ prompt, mode: args?.mode ?? 'plan', exec, trigger: 'manual-learn' });
        return { report: result.output };
      },
    },

    {
      name: 'skill_evolve_apply_pending',
      description:
        '查看并应用自动复盘产生的待确认技能提案（autoEvolve 开启且 autoApply 关闭时自动产生）。'
        + 'mode=plan 只列出提案内容，mode=apply 才真正写入技能文件，mode=reject 拒绝并移除该提案（不写盘）；不传 proposalId 表示最新一条。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['plan', 'apply', 'reject'], description: '默认 plan。' },
          proposalId: { type: 'string', description: '要应用的提案 id；留空表示最新一条。' },
        },
        required: [],
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { report: { type: 'string' } } },
        render: (args, value) => text(value?.report ?? ''),
      },
      async execute(args, exec) {
        const pending = store.pendingProposals();
        if (pending.length === 0)
          return { report: '没有待确认的提案。' };
        const wanted = typeof args?.proposalId === 'string' ? args.proposalId.trim() : '';
        const record = wanted !== ''
          ? pending.find((p) => p.id === wanted)
          : pending[pending.length - 1];
        if (!record)
          return { report: `找不到提案 ${wanted}。` };
        const lines = [`提案 ${record.id}（${record.at}）`];
        const prov = record.provenance ?? null;
        lines.push(`来源: ${record.trigger ?? record.source ?? '—'}${prov?.signalCount !== undefined ? ` · 信号 ${prov.signalCount} 条` : ''}${prov?.model ? ` · 模型 ${prov.provider ?? '?'}/${prov.model}` : ''}${prov?.agentId ? ` · agent ${prov.agentId}` : ''}`);
        if (Array.isArray(record.safetyWarnings) && record.safetyWarnings.length > 0)
          lines.push(`安全提醒: ${record.safetyWarnings.map((w) => w.title ?? w.rule).join('；')}（确认后再 apply）`);
        const names = (record.skills ?? []).map((s) => s.name).join(', ');
        for (const s of record.skills ?? []) {
          lines.push(`- [${s.action}] ${s.name}`);
          lines.push(`    description: ${s.description}`);
          if (s.rationale !== '')
            lines.push(`    rationale: ${s.rationale}`);
        }
        const mode = args?.mode ?? 'plan';
        if (mode === 'reject') {
          store.removePendingProposal(record.id);
          store.audit({
            op: 'review.rejected',
            skill: names,
            proposalId: record.id,
            ...(record.trigger ? { trigger: record.trigger } : {}),
            reason: '用户拒绝该提案，不写入技能',
          });
          return { report: `${lines.join('\n')}\n\n✗ 已拒绝并移除提案 ${record.id}（技能库未改动）。` };
        }
        if (mode !== 'apply')
          return { report: `${lines.join('\n')}\n\n（mode=apply 才会写入技能文件）` };
        const rt = {
          ctx, store, config, signals, logger,
          agent: exec?.agent ?? null,
          memoryScope: config.memoryScope === 'workspace' ? 'workspace' : 'global',
          provenance: prov
            ? { ...prov, confirmedBy: 'user', confirmedAt: new Date().toISOString() }
            : { id: record.id, trigger: record.source ?? 'auto-evolve', agentId: record.agentId ?? null },
        };
        const result = await applyProposal(record.skills ?? [], store, { runtime: rt });
        for (const a of result.applied)
          lines.push(`✓ ${a.action} ${a.name} 已写入`);
        for (const f of result.failed)
          lines.push(`✗ ${f.action} ${f.name} 失败：${f.error}`);
        // applyProposal writes one memory record per applied skill itself.
        if (result.failed.length === 0)
          store.removePendingProposal(record.id);
        return { report: lines.join('\n') };
      },
    },

    {
      name: 'skill_evolve_review',
      description:
        '立即复盘：马上对当前会话触发一次自动复盘（不等工具迭代阈值、会话冷却或每日复盘次数上限；仍受今日模型预算约束）。'
        + '模型只产生 JSON 提案，按 autoApply 配置自动写盘或存入待确认列表；手动触发不会绕过安全拦截。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
        required: [],
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { report: { type: 'string' } } },
        render: (args, value) => text(value?.report ?? ''),
      },
      async execute(_args, exec) {
        const evolver = runtime.autoEvolver;
        if (!evolver || typeof evolver.review !== 'function')
          return { report: '自动复盘组件未启用或未初始化（检查 enabled / autoEvolve 配置）。' };
        const agent = exec?.agent ?? null;
        const digest = agent ? buildSessionDigest(agent, { maxChars: 12000, maxTurns: 80 }) : '';
        if (digest === '')
          return { report: '当前调用没有可用的会话上下文（空摘要），无法立即复盘；可改用 skill_evolve_learn 手动传 digest 或 source。' };
        const agentId = agent.id ?? 'manual';
        if (evolver.busy.has(agentId))
          return { report: '该会话已有一次复盘在运行中，请稍后再试。' };
        const result = await evolver.review(agent, agentId, { trigger: 'manual' });
        if (result === null)
          return { report: '本次立即复盘没有产生提案（可能被今日模型预算、模型调用失败或模型判定无值得沉淀内容挡住）。可用 skill_evolve_status detail=telemetry 或 detail=audit 查看原因。' };
        if (result.pending) {
          const names = (result.skills ?? []).map((s) => `- [${s.action}] ${s.name}`).join('\n');
          return { report: `已生成待确认提案 ${result.pending}：\n${names}\n用 skill_evolve_apply_pending mode=plan 查看，mode=apply 确认写入，mode=reject 拒绝。` };
        }
        if (Array.isArray(result.applied)) {
          const lines = [`立即复盘已应用（${result.provenance?.id ?? 'manual'}）：`];
          for (const a of result.applied)
            lines.push(`✓ ${a.action} ${a.name} 已写入`);
          for (const f of result.failed ?? [])
            lines.push(`✗ ${f.action ?? 'apply'} ${f.name} 失败：${f.error}`);
          return { report: lines.join('\n') };
        }
        return { report: `立即复盘完成：${JSON.stringify(result).slice(0, 800)}` };
      },
    },

    {
      name: 'skill_evolve_report',
      description:
        '生成离线可读的人工审阅报告（静态 HTML）：待确认提案的逐条技能变更预览（新增正文与补丁 diff）、写后观察与回滚结局、最近审计、今日模型遥测与预算。返回报告文件的绝对路径。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
        required: [],
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { report: { type: 'string' } } },
        render: (args, value) => text(value?.report ?? ''),
      },
      async execute() {
        try {
          const r = writeReviewReport(store, config);
          store.audit({ op: 'review.report', skill: '', reason: r.file });
          return { report: `审阅报告已生成：${r.file}\n待确认提案 ${r.pending} 条 · 观察中 ${r.watching} 个 · 今日模型调用 ${r.calls} 次 / ${r.tokens} tokens。\n用浏览器打开该 HTML 文件即可逐条预览 diff。` };
        } catch (error) {
          return { report: `生成审阅报告失败：${error?.message ?? error}` };
        }
      },
    },

    {
      name: 'skill_evolve_curate',
      description:
        '策展技能库：对本插件受管的技能做老化判定（超过 staleAfterDays 标记、超过 archiveAfterDays 进入归档候选），'
        + '可选调用模型做伞式合并（把窄技能合并进类级技能）。永不删除，只归档，且归档可回滚。'
        + 'mode=plan 只给计划，mode=apply 才归档。consolidate=true 时额外做伞式合并。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['plan', 'apply'], description: '默认 plan。' },
          consolidate: { type: 'boolean', description: '是否做 LLM 伞式合并（默认取插件配置）。' },
          force: { type: 'boolean', description: '归档带支持文件的技能时必须显式为 true。' },
        },
        required: [],
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { report: { type: 'string' } } },
        render: (args, value) => text(value?.report ?? ''),
      },
      async execute(args, exec) {
        const mode = args?.mode ?? 'plan';
        const deterministic = planDeterministic(store, config);
        const lines = [];
        lines.push('策展计划');
        lines.push(`老化标记（${deterministic.flagged.length}）：`);
        for (const f of deterministic.flagged)
          lines.push(`- ${f.name} — ${f.reason}，使用 ${f.useCount} 次`);
        lines.push(`归档候选（${deterministic.archiveCandidates.length}）：`);
        for (const f of deterministic.archiveCandidates)
          lines.push(`- ${f.name} — ${f.reason}，使用 ${f.useCount} 次`);
        if (deterministic.skipped.length > 0) {
          lines.push(`受保护跳过（${deterministic.skipped.length}）：`);
          for (const s of deterministic.skipped)
            lines.push(`- ${s.name} — ${s.reason}`);
        }

        const wantConsolidate = args?.consolidate === undefined ? config.consolidate === true : args.consolidate === true;
        let consolidation = null;
        if (wantConsolidate) {
          const budget = budgetStatus(store, config);
          if (budget.exceeded) {
            lines.push(`伞式合并跳过：模型预算已用尽（${budget.reason}）`);
          } else {
            const model = await modelFor();
            consolidation = await planConsolidation(store, config, {
              llm: model.llm,
              provider: model.provider,
              model: model.model,
              signal: exec?.signal,
            });
            if (consolidation.metrics) {
              recordModelCall(store, {
                trigger: 'manual-curate:consolidate',
                provider: model.provider,
                model: model.model,
                attempts: consolidation.metrics.attempts,
                durationMs: consolidation.metrics.durationMs,
                usage: consolidation.metrics.usage,
                error: consolidation.ok ? null : (consolidation.error ?? null),
                truncated: consolidation.metrics.truncated === true,
              });
            }
            if (!consolidation.ok) {
              lines.push(`伞式合并失败：${consolidation.error}`);
            } else {
              const p = consolidation.plan;
              lines.push(`伞式合并：新建伞 ${p.newUmbrellas.length} 个，合并 ${p.consolidations.length} 组，归档 ${p.prunings.length} 个`);
              for (const c of p.consolidations)
                lines.push(`- 合并 ${c.from} → ${c.into}（${c.reason}）`);
              for (const u of p.newUmbrellas)
                lines.push(`- 新伞 ${u.name}：${u.description}`);
              for (const pr of p.prunings)
                lines.push(`- 归档 ${pr.name} → 并入 ${pr.absorbedInto}（${pr.reason}）`);
              for (const e of p.errors ?? [])
                lines.push(`- 忽略：${e}`);
            }
          }
        }

        if (mode !== 'apply')
          return { report: `${lines.join('\n')}\n\n（mode=apply 才会执行归档/合并）` };

        const actions = [];
        const failures = [];
        for (const candidate of deterministic.archiveCandidates) {
          const res = archiveDeterministic(store, candidate, { force: args?.force === true });
          if (res.ok)
            actions.push({ op: 'archive-stale', skill: candidate.name, reason: candidate.reason });
          else
            failures.push({ op: 'archive-stale', skill: candidate.name, error: res.error });
        }
        if (consolidation?.ok && consolidation.plan) {
          const rt = { ctx, store, config, signals, logger };
          const res = await applyCuratorPlan(store, consolidation.plan, { runtime: rt });
          actions.push(...res.actions);
          failures.push(...res.failures);
        }
        const reportFile = writeReport(store, {
          flagged: deterministic.flagged,
          archiveCandidates: deterministic.archiveCandidates,
          actions,
          failures,
        });
        store.state.curator = {
          ...(store.state.curator ?? {}),
          lastRunAt: new Date().toISOString(),
          runCount: (store.state.curator?.runCount ?? 0) + 1,
          lastRunSummary: `归档 ${actions.length} 项，失败 ${failures.length} 项`,
        };
        store.saveState();
        const tail = [`已执行：${actions.length} 项，失败 ${failures.length} 项`];
        for (const a of actions)
          tail.push(`✓ ${a.op} ${a.from ?? a.skill}${a.into ? ` → ${a.into}` : ''}`);
        for (const f of failures)
          tail.push(`✗ ${f.op} ${f.skill ?? f.from}：${f.error}`);
        if (reportFile !== null)
          tail.push(`报告: ${reportFile}`);
        return { report: `${lines.join('\n')}\n\n${tail.join('\n')}` };
      },
    },

    {
      name: 'skill_evolve_rollback',
      description:
        '回滚本插件受管技能的某个版本（默认最新备份）。每次写盘前都会自动备份，因此可以回到修改前的样子。'
        + '也可以把归档的技能恢复回技能目录。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', description: '技能名。' },
          version: { type: 'string', description: '版本时间戳；不传则回滚到最近一次备份。' },
          restoreArchived: { type: 'boolean', description: '为 true 时把归档的技能恢复回技能目录，而不是回滚版本。' },
        },
        required: ['name'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { report: { type: 'string' } } },
        render: (args, value) => text(value?.report ?? ''),
      },
      async execute(args) {
        const name = String(args?.name ?? '').trim();
        if (name === '')
          return { report: 'name 为空。' };
        if (args?.restoreArchived === true) {
          const dest = store.restore(name);
          if (dest === null)
            return { report: `没有找到 ${name} 的归档副本。` };
          closeWatchesForSkill(store, name, 'closed');
          store.audit({ op: 'skill.restore', skill: name });
          return { report: `已把 ${name} 恢复到 ${dest}` };
        }
        const versions = store.listVersions(name);
        if (versions.length === 0)
          return { report: `${name} 没有版本备份。\n可用版本：${versions.map((v) => v.ts).join(', ') || '（无）'}` };
        try {
          const ts = store.rollback(name, args?.version);
          closeWatchesForSkill(store, name, 'closed');
          store.audit({ op: 'skill.rollback', skill: name, version: ts });
          return { report: `已把 ${name} 回滚到版本 ${ts}。` };
        } catch (error) {
          return { report: `回滚失败：${error?.message ?? error}` };
        }
      },
    },
  ];

  return tools;
}

/** Improve one existing skill's description / append a section (used by the
 *  `skill_evolve_improve` flow kept for the curator's "route-ability" pass). */
export async function improveSkill(runtime, { name, digest, mode = 'plan', exec }) {
  const { ctx, store, config, signals, logger } = runtime;
  const skill = store.readSkill(name);
  if (skill === null)
    return { report: `技能 ${name} 不存在。` };
  const budget = budgetStatus(store, config);
  if (budget.exceeded)
    return { report: `今日模型预算已用尽（${budget.reason}），本次未调用模型。` };
  const proposalId = `prop-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  const model = await resolveModel(ctx, config);
  if (model.llm === null)
    return { report: `无法调用模型：${model.reason}` };
  const prompt = buildImprovePrompt({
    skill: { name: skill.name, description: skill.description, bytes: skill.body.length, body: skill.body },
    digest,
    existingNames: [{ name: skill.name, description: skill.description }],
  });
  const { text: raw, error, truncated, attempts, durationMs, usage } = await callModelResilient(model.llm, {
    provider: model.provider,
    model: model.model,
    system: '你是一个技能维护者。只输出 JSON。',
    prompt,
    maxTokens: Number(config.maxTokens) > 0 ? Number(config.maxTokens) : 4096,
    signal: exec?.signal,
  }, {
    timeoutMs: Number(config.reviewTimeoutMs) > 0 ? Number(config.reviewTimeoutMs) : 120000,
    retries: Number(config.reviewRetries) >= 0 ? Number(config.reviewRetries) : 1,
  });
  recordModelCall(store, {
    trigger: 'manual-improve',
    provider: model.provider,
    model: model.model,
    attempts,
    durationMs,
    usage,
    error: error ?? null,
    truncated: truncated === true,
  });
  if (error)
    return { report: `模型调用失败：${error}` };
  if (truncated)
    return { report: `模型输出被 token 上限截断，JSON 不完整。` };
  const parsed = extractJSON(raw);
  if (parsed === null)
    return { report: `模型输出无法解析为 JSON。` };
  const validation = validateProposal(parsed, store, config);
  if (!validation.ok)
    return { report: renderPlan(parsed, validation, 'plan') };
  if (validation.skills.some((s) => s.action !== 'patch'))
    return { report: '此维护流程只允许 patch 已有技能，提案包含 create，已阻止写盘。' };
  if (mode !== 'apply')
    return { report: `${renderPlan(parsed, validation, 'plan')}\n提案编号：${proposalId}（manual-improve）` };
  const provenance = {
    id: proposalId,
    trigger: 'manual-improve',
    agentId: exec?.agent?.id ?? 'manual',
    at: new Date().toISOString(),
    provider: model.provider,
    model: model.model,
    signalCount: 0,
    baseHashes: { [skill.name]: skillHash(skill.raw) },
  };
  const rt = {
    ctx, store, config, signals, logger,
    agent: exec?.agent ?? null,
    memoryScope: config.memoryScope === 'workspace' ? 'workspace' : 'global',
    provenance,
  };
  const result = await applyProposal(validation.skills, store, { allowCreate: false, runtime: rt });
  const lines = [renderPlan(parsed, validation, 'apply')];
  lines.push(`提案编号：${proposalId}（manual-improve）`);
  for (const a of result.applied)
    lines.push(`✓ ${a.action} ${a.name} 已写入`);
  for (const f of result.failed)
    lines.push(`✗ ${f.name}：${f.error}`);
  return { report: lines.join('\n') };
}
