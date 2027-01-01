/**
 * Human review surface shared by the agent tools and the in-GUI panel.
 *
 * The model only proposes; a person can read the rendered change preview,
 * approve it, reject it, or edit the proposal before it is applied. Every
 * action goes through the same host-side validation, backup, watch and audit
 * path used by the rest of the plugin. No skill is ever written by the panel.
 */
import { applyProposal, validateProposal } from './propose.js';
import { budgetStatus } from './telemetry.js';

const MAX_PENDING_IN_VIEW = 20;
const MAX_TEXT = 12000;
const MAX_BODY_BYTES = 512 * 1024;

function clip(value, max = MAX_TEXT) {
  const s = String(value ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…（已截断，原长 ${s.length} 字符）`;
}

function toStoredForm(skill) {
  if (!skill || typeof skill !== 'object') return skill;
  const out = { ...skill };
  if (out.support_files !== undefined && out.supportFiles === undefined)
    out.supportFiles = out.support_files;
  if (out.base_hash !== undefined && out.baseHash === undefined)
    out.baseHash = out.base_hash;
  delete out.support_files;
  delete out.base_hash;
  return out;
}

function toValidationInput(skills) {
  if (!Array.isArray(skills)) return skills;
  return skills.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const out = { ...raw };
    if (out.support_files === undefined && out.supportFiles !== undefined)
      out.support_files = out.supportFiles;
    if (out.base_hash === undefined && out.baseHash !== undefined)
      out.base_hash = out.baseHash;
    delete out.supportFiles;
    delete out.baseHash;
    return out;
  });
}

function safetyWarningsOf(validation) {
  return (validation.safety ?? []).filter((f) => f.severity !== 'high');
}

function validateRecord(record, store, config) {
  return validateProposal({ skills: toValidationInput(record.skills ?? []) }, store, config);
}

function applyPatchedText(raw, edits) {
  let out = String(raw ?? '');
  let applied = 0;
  for (const e of edits ?? []) {
    const oldText = String(e?.old_text ?? '');
    const newText = String(e?.new_text ?? '');
    if (oldText === '') continue;
    const idx = out.indexOf(oldText);
    if (idx === -1) continue;
    out = out.slice(0, idx) + newText + out.slice(idx + oldText.length);
    applied += 1;
  }
  return { text: out, applied };
}

function timeOf(value) {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

function proposalLines(record) {
  const lines = [`提案 ${record.id}${record.at ? `（${record.at}）` : ''}`];
  const prov = record.provenance ?? null;
  const origin = record.trigger ?? record.source ?? '—';
  lines.push(`来源: ${origin}${prov?.signalCount !== undefined ? ` · 信号 ${prov.signalCount} 条` : ''}${prov?.model ? ` · 模型 ${prov.provider ?? '?'}/${prov.model}` : ''}${prov?.agentId ? ` · agent ${prov.agentId}` : ''}`);
  if (record.editedAt)
    lines.push(`人工编辑: ${record.editedAt}${record.editedBy ? ` · ${record.editedBy}` : ''}`);
  if (Array.isArray(record.safetyWarnings) && record.safetyWarnings.length > 0)
    lines.push(`安全提醒: ${record.safetyWarnings.map((w) => w.title ?? w.rule).join('；')}（确认后再 apply）`);
  for (const s of record.skills ?? []) {
    lines.push(`- [${s.action}] ${s.name}`);
    if (s.description) lines.push(`    description: ${s.description}`);
    if (s.rationale) lines.push(`    rationale: ${s.rationale}`);
  }
  return lines;
}

function buildSkillPreview(store, skill) {
  // Hand-built pending proposals may still use the model's snake_case keys;
  // normalize once so editing round-trips exactly what validation expects.
  const stored = toStoredForm(skill) ?? {};
  const action = stored.action === 'patch' ? 'patch' : 'create';
  let original = '';
  try {
    original = store.readSkill(stored.name)?.raw ?? '';
  } catch {
    original = '';
  }
  const edits = (Array.isArray(stored.edits) ? stored.edits : []).map((e) => ({
    old_text: clip(e?.old_text ?? '', 4000),
    new_text: clip(e?.new_text ?? '', 4000),
  }));
  const supportFiles = (Array.isArray(stored.supportFiles) ? stored.supportFiles : []).map((f) => ({
    path: String(f?.path ?? ''),
    content: clip(f?.content ?? '', 3000),
  }));
  let predicted = '';
  if (action === 'patch' && original) {
    if (edits.length > 0) predicted = applyPatchedText(original, stored.edits ?? []).text;
    else if (stored.section) predicted = `${original.replace(/\s+$/, '')}\n\n${stored.section}\n`;
    else predicted = original;
  }
  return {
    raw: stored,
    action,
    name: String(stored.name ?? ''),
    description: clip(stored.description ?? '', 2000),
    rationale: clip(stored.rationale ?? '', 2000),
    category: clip(stored.category ?? '', 500),
    section: clip(stored.section ?? '', 8000),
    edits,
    body: action === 'create' ? clip(stored.body ?? '', MAX_TEXT) : '',
    original: action === 'patch' ? clip(original, MAX_TEXT) : '',
    predicted: action === 'patch' ? clip(predicted, MAX_TEXT + 4000) : '',
    supportFiles,
  };
}

/** Read-only snapshot for the panel: newest first, bounded preview size. */
export function reviewState(runtime) {
  const { store, config } = runtime;
  const all = store.pendingProposals();
  const pending = all.slice().reverse().slice(0, MAX_PENDING_IN_VIEW).map((p) => ({
    id: String(p.id ?? ''),
    at: timeOf(p.at),
    source: p.source ?? '',
    trigger: p.trigger ?? '',
    agentId: p.agentId ?? '',
    editedAt: timeOf(p.editedAt),
    warnings: (Array.isArray(p.safetyWarnings) ? p.safetyWarnings : []).map((w) => ({
      rule: String(w.rule ?? ''),
      title: String(w.title ?? w.rule ?? ''),
      severity: String(w.severity ?? ''),
    })),
    provenance: {
      provider: p.provenance?.provider ?? '',
      model: p.provenance?.model ?? '',
      signalCount: p.provenance?.signalCount ?? null,
    },
    skills: (Array.isArray(p.skills) ? p.skills : []).map((s) => buildSkillPreview(store, s)),
  }));
  let budget = null;
  try {
    const b = budgetStatus(store, config);
    budget = {
      calls: b.calls,
      callLimit: b.callLimit,
      totalTokens: b.totalTokens,
      tokenLimit: b.tokenLimit,
      exceeded: b.exceeded,
      reason: b.reason ?? '',
    };
  } catch {
    budget = null;
  }
  return {
    generatedAt: new Date().toISOString(),
    total: all.length,
    pending,
    hidden: Math.max(0, all.length - pending.length),
    budget,
  };
}

/**
 * Plan/apply/reject/edit proposal actions. One serial queue per proposal id
 * prevents a double-click or a concurrent tool call from applying it twice.
 */
export function createReviewService(runtime) {
  const { store, config, ctx, signals, logger } = runtime;
  const locks = new Map();

  const withLock = async (id, fn) => {
    const previous = locks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    locks.set(id, next);
    try {
      return await next;
    } finally {
      if (locks.get(id) === next) locks.delete(id);
    }
  };

  const act = async (rawMode, rawId, payload = {}, exec = null) => {
    const mode = ['apply', 'reject', 'edit'].includes(rawMode) ? rawMode : 'plan';
    const pending = store.pendingProposals();
    if (pending.length === 0)
      return { ok: false, code: 'not_found', report: '没有待确认的提案。', error: '没有待确认的提案。' };
    const wanted = typeof rawId === 'string' ? rawId.trim() : '';
    const initial = wanted !== '' ? pending.find((p) => p.id === wanted) : pending[pending.length - 1];
    if (!initial)
      return { ok: false, code: 'not_found', report: `找不到提案 ${wanted}。`, error: `找不到提案 ${wanted}。` };

    return withLock(initial.id, async () => {
      const current = store.pendingProposals().find((p) => p.id === initial.id);
      if (!current)
        return { ok: false, code: 'not_found', report: `提案 ${initial.id} 已不存在或已被处理。`, error: `提案 ${initial.id} 已不存在或已被处理。` };
      const lines = proposalLines(current);
      const names = (current.skills ?? []).map((s) => s.name).join(', ');

      if (mode === 'plan') {
        const validation = validateRecord(current, store, config);
        if (validation.errors.length > 0)
          lines.push('', '校验错误（apply 前需先修改）：', ...validation.errors.map((e) => `- ${e}`));
        if (validation.warnings.length > 0)
          lines.push('', '提醒：', ...validation.warnings.map((w) => `- ${w}`));
        lines.push('', '（mode=apply 才会写入技能文件）');
        return { ok: true, mode, id: current.id, valid: validation.ok, report: lines.join('\n') };
      }

      if (mode === 'reject') {
        store.removePendingProposal(current.id);
        store.audit({
          op: 'review.rejected',
          skill: names,
          proposalId: current.id,
          ...(current.trigger ? { trigger: current.trigger } : {}),
          reason: '用户拒绝该提案，不写盘',
        });
        return { ok: true, mode, id: current.id, report: `${lines.join('\n')}\n\n✗ 已拒绝并移除提案 ${current.id}（技能库未改动）。` };
      }

      if (mode === 'edit') {
        let input = payload?.skills;
        if (input === undefined && payload?.proposal && typeof payload.proposal === 'object')
          input = payload.proposal.skills;
        if (typeof input === 'string') {
          try {
            input = JSON.parse(input);
          } catch (error) {
            return { ok: false, code: 'bad_request', report: `编辑失败：skills 不是合法 JSON（${error?.message ?? error}）。`, error: 'skills 不是合法 JSON。' };
          }
        }
        if (input && !Array.isArray(input) && typeof input === 'object')
          input = input.skills;
        if (!Array.isArray(input))
          return { ok: false, code: 'bad_request', report: '编辑失败：需要传 skills 数组（完整替换后的技能条目）。', error: '缺少 skills 数组。' };
        const validation = validateProposal({ skills: toValidationInput(input) }, store, config);
        if (!validation.ok || validation.skills.length === 0) {
          const errors = validation.errors.length > 0 ? validation.errors : ['提案不能为空'];
          return {
            ok: false,
            code: 'invalid',
            error: errors.join('；'),
            report: `编辑后的提案未通过校验，未保存：\n${errors.map((e) => `- ${e}`).join('\n')}`,
          };
        }
        const warnings = safetyWarningsOf(validation);
        store.updatePendingProposal(current.id, {
          skills: validation.skills,
          safetyWarnings: warnings,
          editedAt: new Date().toISOString(),
          editedBy: exec?.agent?.id ?? 'manual',
        });
        const updated = { ...current, skills: validation.skills };
        store.audit({
          op: 'review.edited',
          skill: updated.skills.map((s) => s.name).join(', '),
          proposalId: current.id,
          ...(current.trigger ? { trigger: current.trigger } : {}),
          reason: `人工编辑并重新校验通过（新名称：${updated.skills.map((s) => `${s.action}:${s.name}`).join(', ')}）`,
        });
        const nextLines = proposalLines(updated);
        if (validation.warnings.length > 0)
          nextLines.push('', '提醒：', ...validation.warnings.map((w) => `- ${w}`));
        return {
          ok: true,
          mode,
          id: current.id,
          report: `${nextLines.join('\n')}\n\n✓ 已更新提案 ${current.id} 并重新校验通过（尚未写盘，确认后 mode=apply）。`,
        };
      }

      // mode === 'apply'
      const validation = validateRecord(current, store, config);
      const warnings = safetyWarningsOf(validation);
      if (!validation.ok || validation.skills.length === 0) {
        const errors = validation.errors.length > 0 ? validation.errors : ['提案为空'];
        const message = `提案 ${current.id} 未通过校验，未写盘：${errors.join('；')}`;
        store.audit({ op: 'review.apply-blocked', skill: names, proposalId: current.id, ...(current.trigger ? { trigger: current.trigger } : {}), reason: errors.join('；') });
        return { ok: false, code: 'invalid', error: message, report: `${lines.join('\n')}\n\n✗ ${message}` };
      }
      const rt = {
        ctx, store, config, signals, logger,
        agent: exec?.agent ?? null,
        memoryScope: config.memoryScope === 'workspace' ? 'workspace' : 'global',
        provenance: current.provenance
          ? { ...current.provenance, id: current.provenance.id ?? current.id, confirmedBy: 'user', confirmedAt: new Date().toISOString() }
          : { id: current.id, trigger: current.source ?? 'auto-evolve', agentId: current.agentId ?? null, confirmedBy: 'user', confirmedAt: new Date().toISOString() },
      };
      const result = await applyProposal(validation.skills, store, { runtime: rt });
      const outcome = `${result.applied.length} 成功 / ${result.failed.length} 失败${warnings.length > 0 ? `（含 ${warnings.length} 条安全提醒）` : ''}`;
      store.audit({
        op: 'review.approved',
        skill: names,
        proposalId: current.id,
        ...(current.trigger ? { trigger: current.trigger } : {}),
        reason: `人工确认写入：${outcome}`,
      });
      for (const a of result.applied)
        lines.push(`✓ ${a.action} ${a.name} 已写入`);
      for (const f of result.failed)
        lines.push(`✗ ${f.action ?? 'apply'} ${f.name} 失败：${f.error}`);
      if (result.failed.length === 0) {
        store.removePendingProposal(current.id);
      } else if (result.applied.length > 0) {
        // Do not make a retry re-apply the skills that already landed. Keep
        // only the failed entries in the pending proposal.
        const remaining = result.failed.map(({ error, ...rest }) => toStoredForm(rest));
        store.updatePendingProposal(current.id, { skills: remaining });
      }
      return {
        ok: result.failed.length === 0,
        mode,
        id: current.id,
        applied: result.applied.map((a) => ({ action: a.action, name: a.name })),
        failed: result.failed.map((f) => ({ action: f.action, name: f.name, error: f.error })),
        error: result.failed.length > 0 ? `${result.failed.length} 项写入失败` : '',
        report: lines.join('\n'),
      };
    });
  };

  return {
    act,
    getState: () => reviewState(runtime),
    runtime,
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

/**
 * Authenticated same-origin JSON endpoint for the in-GUI review panel.
 * The route is registered with auth: 'required' by index.js; this handler
 * additionally rejects cross-origin mutations. The panel can approve, reject,
 * or save an edited proposal; all three go through the same host validation.
 */
export async function handleReviewRequest(service, req, res, { logger = null } = {}) {
  try {
    const method = String(req.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, state: service.getState() });
      return;
    }
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: '只支持 GET/POST' }, { allow: 'GET, POST' });
      return;
    }
    const headers = req.headers ?? {};
    const origin = typeof headers.origin === 'string' ? headers.origin : '';
    if (origin !== '') {
      let ok = false;
      try {
        ok = new URL(origin).host === headers.host;
      } catch {
        ok = false;
      }
      if (!ok) {
        sendJson(res, 403, { ok: false, error: '拒绝跨来源请求' });
        return;
      }
    }
    const site = typeof headers['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'] : '';
    if (site !== '' && site !== 'same-origin' && site !== 'none') {
      sendJson(res, 403, { ok: false, error: '拒绝跨站点请求' });
      return;
    }
    const contentType = typeof headers['content-type'] === 'string' ? headers['content-type'] : '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
      sendJson(res, 415, { ok: false, error: '需要 application/json' });
      return;
    }
    let size = 0;
    const chunks = [];
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > MAX_BODY_BYTES) {
          sendJson(res, 413, { ok: false, error: '请求体过大' });
          req.resume?.();
          return;
        }
        chunks.push(buf);
      }
    } catch {
      sendJson(res, 400, { ok: false, error: '读取请求体失败' });
      return;
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
      return;
    }
    const action = body?.action;
    if (action !== 'approve' && action !== 'reject' && action !== 'edit') {
      sendJson(res, 400, { ok: false, error: '面板只支持 approve、reject 或 edit' });
      return;
    }
    const proposalId = typeof body?.proposalId === 'string' ? body.proposalId.slice(0, 200) : '';
    const payload = action === 'edit' ? { skills: body?.skills } : {};
    const mode = action === 'approve' ? 'apply' : action === 'reject' ? 'reject' : 'edit';
    const result = await service.act(mode, proposalId, payload, null);
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : result.code === 'invalid' ? 409 : 400;
      sendJson(res, status, { ok: false, error: result.error ?? result.report ?? '操作失败' });
      return;
    }
    sendJson(res, 200, { ok: true, message: result.report, state: service.getState() });
  } catch (error) {
    logger?.warn?.(`[skill-evolve] review route failed: ${error?.message ?? error}`);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: '服务器处理失败' });
    else res.end();
  }
}
