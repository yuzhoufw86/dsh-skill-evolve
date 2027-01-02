import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SkillStore } from '../store.js';
import { callModelResilient } from '../propose.js';
import { SignalCollector, buildSessionDigest } from '../signals.js';
import { AutoEvolver } from '../autoEvolver.js';
import { resolveConfig, apply as mount } from '../index.js';
import { buildTools } from '../tools.js';
import {
  budgetStatus, dayKeyOf, ensureTelemetry, formatTelemetry, recordModelCall,
} from '../telemetry.js';
import { escapeHtml, renderReviewReport, writeReviewReport } from '../reviewReport.js';
import { evaluateHistory, evaluateStore, formatEvaluation, runReplayCli } from '../eval.js';

const BODY = [
  '# P2 fixture workflow',
  '',
  '## When to Use',
  '',
  'Use this fixture when verifying telemetry and review tooling under controlled conditions.',
  '',
  '## Procedure',
  '',
  '1. Create a temporary directory.',
  '2. Run the workflow and record the result.',
  '',
  '## Verification',
  '',
  'Confirm the expected marker exists and cleanup succeeds.',
  '',
].join('\n');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'skill-evolve-p2-'));
  const skillsRoot = join(root, 'skills');
  const logsRoot = join(root, 'logs');
  const store = new SkillStore({ skillsRoot, logsRoot });
  return { root, skillsRoot, logsRoot, store, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function proposal(overrides = {}) {
  return { action: 'create', name: 'p2-fixture', description: 'A P2 telemetry fixture workflow', body: BODY, rationale: 'observed twice', ...overrides };
}

function fakeCtx({ stream = [], onStream = null } = {}) {
  const listeners = new Map();
  const registered = new Map();
  const llm = {
    listProviders: () => [{ id: 'commandcode' }],
    listModels: async () => [{ id: 'fixture/model', name: 'Fixture' }],
    stream: async function* (request) {
      onStream?.(request);
      for (const chunk of stream) yield chunk;
    },
  };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name); }, execute: async () => ({ results: [] }) },
    get(service) { return service === 'llm' ? llm : undefined; },
    on(event, listener) { const list = listeners.get(event) ?? []; list.push(listener); listeners.set(event, list); return () => list.splice(list.indexOf(listener), 1); },
    effect(fn) { const cleanup = fn(); this.disposers.push(cleanup); return cleanup; },
    disposers: [],
  };
  return { ctx, listeners, registered, llm };
}

function agentFixture() {
  return {
    id: 'agent-p2',
    session: {
      deriveMessages: () => [
        { role: 'user', content: [{ type: 'text', text: 'Repeat the fixture workflow.' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'I verified the marker.' }] },
      ],
    },
  };
}

test('callModelResilient surfaces real token usage, estimates when absent, and sums retries', async () => {
  const raw = JSON.stringify({ skills: [] });
  const real = await callModelResilient({
    stream: async function* () {
      yield { type: 'text-delta', text: raw };
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, { prompt: 'p', maxTokens: 100 }, { retries: 0 });
  assert.equal(real.error, undefined);
  assert.deepEqual(real.usage, { input: 12, output: 8, total: 20, estimated: false });
  assert.equal(real.attempts, 1);
  assert.equal(typeof real.durationMs, 'number');
  assert.ok(real.durationMs >= 0);

  const estimated = await callModelResilient({
    stream: async function* () {
      yield { type: 'text-delta', text: raw };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, { prompt: 'some prompt text', maxTokens: 100 }, { retries: 0 });
  assert.equal(estimated.usage.estimated, true);
  assert.ok(estimated.usage.total > 0);

  let calls = 0;
  const retried = await callModelResilient({
    stream: async function* () {
      calls += 1;
      if (calls === 1) {
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 0 } };
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited' } } };
        return;
      }
      yield { type: 'text-delta', text: '{"ok":true}' };
      yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 3 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, { prompt: 'p', maxTokens: 100 }, { retries: 1 });
  assert.equal(retried.attempts, 2);
  assert.equal(retried.usage.total, 18);
  assert.equal(retried.usage.input, 15);
});

test('telemetry records calls and persists; budget status enforces call and token caps and rolls over by day', () => {
  const f = fixture();
  try {
    const day1 = new Date(2026, 11, 17, 10, 0, 0).getTime();
    const day2 = day1 + 24 * 3600 * 1000;
    assert.equal(dayKeyOf(day1), '2026-12-17');
    recordModelCall(f.store, { at: day1, trigger: 'auto-evolve:interval', provider: 'commandcode', model: 'fixture/model', attempts: 2, durationMs: 120, usage: { input: 100, output: 40, total: 140, estimated: false } });
    recordModelCall(f.store, { at: day1, trigger: 'manual-learn', provider: 'commandcode', model: 'fixture/model', attempts: 1, durationMs: 30, usage: { input: 20, output: 10, total: 30, estimated: true }, error: 'model call failed: network' });
    const b = budgetStatus(f.store, { dailyModelCallLimit: 2, dailyTokenBudget: 1000 }, day1);
    assert.equal(b.calls, 2);
    assert.equal(b.failures, 1);
    assert.equal(b.retries, 1);
    assert.equal(b.totalTokens, 170);
    assert.equal(b.inputTokens, 120);
    assert.equal(b.outputTokens, 50);
    assert.equal(b.estimatedCalls, 1);
    assert.equal(b.exceeded, true);
    assert.match(b.reason, /call cap/);

    const tokenCapped = budgetStatus(f.store, { dailyModelCallLimit: 0, dailyTokenBudget: 100 }, day1);
    assert.equal(tokenCapped.exceeded, true);
    assert.match(tokenCapped.reason, /token budget/);
    const unlimited = budgetStatus(f.store, { dailyModelCallLimit: 0, dailyTokenBudget: 0 }, day1);
    assert.equal(unlimited.exceeded, false, 'zero means no cap');
    assert.equal(unlimited.callLimit, 0);

    const lines = formatTelemetry(f.store, { dailyModelCallLimit: 2, dailyTokenBudget: 1000 }, day1).join('\n');
    assert.match(lines, /模型调用遥测（2026-12-17）/);
    assert.match(lines, /auto-evolve:interval/);
    assert.match(lines, /已达上限/);
    assert.match(lines, /170/);

    const reopened = new SkillStore({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot });
    assert.equal(reopened.state.telemetry.calls, 2);
    assert.equal(reopened.state.telemetry.tokens.total, 170);

    const nextDay = budgetStatus(f.store, { dailyModelCallLimit: 2, dailyTokenBudget: 1000 }, day2);
    assert.equal(nextDay.day, '2026-12-18');
    assert.equal(nextDay.calls, 0);
    assert.equal(nextDay.totalTokens, 0);
    assert.equal(nextDay.exceeded, false);

    // ensureTelemetry repairs malformed shapes without crashing.
    const repaired = ensureTelemetry({ telemetry: { day: '2026-12-18', calls: 3, tokens: null, byTrigger: [], recent: 'x' } }, day2);
    assert.ok(repaired.tokens && typeof repaired.tokens === 'object');
    assert.ok(Array.isArray(repaired.recent));
    assert.ok(!Array.isArray(repaired.byTrigger));
  } finally { f.cleanup(); }
});

test('budget exhaustion blocks manual proposal tools and automatic reviews without calling the model', async () => {
  const f = fixture();
  try {
    let calls = 0;
    const raw = JSON.stringify({ skills: [proposal()] });
    const fc = fakeCtx({ stream: [{ type: 'text-delta', text: raw }, { type: 'finish', reason: { kind: 'stop' } }], onStream: () => { calls += 1; } });
    const config = resolveConfig({
      skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, provider: 'commandcode', model: 'fixture/model',
      autoEvolve: true, autoApply: false, minSignals: 1, dailyModelCallLimit: 1, dailyTokenBudget: 1000,
    });
    assert.equal(config.dailyModelCallLimit, 1);
    assert.equal(config.dailyTokenBudget, 1000);
    assert.equal(resolveConfig({}).dailyModelCallLimit, 40);
    assert.equal(resolveConfig({}).dailyTokenBudget, 600000);
    recordModelCall(f.store, { trigger: 'manual-learn', provider: 'commandcode', model: 'fixture/model', attempts: 1, durationMs: 1, usage: { input: 10, output: 5, total: 15 } });
    const signals = new SignalCollector({ store: f.store, config });
    const runtime = { ctx: fc.ctx, store: f.store, config, signals, logger: fc.ctx.logger };
    const tools = buildTools(runtime);
    const learn = tools.find((t) => t.name === 'skill_evolve_learn');
    const out = await learn.execute({ digest: 'Repeat the fixture workflow.', mode: 'plan' }, {});
    assert.match(out.report, /今日模型预算已用尽/);
    assert.equal(calls, 0, 'manual learn must not call the model past the cap');
    const status = tools.find((t) => t.name === 'skill_evolve_status');
    const telemetryOut = await status.execute({ detail: 'telemetry' }, {});
    assert.match(telemetryOut.report, /今日模型预算: 调用 1\/1/);
    assert.match(telemetryOut.report, /模型调用遥测/);
    const normalOut = await status.execute({}, {});
    assert.match(normalOut.report, /今日模型预算: 调用 1\/1/);
    assert.match(normalOut.report, /已达上限/);

    // Automatic review is blocked before any model call too.
    f.store.addSignal({ at: Date.now(), agentId: 'agent-p2', kind: 'tool-failure', detail: 'x', signature: 'x', tool: 'shell', count: 1 });
    const evolver = new AutoEvolver({ ctx: fc.ctx, store: f.store, config, signals, logger: fc.ctx.logger });
    const result = await evolver.review(agentFixture(), 'agent-p2', { trigger: 'manual' });
    assert.equal(result, null);
    assert.equal(calls, 0, 'auto review must not call the model past the cap');
    assert.ok(f.store.recentAudit(30).some((a) => a.op === 'auto-evolve.skipped' && /模型预算已用尽/.test(a.reason)));
  } finally { f.cleanup(); }
});

test('apply_pending mode=reject removes the proposal without writing and audits the decision', async () => {
  const f = fixture();
  try {
    const fc = fakeCtx();
    const config = resolveConfig({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, provider: 'commandcode', model: 'fixture/model', autoEvolve: false });
    const signals = new SignalCollector({ store: f.store, config });
    const runtime = { ctx: fc.ctx, store: f.store, config, signals, logger: fc.ctx.logger };
    const tools = buildTools(runtime);
    f.store.addPendingProposal({ id: 'prop-reject-1', at: new Date().toISOString(), agentId: 'agent-p2', source: 'auto-evolve', trigger: 'correction', provenance: { provider: 'commandcode', model: 'fixture/model' }, skills: [proposal()] });
    assert.equal(f.store.pendingProposals().length, 1);
    const tool = tools.find((t) => t.name === 'skill_evolve_apply_pending');
    assert.deepEqual(tool.parameters.properties.mode.enum, ['plan', 'apply', 'reject', 'edit']);
    const plan = await tool.execute({ mode: 'plan' }, {});
    assert.match(plan.report, /p2-fixture/);
    assert.equal(f.store.pendingProposals().length, 1, 'plan keeps the proposal');
    const rejected = await tool.execute({ mode: 'reject' }, {});
    assert.match(rejected.report, /已拒绝并移除提案 prop-reject-1/);
    assert.equal(f.store.pendingProposals().length, 0);
    assert.equal(f.store.managedSkills().length, 0, 'reject must not write any skill');
    const audit = f.store.recentAudit(10);
    assert.ok(audit.some((a) => a.op === 'review.rejected' && a.proposalId === 'prop-reject-1' && a.skill === 'p2-fixture'));
    const again = await tool.execute({}, {});
    assert.match(again.report, /没有待确认的提案/);
  } finally { f.cleanup(); }
});

test('review report renders an offline escaped HTML preview with pending diffs, watches and telemetry', async () => {
  const f = fixture();
  try {
    const now = new Date(2026, 11, 17, 12, 34, 56).getTime();
    f.store.createSkill({ name: 'existing-skill', description: 'An existing fixture workflow', body: BODY });
    f.store.addPendingProposal({
      id: 'prop-report-1', at: new Date(now).toISOString(), agentId: 'agent-p2', source: 'auto-evolve', trigger: 'correction',
      provenance: { provider: 'commandcode', model: 'fixture/model', signalCount: 3 },
      safetyWarnings: [{ rule: 'unsafe-eval', severity: 'warn', title: 'unsafe <eval>' }],
      skills: [{
        action: 'patch', name: 'existing-skill', rationale: 'Observed <script>alert(1)</script> & more',
        edits: [{ old_text: '## Verification', new_text: '## Verification\n\nReport preview marker.' }],
      }],
    });
    f.store.addPendingProposal({ id: 'prop-report-2', at: new Date(now).toISOString(), agentId: 'agent-p2', source: 'auto-evolve', trigger: 'interval', skills: [proposal({ name: 'brand-new-skill', description: 'A brand new fixture skill' })] });
    f.store.state.watches = [
      { id: 'w1', name: 'existing-skill', action: 'patch', status: 'stable', startedAt: now - 60000, finalizedAt: now, attempts: 8, failures: 1, proposalId: 'p-old' },
      { id: 'w2', name: 'brand-new-skill', action: 'create', status: 'auto-archived', startedAt: now - 5000, finalizedAt: null, attempts: 6, failures: 3, proposalId: 'p-new', reason: '回归监视自动归档' },
      { id: 'w3', name: 'pending-skill', action: 'patch', status: 'watching', startedAt: now, finalizedAt: null, attempts: 0, failures: 0 },
    ];
    f.store.audit({ op: 'auto-evolve.proposed', skill: 'existing-skill, brand-new-skill', trigger: 'correction', proposalId: 'prop-report-1', reason: '待确认<test>' });
    recordModelCall(f.store, { at: now, trigger: 'auto-evolve:manual', provider: 'commandcode', model: 'fixture/model', attempts: 1, durationMs: 432, usage: { input: 100, output: 50, total: 150, estimated: false } });

    const rendered = renderReviewReport(f.store, { autoApply: false }, { now });
    assert.equal(rendered.pending, 2);
    assert.equal(rendered.watching, 1);
    assert.equal(rendered.calls, 1);
    assert.equal(rendered.tokens, 150);
    assert.ok(!/<script>/.test(rendered.html), 'no raw script tag may survive escaping');
    assert.ok(rendered.html.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; more'));
    assert.ok(rendered.html.includes('unsafe &lt;eval&gt;'));
    assert.ok(rendered.html.includes('待确认&lt;test&gt;'));
    assert.match(rendered.html, /人工审阅报告/);
    assert.match(rendered.html, /预计补丁后版本/);
    assert.match(rendered.html, /Report preview marker\./);
    assert.match(rendered.html, /新增技能正文/);
    assert.match(rendered.html, /已自动归档/);
    assert.match(rendered.html, /稳定通过/);
    assert.match(rendered.html, /观察中/);
    assert.match(rendered.html, /cmd|fixture\/model/);
    assert.match(rendered.html, /今日模型遥测与预算/);
    assert.equal(escapeHtml(`"'&<>`), '&quot;&#39;&amp;&lt;&gt;');

    const written = writeReviewReport(f.store, { autoApply: false }, { now });
    assert.ok(existsSync(written.file));
    assert.ok(written.file.endsWith('review-2026-12-17-123456.html'));
    assert.ok(existsSync(join(f.store.paths.reportsRoot, 'review-latest.html')));
    assert.equal(readFileSync(written.file, 'utf8'), rendered.html);
    assert.equal(readFileSync(join(f.store.paths.reportsRoot, 'review-latest.html'), 'utf8'), rendered.html);

    const fc = fakeCtx();
    const config = resolveConfig({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, provider: 'commandcode', model: 'fixture/model', autoEvolve: false });
    const tools = buildTools({ ctx: fc.ctx, store: f.store, config, signals: new SignalCollector({ store: f.store, config }), logger: fc.ctx.logger });
    const tool = tools.find((t) => t.name === 'skill_evolve_report');
    assert.ok(tool);
    const out = await tool.execute({}, {});
    assert.match(out.report, /审阅报告已生成/);
    assert.match(out.report, /待确认提案 2 条/);
    assert.ok(f.store.recentAudit(10).some((a) => a.op === 'review.report'));
  } finally { f.cleanup(); }
});

test('skill_evolve_review immediately reviews the calling agent session and records telemetry', async () => {
  const f = fixture();
  try {
    const raw = JSON.stringify({ skills: [proposal({ rationale: 'manual review should capture this' })] });
    let modelCalls = 0;
    const fc = fakeCtx({
      stream: [{ type: 'text-delta', text: raw }, { type: 'usage', usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50 } }, { type: 'finish', reason: { kind: 'stop' } }],
      onStream: () => { modelCalls += 1; },
    });
    const config = resolveConfig({
      skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, provider: 'commandcode', model: 'fixture/model',
      autoEvolve: true, autoApply: false, nudgeInterval: 99, minSignals: 1, minReviewGapMinutes: 60, maxReviewsPerDay: 1,
    });
    const mounted = mount(fc.ctx, config);
    assert.equal(mounted, undefined, 'Cordis plugin apply must not return a business object as an effect');
    const tool = fc.registered.get('skill_evolve_review');
    assert.ok(tool, 'skill_evolve_review is registered');
    assert.equal(fc.registered.size, 8);

    const empty = await tool.execute({}, {});
    assert.match(empty.report, /没有可用的会话上下文/);
    assert.equal(modelCalls, 0);

    const agent = agentFixture();
    assert.ok(buildSessionDigest(agent).length > 0);
    const out = await tool.execute({}, { agent });
    assert.match(out.report, /已生成待确认提案 prop-/);
    assert.equal(modelCalls, 1, 'manual review bypasses nudge threshold/cooldown');
    const freshStore = () => new SkillStore({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot });
    assert.equal(freshStore().pendingProposals().length, 1);
    assert.equal(freshStore().managedSkills().length, 0, 'autoApply=false still parks manual review proposals');
    const t = freshStore().state.telemetry;
    assert.equal(t.calls, 1);
    assert.equal(t.tokens.total, 50);
    assert.equal(t.tokens.input, 30);
    assert.equal(t.tokens.output, 20);
    assert.equal(t.tokens.estimated, 0);
    assert.equal(t.byTrigger['auto-evolve:manual'].calls, 1);
    assert.ok(f.store.recentAudit(20).some((a) => a.op === 'auto-evolve.proposed' && a.trigger === 'manual'));
  } finally { f.cleanup(); }
});

test('offline replay evaluation computes funnel, watch regression and human rejection metrics without mutation', () => {
  const entries = [
    { at: '2026-12-15T10:00:00.000Z', op: 'auto-evolve.applied', skill: 'skill-a', trigger: 'interval', proposalId: 'p1' },
    { at: '2026-12-15T11:00:00.000Z', op: 'auto-evolve.proposed', skill: 'skill-b', trigger: 'correction', proposalId: 'p2' },
    { at: '2026-12-15T12:00:00.000Z', op: 'auto-evolve.rejected', skill: '', trigger: 'correction', proposalId: 'p3' },
    { at: '2026-12-16T09:00:00.000Z', op: 'auto-evolve.failed', skill: '', trigger: 'interval' },
    { at: '2026-12-16T10:00:00.000Z', op: 'auto-evolve.nothing', skill: '', trigger: 'interval' },
    { at: '2026-12-16T11:00:00.000Z', op: 'auto-evolve.skipped', skill: '', trigger: 'interval' },
    { at: '2026-12-16T12:00:00.000Z', op: 'skill.watch-stable', skill: 'skill-a', proposalId: 'p1' },
    { at: '2026-12-16T13:00:00.000Z', op: 'skill.auto-rollback', skill: 'skill-b', proposalId: 'p2' },
    { at: '2026-12-16T14:00:00.000Z', op: 'review.rejected', skill: 'skill-c', proposalId: 'p2' },
    { at: '2026-12-16T15:00:00.000Z', op: 'plugin.mount', skill: '' },
    { at: '2026-12-16T15:01:00.000Z', op: 'auto-evolve.applied', skill: 'skill-a', trigger: 'correction', proposalId: 'p4' },
  ];
  const before = JSON.stringify(entries);
  const s = evaluateHistory(entries);
  assert.equal(JSON.stringify(entries), before, 'evaluation is pure');
  assert.equal(s.totals.entries, 11);
  assert.equal(s.totals.autoApplied, 2);
  assert.equal(s.totals.autoProposed, 1);
  assert.equal(s.totals.autoRejectedByValidation, 1);
  assert.equal(s.totals.autoFailed, 1);
  assert.equal(s.totals.autoNothing, 1);
  assert.equal(s.totals.autoSkipped, 1);
  assert.equal(s.totals.autoReviewOutcomes, 6);
  assert.equal(s.totals.autoApplyRate, 2 / 3);
  assert.equal(s.totals.validationRejectRate, 1 / 6);
  assert.equal(s.totals.autoFailureRate, 1 / 6);
  assert.equal(s.totals.nothingRate, 1 / 6);
  assert.equal(s.totals.watchStable, 1);
  assert.equal(s.totals.autoRollback, 1);
  assert.equal(s.totals.watchRegressionRate, 0.5);
  assert.equal(s.totals.humanRejected, 1);
  assert.equal(s.totals.humanRejectRate, 1);
  assert.equal(s.byTrigger.interval.applied, 1);
  assert.equal(s.byTrigger.interval.failed, 1);
  assert.equal(s.byTrigger.correction.proposed, 1);
  assert.equal(s.bySkill['skill-a'].applied, 2);
  assert.equal(s.bySkill['skill-b'].autoRollback, 1);
  assert.equal(s.byDay['2026-12-16'].autoApplied, 1);
  assert.equal(s.byDay['2026-12-15'].autoApplied, 1);
  // Since p2 was proposed then rejected, it must not remain pending.
  assert.equal(s.totals.pendingProposalsSeen, 0);
  const text = formatEvaluation(s);
  assert.match(text, /离线回放评测/);
  assert.match(text, /自动写盘率/);
  assert.match(text, /50\.0%/);
  assert.match(text, /2026-12-15.*2026-12-16/);

  const zero = evaluateHistory([]);
  assert.equal(zero.totals.autoApplyRate, null);
  assert.match(formatEvaluation(zero), /—（无样本）/);
  assert.equal(evaluateHistory(null).totals.entries, 0);

  const f = fixture();
  try {
    f.store.audit({ at: '2026-12-17T01:00:00.000Z', op: 'auto-evolve.applied', skill: 'x', trigger: 'manual', proposalId: 'p9' });
    f.store.audit({ at: '2026-12-17T01:05:00.000Z', op: 'skill.watch-stable', skill: 'x', proposalId: 'p9' });
    const evalStore = evaluateStore(f.store);
    assert.equal(evalStore.totals.autoApplied, 1);
    assert.equal(evalStore.totals.watchStable, 1);
    const parsed = JSON.parse(runReplayCli(['--logs', f.logsRoot, '--json']));
    assert.equal(parsed.totals.autoApplied, 1);
    assert.match(runReplayCli(['--logs', f.logsRoot]), /dsh-skill-evolve 离线回放评测/);
    assert.equal(runReplayCli([]), '用法: node eval.js --logs <logsRoot> [--json] [--out <file>]');
  } finally { f.cleanup(); }
});
