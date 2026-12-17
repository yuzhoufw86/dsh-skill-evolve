/**
 * Offline, self-contained HTML review report for dsh-skill-evolve.
 *
 * The report is written under <logsRoot>/reports/ and is plain static HTML
 * (no scripts, no network calls). Every dynamic string is HTML-escaped. It
 * gives a human reviewer the same picture the model-only flow lacks:
 *   - pending proposals with per-skill change previews (new body or patch edits)
 *   - post-apply watches and how they ended (passed / rolled back / superseded)
 *   - the most recent audit entries
 *   - today's model telemetry and remaining budget
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { budgetStatus, dayKeyOf, ensureTelemetry } from './telemetry.js';

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function truncate(text, max = 12000) {
  const s = String(text ?? '');
  if (s.length <= max) return { text: s, cut: false };
  return { text: `${s.slice(0, max)}\n…（已截断，原长 ${s.length} 字符）`, cut: true };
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

function hhmmss(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function fmtTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z');
}

const WATCH_STATUS = {
  watching: ['观察中', 'st-watching'],
  stable: ['稳定通过', 'st-ok'],
  'rolled-back': ['已自动回滚', 'st-bad'],
  'auto-archived': ['已自动归档（可恢复）', 'st-bad'],
  regressed: ['回归但未能自动回退，需人工', 'st-bad'],
  missing: ['技能已缺失，需人工', 'st-bad'],
  'revert-failed': ['回退失败，需人工', 'st-bad'],
  superseded: ['被新写入替代', 'st-muted'],
  closed: ['已关闭', 'st-muted'],
};

function renderPatchPreview(skill, store) {
  const parts = [];
  const edits = Array.isArray(skill.edits) ? skill.edits : [];
  let original = '';
  try {
    original = store.readSkill(skill.name)?.raw ?? '';
  } catch {
    original = '';
  }
  if (skill.action === 'patch' && original) {
    parts.push('<div class="label">当前版本（补丁前）</div>');
    parts.push(`<pre class="code old">${escapeHtml(original)}</pre>`);
  }
  if (edits.length > 0) {
    parts.push('<div class="label">编辑（- 旧文本 / + 新文本，每处替换前先确认原文恰好出现一次）</div>');
    for (const [i, e] of edits.entries()) {
      parts.push(`<div class="edit"><div class="edit-head">编辑 #${i + 1}</div>`);
      parts.push(`<pre class="code old">- ${escapeHtml(e?.old_text ?? '')}</pre>`);
      parts.push(`<pre class="code new">+ ${escapeHtml(e?.new_text ?? '')}</pre></div>`);
    }
    if (original) {
      const result = applyPatchedText(original, edits);
      parts.push(`<div class="label">预计补丁后版本（本地预览，${result.applied}/${edits.length} 处可在当前版本直接匹配）</div>`);
      parts.push(`<pre class="code new">${escapeHtml(truncate(result.text).text)}</pre>`);
    }
  } else if (skill.action === 'patch' && original) {
    parts.push('<div class="label">预计补丁后版本（仅描述/分区/支持文件变更）</div>');
    parts.push(`<pre class="code new">${escapeHtml(truncate(original).text)}</pre>`);
  }
  if (skill.action === 'create' || !original) {
    const body = String(skill.body ?? '');
    if (body) {
      parts.push('<div class="label">新增技能正文</div>');
      parts.push(`<pre class="code new">${escapeHtml(truncate(body).text)}</pre>`);
    }
  }
  if (!parts.length) parts.push('<div class="muted">（该技能条目没有可预览的正文或编辑）</div>');
  return parts.join('\n');
}

function renderProposal(p, store) {
  const skills = Array.isArray(p.skills) ? p.skills : [];
  const warnings = Array.isArray(p.safetyWarnings) ? p.safetyWarnings : [];
  const out = [];
  out.push(`<details class="card" open>`);
  out.push(`<summary><span class="mono">${escapeHtml(p.id ?? '（无 id）')}</span> · ${escapeHtml(p.source ?? 'proposal')} / ${escapeHtml(p.trigger ?? '?')} · ${escapeHtml(fmtTime(p.at))} · ${skills.length} 项</summary>`);
  const prov = p.provenance ?? {};
  out.push('<div class="meta">');
  out.push(`<span>会话: ${escapeHtml(p.agentId ?? '—')}</span>`);
  out.push(`<span>触发: ${escapeHtml(p.trigger ?? '—')}</span>`);
  if (prov.model || prov.provider) out.push(`<span>模型: ${escapeHtml(`${prov.provider ?? '?'}/${prov.model ?? '?'}`)}</span>`);
  if (prov.signalCount !== undefined) out.push(`<span>信号数: ${escapeHtml(prov.signalCount)}</span>`);
  out.push('</div>');
  if (warnings.length > 0) {
    out.push('<div class="warn">安全提醒（apply 前请先人工确认）:<ul>');
    for (const w of warnings) out.push(`<li>${escapeHtml(w.title ?? w.rule ?? JSON.stringify(w))}</li>`);
    out.push('</ul></div>');
  }
  for (const s of skills) {
    const action = s.action === 'create' ? '新增' : '补丁';
    out.push(`<div class="skill">`);
    out.push(`<h3><span class="badge act-${escapeHtml(s.action)}">${escapeHtml(action)}</span> <span class="mono">${escapeHtml(s.name)}</span></h3>`);
    if (s.description) out.push(`<div class="desc"><b>描述:</b> ${escapeHtml(s.description)}</div>`);
    if (s.rationale) out.push(`<div class="desc"><b>理由:</b> ${escapeHtml(s.rationale)}</div>`);
    if (s.section) out.push(`<div class="desc"><b>分区:</b> ${escapeHtml(s.section)}</div>`);
    if (Array.isArray(s.supportFiles) && s.supportFiles.length > 0) {
      out.push(`<div class="desc"><b>支持文件:</b> ${s.supportFiles.map((f) => escapeHtml(f?.path)).join(', ')}</div>`);
    }
    out.push(renderPatchPreview(s, store));
    out.push('</div>');
  }
  out.push('</details>');
  return out.join('\n');
}

function renderWatch(w) {
  const [label, cls] = WATCH_STATUS[w.status] ?? [String(w.status ?? '未知'), 'st-muted'];
  const out = [];
  out.push('<tr>');
  out.push(`<td class="mono">${escapeHtml(w.name)}</td>`);
  out.push(`<td>${escapeHtml(w.action ?? '—')}</td>`);
  out.push(`<td><span class="pill ${cls}">${escapeHtml(label)}</span></td>`);
  out.push(`<td>${escapeHtml(fmtTime(w.startedAt))}</td>`);
  out.push(`<td>${escapeHtml(fmtTime(w.finalizedAt))}</td>`);
  out.push(`<td class="num">${escapeHtml(w.attempts ?? 0)} / ${escapeHtml(w.failures ?? 0)}</td>`);
  const msgs = [];
  if (w.reason) msgs.push(w.reason);
  if (w.rollback) msgs.push(`回滚到 ${w.rollback.to ?? '?'}：${w.rollback.reason ?? ''}`);
  if (w.metrics) msgs.push(JSON.stringify(w.metrics));
  out.push(`<td class="small">${escapeHtml(truncate(msgs.join(' ｜ '), 500).text)}</td>`);
  out.push('</tr>');
  return out.join('');
}

export function renderReviewReport(store, config = {}, { now = Date.now() } = {}) {
  const state = store.state ?? {};
  const pending = store.pendingProposals().slice().reverse();
  const watches = Array.isArray(state.watches) ? state.watches.slice().reverse() : [];
  const active = watches.filter((w) => w.status === 'watching').length;
  const audit = typeof store.recentAudit === 'function' ? store.recentAudit(40) : [];
  const budget = budgetStatus(store, config, now);
  const t = ensureTelemetry(state, now);
  const generated = new Date(now);
  const out = [];
  out.push('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">');
  out.push('<meta name="viewport" content="width=device-width, initial-scale=1">');
  out.push(`<title>dsh-skill-evolve 人工审阅报告 · ${escapeHtml(dayKeyOf(now))}</title>`);
  out.push(`<style>
:root{color-scheme:light dark;--fg:#1f2328;--muted:#656d76;--bg:#ffffff;--card:#f6f8fa;--border:#d0d7de;--old:#ffebe9;--new:#dafbe1;--ok:#1a7f37;--bad:#cf222e;--warn:#9a6700;}
@media (prefers-color-scheme:dark){:root{--fg:#e6edf3;--muted:#8b949e;--bg:#0d1117;--card:#161b22;--border:#30363d;--old:#3d1515;--new:#12351f;--ok:#3fb950;--bad:#f85149;--warn:#d29922;}}
*{box-sizing:border-box}body{font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:var(--fg);background:var(--bg);margin:0;padding:24px;line-height:1.5;font-size:14px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 10px;border-bottom:1px solid var(--border);padding-bottom:6px}h3{font-size:15px;margin:0 0 8px}
.muted,.small{color:var(--muted)}.small{font-size:12px}.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:14px 0}
.stat{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:10px 12px}
.stat .v{font-size:20px;font-weight:600}.stat .k{font-size:12px;color:var(--muted)}
.card{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:10px 14px;margin:10px 0}
summary{cursor:pointer;font-weight:600}
.meta{display:flex;flex-wrap:wrap;gap:6px 18px;color:var(--muted);font-size:12px;margin:6px 0 10px}
.warn{color:var(--warn);border:1px solid var(--warn);border-radius:6px;padding:8px 10px;margin:8px 0;font-size:13px}
.skill{border-top:1px dashed var(--border);padding:10px 0}
.badge{font-size:11px;border-radius:10px;padding:1px 8px;color:#fff;background:var(--muted)}.act-create{background:var(--ok)}.act-patch{background:#0969da}
.desc{margin:2px 0;font-size:13px;white-space:pre-wrap}
.label{font-size:12px;color:var(--muted);margin:8px 0 3px;font-weight:600}
pre.code{margin:0 0 6px;padding:8px 10px;border-radius:6px;overflow:auto;max-height:360px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;white-space:pre-wrap;word-break:break-word;border:1px solid var(--border)}
pre.old{background:var(--old)}pre.new{background:var(--new)}
table{width:100%;border-collapse:collapse;font-size:12px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--border);vertical-align:top}th{color:var(--muted);font-weight:600}td.num{text-align:right;white-space:nowrap}
.pill{font-size:11px;border-radius:10px;padding:1px 8px;border:1px solid var(--border)}.st-ok{color:var(--ok);border-color:var(--ok)}.st-bad{color:var(--bad);border-color:var(--bad)}.st-watching{color:#0969da;border-color:#0969da}.st-muted{color:var(--muted)}
.two{display:grid;grid-template-columns:1fr 1fr;gap:16px}@media (max-width:900px){.two{grid-template-columns:1fr}}
ul.plain{margin:4px 0;padding-left:18px}code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;background:var(--card);padding:1px 4px;border-radius:4px}
</style></head><body>`);

  out.push(`<h1>dsh-skill-evolve 人工审阅报告</h1>`);
  out.push(`<div class="muted">生成时间 ${escapeHtml(generated.toISOString())} · 插件 ${escapeHtml('dsh-skill-evolve')} · 自动应用 <b>${config.autoApply === true ? '开启' : '关闭'}</b> · 静态离线文件（无脚本、无网络请求）</div>`);

  out.push('<div class="grid">');
  out.push(`<div class="stat"><div class="v">${pending.length}</div><div class="k">待确认提案</div></div>`);
  out.push(`<div class="stat"><div class="v">${active}</div><div class="k">观察中的写后监视</div></div>`);
  out.push(`<div class="stat"><div class="v">${budget.calls}${budget.callLimit > 0 ? `/${budget.callLimit}` : ''}</div><div class="k">今日模型调用</div></div>`);
  out.push(`<div class="stat"><div class="v">${budget.totalTokens}${budget.tokenLimit > 0 ? `/${budget.tokenLimit}` : ''}</div><div class="k">今日 tokens${budget.exceeded ? '（已达上限）' : ''}</div></div>`);
  out.push('</div>');

  out.push('<h2>一、待确认提案（人审入口）</h2>');
  if (pending.length === 0) {
    out.push('<div class="card muted">当前没有待确认提案。自动复盘产生的提案会出现在这里；用 <code>skill_evolve_apply_pending</code> 的 <code>mode=plan / apply / reject</code> 查看、确认写入或拒绝。</div>');
  } else {
    out.push(`<div class="muted">共 ${pending.length} 条，最新在前。请逐条核对变更预览；确认后用 <code>skill_evolve_apply_pending</code>（默认最新一条，可传 proposalId）<code>mode=apply</code> 写入，<code>mode=reject</code> 拒绝。</div>`);
    for (const p of pending.slice(0, 30)) out.push(renderProposal(p, store));
    if (pending.length > 30) out.push(`<div class="muted">仅显示最新 30 条，另有 ${pending.length - 30} 条更早的提案。</div>`);
  }

  out.push('<h2>二、写后观察与回滚结局</h2>');
  if (watches.length === 0) {
    out.push('<div class="card muted">还没有写后观察记录。每次 apply 后会在回归监视开启时登记一条 watch。</div>');
  } else {
    out.push('<table><thead><tr><th>技能</th><th>动作</th><th>状态</th><th>开始</th><th>结束</th><th>尝试/失败</th><th>说明</th></tr></thead><tbody>');
    for (const w of watches.slice(0, 60)) out.push(renderWatch(w));
    out.push('</tbody></table>');
    if (watches.length > 60) out.push(`<div class="muted">仅显示最新 60 条，另有 ${watches.length - 60} 条更早的监视。</div>`);
    const rolled = watches.filter((w) => ['rolled-back', 'auto-archived'].includes(w.status)).length;
    const bad = watches.filter((w) => ['regressed', 'missing', 'revert-failed'].includes(w.status)).length;
    out.push(`<div class="muted small" style="margin-top:6px">合计 ${watches.length} 条监视，其中已自动回滚/归档 ${rolled} 条，回归但需人工处理 ${bad} 条。回滚是启发式护栏（同一 agent 的失败率对照近期基线），不是因果证明；都记录在审计日志里，仍可人工恢复。</div>`);
  }

  out.push('<div class="two"><div>');
  out.push('<h2>三、今日模型遥测与预算</h2>');
  out.push(`<div class="card"><div>调用 ${budget.calls} 次（失败 ${budget.failures} · 重试 ${budget.retries}）· 累计耗时 ${(budget.durationMs / 1000).toFixed(1)}s</div>`);
  out.push(`<div>tokens：输入 ${budget.inputTokens} / 输出 ${budget.outputTokens} / 合计 ${budget.totalTokens}（其中 ${budget.estimatedCalls} 次为字符估算）</div>`);
  out.push(`<div>预算：${budget.callLimit > 0 ? `每日最多 ${budget.callLimit} 次调用` : '调用次数不限'} · ${budget.tokenLimit > 0 ? `每日最多 ${budget.tokenLimit} tokens` : 'tokens 不限'} · <b>${budget.exceeded ? `已达上限：${escapeHtml(budget.reason)}` : '未超限'}</b></div>`);
  const triggers = Object.entries(t.byTrigger ?? {});
  if (triggers.length > 0) {
    out.push('<ul class="plain">');
    for (const [name, slot] of triggers) out.push(`<li><code>${escapeHtml(name)}</code>：${escapeHtml(slot.calls)} 次 · 失败 ${escapeHtml(slot.failures)} · tokens ${escapeHtml(slot.tokens)}</li>`);
    out.push('</ul>');
  }
  out.push('</div></div><div>');
  out.push('<h2>四、最近审计（最多 40 条）</h2>');
  if (audit.length === 0) out.push('<div class="card muted">暂无审计记录。</div>');
  else {
    out.push('<div class="card"><table><thead><tr><th>时间</th><th>op</th><th>技能</th><th>说明</th></tr></thead><tbody>');
    for (const a of audit.slice().reverse()) {
      out.push(`<tr><td class="small">${escapeHtml(truncate(fmtTime(a.at), 30).text)}</td><td class="mono">${escapeHtml(a.op ?? '')}</td><td class="mono">${escapeHtml(a.skill ?? '')}</td><td class="small">${escapeHtml(truncate(a.reason ?? a.proposalId ?? '', 260).text)}</td></tr>`);
    }
    out.push('</tbody></table></div>');
  }
  out.push('</div></div>');
  out.push('<div class="muted small" style="margin-top:20px">报告由 dsh-skill-evolve 的 <code>skill_evolve_report</code> 工具在本地生成；所有字段均已 HTML 转义。技能库与审计日志的完整原件仍保存在插件日志目录。</div>');
  out.push('</body></html>');
  const html = out.join('\n');
  return { html, pending: pending.length, watching: active, calls: budget.calls, tokens: budget.totalTokens, watches: watches.length };
}

export function writeReviewReport(store, config = {}, { now = Date.now() } = {}) {
  const reportsDir = store?.paths?.reportsRoot ?? join(store.paths.logRoot, 'reports');
  mkdirSync(reportsDir, { recursive: true });
  const { html, ...counts } = renderReviewReport(store, config, { now });
  const d = new Date(now);
  const file = join(reportsDir, `review-${dayKeyOf(now)}-${hhmmss(d)}.html`);
  writeFileSync(file, html, 'utf8');
  try {
    writeFileSync(join(reportsDir, 'review-latest.html'), html, 'utf8');
  } catch {}
  return { file, ...counts };
}
