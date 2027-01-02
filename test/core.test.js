import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SkillStore,
  validateSkillName,
  validateSupportFilePath,
  findNearDuplicateSection,
  MAX_SKILL_SECTIONS,
} from '../store.js';
import { callModel, callModelResilient, extractJSON, resolveModel, validateProposal, applyProposal } from '../propose.js';
import { buildTools } from '../tools.js';
import { SignalCollector, buildSessionDigest } from '../signals.js';
import { AutoEvolver } from '../autoEvolver.js';
import { AutoCurator } from '../autoCurator.js';
import { planDeterministic, applyCuratorPlan, archiveDeterministic } from '../curator.js';
import { resolveConfig, apply as mount } from '../index.js';

const BODY = [
  '# Reliable fixture workflow',
  '',
  '## When to Use',
  '',
  'Use this fixture to verify a repeatable workflow under controlled conditions.',
  '',
  '## Procedure',
  '',
  '1. Create a temporary directory and isolate the test data.',
  '2. Record the starting state and run the operation.',
  '3. Compare the final state with the recorded expectation.',
  '',
  '## Verification',
  '',
  'Confirm that the expected marker exists and that the cleanup succeeds.',
  'This fixture is intentionally longer than one hundred and twenty characters.',
  '',
].join('\n');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'skill-evolve-'));
  const skillsRoot = join(root, 'skills');
  const logsRoot = join(root, 'logs');
  const store = new SkillStore({ skillsRoot, logsRoot });
  return { root, skillsRoot, logsRoot, store, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function proposal(overrides = {}) {
  return { action: 'create', name: 'fixture-workflow', description: 'A repeatable fixture workflow', body: BODY, ...overrides };
}

async function expectTool(tools, name, args, exec = {}) {
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `missing tool ${name}`);
  return tool.execute(args, exec);
}

function fakeCtx({ stream = [], models = [{ id: 'fixture/model', name: 'Fixture' }] } = {}) {
  const listeners = new Map();
  const registered = new Map();
  const tools = {
    execute: async ({ calls }) => ({ results: calls.map((c) => ({ callId: c.id, result: { isError: false, content: [{ type: 'text', text: 'memory ok' }], value: { ok: true } } })) }),
  };
  const llm = {
    listProviders: () => [{ id: 'commandcode' }, { id: 'other' }],
    listModels: async (pid) => (pid === 'commandcode' ? models : [{ id: 'other/model', name: 'Other' }]),
    stream: async function* () { for (const chunk of stream) yield chunk; },
  };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name); }, execute: tools.execute },
    get(service) { return service === 'llm' ? llm : undefined; },
    on(event, listener) { const list = listeners.get(event) ?? []; list.push(listener); listeners.set(event, list); return () => list.splice(list.indexOf(listener), 1); },
    effect(fn) { const cleanup = fn(); this.disposers.push(cleanup); return cleanup; },
    disposers: [],
  };
  return { ctx, listeners, registered, llm, tools };
}

test('skill names conform to DSH kebab-case and traversal names are rejected', () => {
  for (const good of ['a', 'code-review', 'x1-y2-z3', 'a'.repeat(64)]) assert.equal(validateSkillName(good), '');
  for (const bad of ['', 'A', 'a_b', 'a--b', 'a..b', '../escape', 'a/b', 'a\\b', 'é', 'a'.repeat(65), '-a', 'a-'])
    assert.notEqual(validateSkillName(bad), '', `should reject ${bad}`);
});

test('support file paths only allow the four safe support directories', () => {
  for (const good of ['references/a.md', 'templates/t.json', 'scripts/run_1.ps1', 'assets/logo.svg'])
    assert.equal(validateSupportFilePath(good), '');
  for (const bad of ['../a', 'references/../a', 'references/a/b', 'references/', 'references/..', 'references/con.txt', 'other/a', 'references/a:b', 'references/a*', ''])
    assert.notEqual(validateSupportFilePath(bad), '', `should reject ${bad}`);
});

test('store creates a native SKILL.md, rewrites it with backups, rolls back and archives reversibly', () => {
  const f = fixture();
  try {
    const rec = f.store.createSkill({ name: 'fixture-workflow', description: 'A repeatable fixture workflow', body: BODY, extra: { category: 'tests' } });
    const initialRaw = readFileSync(rec.path, 'utf8');
    assert.match(initialRaw, /^---\n/);
    assert.match(initialRaw, /managed_by: dsh-skill-evolve/);
    assert.equal(initialRaw.split('name: fixture-workflow').length - 1, 1, 'only one frontmatter name');
    assert.equal(f.store.scanSkills().length, 1);
    assert.equal(f.store.managedSkills().length, 1);
    assert.throws(() => f.store.createSkill({ name: 'fixture-workflow', description: 'Again unique', body: BODY }), /已存在/);
    assert.throws(() => f.store.writeSupportFile('fixture-workflow', '../escape.md', 'x'));
    const ref = f.store.writeSupportFile('fixture-workflow', 'references/notes.md', '# Notes\n');
    assert.equal(readFileSync(ref, 'utf8'), '# Notes\n');
    const patched = f.store.patchSkill({ name: 'fixture-workflow', section: '## Pitfall\n\nKeep a backup before editing.\n' });
    assert.match(readFileSync(patched.path, 'utf8'), /## Pitfall/);
    assert.equal(f.store.listVersions('fixture-workflow').length, 1);
    assert.equal(f.store.rollback('fixture-workflow'), patched.version);
    assert.doesNotMatch(readFileSync(rec.path, 'utf8'), /## Pitfall/);
    const archiveDir = f.store.archive('fixture-workflow', 'expired');
    assert.equal(f.store.readSkill('fixture-workflow'), null);
    assert.match(readFileSync(join(archiveDir, 'SKILL.md'), 'utf8'), /fixture/);
    assert.match(readFileSync(join(archiveDir, 'references', 'notes.md'), 'utf8'), /Notes/);
    assert.equal(f.store.listArchives('fixture-workflow').length, 1);
    assert.equal(f.store.restore('fixture-workflow'), join(f.skillsRoot, 'fixture-workflow'));
    assert.match(f.store.readSkill('fixture-workflow').body, /fixture workflow/);
    f.store.addPendingProposal({ id: 'prop-test', skills: [] });
    const again = new SkillStore({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot });
    assert.equal(again.pendingProposals().length, 1);
    assert.equal(again.managedSkills().length, 1);
  } finally { f.cleanup(); }
});

test('store rejects paraphrased near-duplicate sections and growth past the section ceiling', () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'fixture-guard', description: 'Guard fixture', body: BODY });
    const ruleBody = [
      '- After the same tool call returns identical output twice, stop retrying and change approach.',
      '- Read only the needed line range before deciding the next command.',
      '- Summarize the result and move on instead of re-issuing the whole call chain again.',
    ].join('\n');
    const first = `## Repeated Call Stop Rule\n\n${ruleBody}\n`;
    f.store.patchSkill({ name: 'fixture-guard', section: first });
    // Paraphrased heading, same body: must be refused before any version is written.
    const versionsBefore = f.store.listVersions('fixture-guard').length;
    assert.throws(
      () => f.store.patchSkill({ name: 'fixture-guard', section: `## Repeated-Call Stop Rule\n\n${ruleBody}\n` }),
      (error) => error.code === 'SECTION_NEAR_DUPLICATE' && error.section === 'Repeated Call Stop Rule',
    );
    assert.equal(f.store.listVersions('fixture-guard').length, versionsBefore, 'refused append writes no version');
    // A different workflow section that happens to share generic trigrams is still accepted.
    const distinct = '## Unrelated setup workflow\n\n1. Create a temporary directory and isolate the test data.\n2. Compare the final state with the recorded expectation.\n3. Confirm the cleanup succeeds.';
    assert.equal(findNearDuplicateSection(readFileSync(f.store.readSkill('fixture-guard').file, 'utf8'), distinct), null);
    f.store.patchSkill({ name: 'fixture-guard', section: distinct });

    // Grow a fresh fixture up to the ceiling; the next distinct append is refused.
    f.store.createSkill({ name: 'fixture-ceiling', description: 'Ceiling fixture', body: BODY });
    const existingSections = f.store.readSkill('fixture-ceiling').body.split('\n').filter((line) => /^##\s+/.test(line)).length;
    for (let i = 0; i < MAX_SKILL_SECTIONS - existingSections; i += 1) {
      // Every section uses its own disjoint character repertoire so the only
      // thing under test here is the section-count ceiling.
      const base = 0x4e00 + i * 17;
      const block = Array.from({ length: 12 }, (_, k) => String.fromCharCode(base + (k % 5))).join('');
      f.store.patchSkill({
        name: 'fixture-ceiling',
        section: `## Culture ${i}\n\n${block}`,
      });
    }
    assert.throws(
      () => f.store.patchSkill({
        name: 'fixture-ceiling',
        section: '## One culture too many\n\nThis section pushes the skill past the configured ceiling of top level sections.',
      }),
      (error) => error.code === 'SKILL_SECTION_LIMIT' && error.sectionCount === MAX_SKILL_SECTIONS + 1,
    );
  } finally { f.cleanup(); }
});

test('state merge never resurrects an archived skill from a stale in-memory active copy', () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'merge-victim', description: 'Merge fixture', body: BODY });
    const staleWriter = new SkillStore({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot });
    assert.equal(staleWriter.state.skills['merge-victim'].state, 'active');
    f.store.archive('merge-victim', 'superseded');
    // The stale instance only appends a signal, then saves its whole state.
    staleWriter.addSignal({ at: 1, agentId: 'a', kind: 'tool-failure', signature: 'x', detail: 'x', count: 1 });
    staleWriter.saveState();
    const fresh = new SkillStore({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot });
    assert.equal(fresh.state.skills['merge-victim'].state, 'archived', 'archived copy wins over stale active record');
    assert.equal(fresh.readSkill('merge-victim'), null);
  } finally { f.cleanup(); }
});

test('curator skips duplicate pruning of a merged source and re-applying is idempotent', async () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'merge-target', description: 'Target fixture', body: BODY });
    f.store.createSkill({ name: 'merge-source', description: 'Source fixture', body: BODY });
    const plan = {
      newUmbrellas: [],
      consolidations: [{ from: 'merge-source', into: 'merge-target', reason: 'overlap', section: '## Merged source checklist\n\n1. Reuse the target workflow steps in order and keep the verification marker.' }],
      prunings: [{ name: 'merge-source', absorbed_into: 'merge-target', reason: 'already merged' }],
    };
    const first = await applyCuratorPlan(f.store, plan, { runtime: { config: {} } });
    assert.deepEqual(first.failures, [], 'no false failure for the duplicate pruning entry');
    assert.deepEqual(first.actions.map((a) => a.op), ['merge']);
    assert.equal(first.skipped.length, 1);
    assert.match(first.skipped[0].reason, /合并归档/);
    assert.equal(f.store.readSkill('merge-source'), null);
    assert.match(readFileSync(f.store.readSkill('merge-target').file, 'utf8'), /## Merged source checklist/);

    const again = await applyCuratorPlan(f.store, plan, { runtime: { config: {} } });
    assert.deepEqual(again.failures, []);
    assert.equal(again.actions.length, 0);
    assert.equal(again.skipped.length >= 1, true, 'retry reports skipped, not failed');
  } finally { f.cleanup(); }
});

test('store does not append a section that already exists verbatim (dedupe repeated section patches)', () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'fixture-dedupe', description: 'Dedupe fixture', body: BODY });
    const section = '## Preflight\n- 校验必填参数与路径存在性。\n- 补丁类调用先读取目标上下文确认唯一匹配。\n';
    const one = f.store.patchSkill({ name: 'fixture-dedupe', section });
    const raw1 = readFileSync(one.path, 'utf8');
    assert.equal(raw1.split('## Preflight').length - 1, 1, 'section present once after first patch');
    // Re-applying the identical section must not create a duplicate block.
    f.store.patchSkill({ name: 'fixture-dedupe', section });
    const raw2 = readFileSync(one.path, 'utf8');
    assert.equal(raw2.split('## Preflight').length - 1, 1, 're-applying identical section must not duplicate it');
    // Compare the body only: the frontmatter updated_at timestamp legitimately
    // changes on the second (no-op) patch even though the body is unchanged.
    const body1 = raw1.split('---').slice(2).join('---');
    const body2 = raw2.split('---').slice(2).join('---');
    assert.equal(body2, body1, 'no-op duplicate patch leaves the body unchanged');
  } finally { f.cleanup(); }
});

test('store refuses mutation of skills it does not own', () => {
  const f = fixture();
  try {
    const dir = join(f.skillsRoot, 'foreign-skill');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: foreign-skill\ndescription: Third-party skill\n---\n# Foreign\n\nOriginal\n');
    const raw = readFileSync(join(dir, 'SKILL.md'), 'utf8');
    assert.throws(() => f.store.patchSkill({ name: 'foreign-skill', section: '## Add' }), /不是本插件受管技能/);
    assert.throws(() => f.store.archive('foreign-skill'), /不是本插件受管技能/);
    assert.throws(() => f.store.rollback('foreign-skill'), /不是本插件受管技能/);
    assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), raw);
    assert.equal(f.store.managedSkills().length, 0);
  } finally { f.cleanup(); }
});

test('proposal validation rejects near-duplicates and unsafe support paths', () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'existing-skill', description: 'A repeatable fixture workflow', body: BODY });
    const bad = validateProposal({ skills: [proposal({ name: 'existing-skill', support_files: [{ path: 'references/../escape.md', content: 'x' }] })] }, f.store, {});
    assert.equal(bad.ok, false);
    const dupe = validateProposal({ skills: [proposal({ name: 'fixture-workflow', description: 'A repeatable fixture workflow' })] }, f.store, {});
    assert.ok(dupe.errors.some((e) => e.includes('高度相似')));
    assert.ok(bad.errors.some((e) => e.includes('support file 路径非法')));
    assert.ok(bad.errors.some((e) => e.includes('技能已存在')));
    assert.equal(validateProposal({}, f.store, {}).ok, true);
    assert.equal(validateProposal({ skills: [] }, f.store, {}).skills.length, 0);
    const patchMissing = validateProposal({ skills: [{ action: 'patch', name: 'missing-skill', section: '## x' }] }, f.store, {});
    assert.equal(patchMissing.ok, false);
    assert.ok(patchMissing.errors.some((e) => e.includes('目标技能不存在')));
    // A non-'patch' action is normalized to create and goes through all create checks.
    const allowed = validateProposal({ skills: [proposal({ name: 'totally-new-skill', description: 'A distinct validation fixture for new skills' })] }, f.store, {});
    assert.equal(allowed.ok, true);
    assert.equal(allowed.skills.length, 1);
  } finally { f.cleanup(); }
});

test('extractJSON accepts fenced or prose-wrapped responses and rejects junk', () => {
  assert.deepEqual(extractJSON('```json\n{"skills":[]}\n```'), { skills: [] });
  assert.deepEqual(extractJSON('Here: {"skills":[{"name":"ok"}]} done'), { skills: [{ name: 'ok' }] });
  assert.equal(extractJSON('not json'), null);
  assert.equal(extractJSON(''), null);
});

test('callModel handles text, error/aborted finish and truncation without throwing', async () => {
  const llm = { stream: async function* (request) { assert.ok(Array.isArray(request.messages[0].content)); yield { type: 'text-delta', text: 'hello' }; yield { type: 'finish', reason: { kind: 'stop' } }; } };
  assert.deepEqual(await callModel(llm, { provider: 'x', model: 'y', prompt: 'p' }), { text: 'hello' });
  assert.equal((await callModel({ stream: async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { message: 'bad key' } } }; } }, { prompt: 'p' })).error, 'model call failed: bad key');
  assert.equal((await callModel({ stream: async function* () { yield { type: 'finish', reason: { kind: 'max-tokens' } }; } }, { prompt: 'p' })).truncated, true);
  assert.match((await callModel({ stream: async function* () { throw new Error('network'); } }, { prompt: 'p' })).error, /model call failed: network/);
});

test('resolveModel keeps an explicit Command Code route and never falls back to another key', async () => {
  const ok = fakeCtx();
  assert.deepEqual(await resolveModel(ok.ctx, { provider: 'commandcode', model: 'fixture/model' }).then((r) => [r.provider, r.model]), ['commandcode', 'fixture/model']);
  const alt = fakeCtx({ models: [{ id: 'first/model', name: 'First' }] });
  assert.equal((await resolveModel(alt.ctx, { provider: 'commandcode', model: 'gone' })).model, 'first/model');
  const none = await resolveModel(ok.ctx, { provider: 'missing', model: 'x' });
  assert.equal(none.llm !== null, true);
  assert.equal(none.provider, null);
  assert.match(none.reason, /未注册/);
  assert.equal((await resolveModel(ok.ctx, {})).provider, 'commandcode');
});

test('manual tools stay dry-run by default even when autoApply is true', async () => {
  const f = fixture();
  try {
    const raw = JSON.stringify({ skills: [proposal({ rationale: 'observed repeatedly' })] });
    const fc = fakeCtx({ stream: [{ type: 'text-delta', text: raw }, { type: 'finish', reason: { kind: 'stop' } }] });
    const config = resolveConfig({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, provider: 'commandcode', model: 'fixture/model', autoEvolve: false, autoApply: true });
    const signals = new SignalCollector({ store: f.store, config });
    const runtime = { ctx: fc.ctx, store: f.store, config, signals, logger: fc.ctx.logger };
    const tools = buildTools(runtime);
    const plan = await expectTool(tools, 'skill_evolve_learn', { digest: 'Run the fixture workflow twice and verify its marker.' });
    assert.match(plan.report, /计划（尚未写盘/);
    assert.equal(f.store.scanSkills().length, 0, 'plan must not write even if autoApply is true');
    const applied = await expectTool(tools, 'skill_evolve_learn', { digest: 'Run the fixture workflow twice and verify its marker.', mode: 'apply' });
    assert.match(applied.report, /已应用/);
    assert.equal(f.store.managedSkills().length, 1);
    const status = await expectTool(tools, 'skill_evolve_status', { detail: 'audit' });
    assert.match(status.report, /自动复盘: 关/);
    assert.match(status.report, /记忆同步: 可用/);
    assert.match(status.report, /skill\.create/);
  } finally { f.cleanup(); }
});

test('learn reads a local source file, and curator plan never mutates', async () => {
  const f = fixture();
  try {
    const fc = fakeCtx({ stream: [{ type: 'text-delta', text: '{"skills":[]}' }, { type: 'finish', reason: { kind: 'stop' } }] });
    const config = resolveConfig({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, provider: 'commandcode', model: 'fixture/model', autoEvolve: false });
    const signals = new SignalCollector({ store: f.store, config });
    const tools = buildTools({ ctx: fc.ctx, store: f.store, config, signals, logger: fc.ctx.logger });
    const source = join(f.root, 'source-notes.md');
    writeFileSync(source, 'A file-backed workflow note for learning.');
    const result = await expectTool(tools, 'skill_evolve_learn', { source });
    assert.match(result.report, /没有需要沉淀的技能/);
    const badSource = await expectTool(tools, 'skill_evolve_learn', {});
    assert.match(badSource.report, /没有可用的对话摘录/);
    const curate = await expectTool(tools, 'skill_evolve_curate', {});
    assert.match(curate.report, /策展计划/);
    assert.match(curate.report, /mode=apply 才会执行/);
    const rollback = await expectTool(tools, 'skill_evolve_rollback', { name: 'missing-skill' });
    assert.match(rollback.report, /没有版本备份/);
  } finally { f.cleanup(); }
});

test('signal collector captures failures and repeats, and waterfall calls next()', async () => {
  const f = fixture();
  try {
    const collector = new SignalCollector({ store: f.store, config: { enabled: true } });
    const exec = { name: 'shell', arguments: { cmd: 'echo hi' }, agent: { id: 'agent-a' } };
    const error = { isError: true, error: { message: 'network timeout 500 at 0x1234abcd' } };
    collector.onToolResult(exec, error);
    assert.equal(f.store.state.signals.length, 0);
    collector.onToolResult(exec, error);
    assert.equal(f.store.state.signals.at(-1).kind, 'tool-failure');
    for (let i = 0; i < 3; i++) collector.onToolResult(exec, { isError: false, content: [] });
    assert.ok(f.store.state.signals.some((s) => s.kind === 'tool-repeat'));
    const fc = fakeCtx();
    const dispose = new SignalCollector({ store: f.store, config: { enabled: true } }).attach(fc.ctx);
    const seen = [];
    for (const handler of fc.listeners.get('agent/request-error') ?? []) {
      await handler({ failure: { message: 'x' }, agent: { id: 'a' } }, async () => { seen.push('next'); return { kind: 'retry' }; });
    }
    assert.deepEqual(seen, ['next']);
    assert.equal(typeof dispose, 'function');
    dispose();
    assert.equal(fc.listeners.get('tools/result').length, 0);
  } finally { f.cleanup(); }
});

test('signal collector skips tool-repeat for read-only/status tools but keeps it for writes', async () => {
  const f = fixture();
  try {
    const collector = new SignalCollector({ store: f.store, config: { enabled: true } });
    // Repeating a read-only tool many times must NOT emit tool-repeat.
    const roExec = { name: 'read', arguments: { file_path: '/x' }, agent: { id: 'agent-a' } };
    for (let i = 0; i < 6; i++) collector.onToolResult(roExec, { isError: false, content: [] });
    assert.equal(f.store.state.signals.some((s) => s.kind === 'tool-repeat'), false,
      'read-only repeats must not become tool-repeat signals');

    // Repeating a write-capable tool still emits tool-repeat.
    const writeExec = { name: 'apply_patch', arguments: { input: 'patch' }, agent: { id: 'agent-a' } };
    for (let i = 0; i < 3; i++) collector.onToolResult(writeExec, { isError: false, content: [] });
    assert.ok(f.store.state.signals.some((s) => s.kind === 'tool-repeat' && s.tool === 'apply_patch'),
      'write-tool repeats must still emit tool-repeat');
  } finally { f.cleanup(); }
});

test('signal collector drops unattributable agents by default and honours signalIgnoreAgents', () => {
  const f = fixture();
  try {
    // Default config: `unknown` agents are unattributable and never recorded.
    const configured = resolveConfig({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot });
    assert.equal(configured.signalIgnoreAgents, '^unknown$');
    const collector = new SignalCollector({ store: f.store, config: configured });
    const unknownExec = { name: 'shell', arguments: { cmd: 'x' }, agent: undefined };
    for (let i = 0; i < 4; i++) collector.onToolResult(unknownExec, { isError: true, error: { message: 'boom' } });
    assert.equal(f.store.state.signals.length, 0, 'unknown agents must not pollute the signal buffer');

    // A real agent still records failures.
    const realExec = { name: 'shell', arguments: { cmd: 'x' }, agent: { id: 'agent-real' } };
    collector.onToolResult(realExec, { isError: false });
    collector.onToolResult(realExec, { isError: false });
    collector.onToolResult(realExec, { isError: false });
    assert.ok(f.store.state.signals.some((s) => s.agentId === 'agent-real' && s.kind === 'tool-repeat'));

    // Explicit exclusion patterns (session- prefix, from a config string).
    const g = fixture();
    try {
      const config = resolveConfig({ skillsRoot: g.skillsRoot, logsRoot: g.logsRoot, signalIgnoreAgents: '^unknown$,^session-' });
      const c2 = new SignalCollector({ store: g.store, config });
      const sessExec = { name: 'shell', arguments: { cmd: 'x' }, agent: { id: 'session-abc' } };
      for (let i = 0; i < 4; i++) c2.onToolResult(sessExec, { isError: false });
      assert.equal(g.store.state.signals.length, 0, 'configured session- exclusion drops review-only sessions');
      assert.equal(c2.push('session-abc', { kind: 'tool-repeat', tool: 'x', signature: 'x', detail: 'x', count: 3 }), null);
      // Unknown regex is refused with a warning, not a crash.
      const bad = new SignalCollector({ store: g.store, config: { enabled: true, signalIgnoreAgents: '[' } });
      assert.equal(bad.agentExclusions.length, 0);
    } finally { g.cleanup(); }
  } finally { f.cleanup(); }
});

test('signal collector needs a full six-call chain of distinct tools before emitting tool-chain', () => {
  const f = fixture();
  try {
    const collector = new SignalCollector({ store: f.store, config: { enabled: true } });
    // pwsh repeated by itself is bookkeeping, not a reusable workflow.
    const pwsh = { name: 'pwsh', arguments: { cmd: 'echo hi' }, agent: { id: 'agent-a' } };
    for (let i = 0; i < 30; i++) collector.onToolResult(pwsh, { isError: false });
    assert.equal(f.store.state.signals.some((s) => s.kind === 'tool-chain'), false,
      'a single repeated shell command must not become a tool-chain signal');
    // A real mixed chain a→b→c→d→e→f repeated three times is still captured.
    const names = ['read', 'grep', 'pwsh', 'write', 'apply_patch', 'git'];
    for (let round = 0; round < 3; round++) {
      for (const name of names) {
        const exec = { name, arguments: { cmd: `round-${round}-${name}` }, agent: { id: 'agent-b' } };
        collector.onToolResult(exec, { isError: false });
      }
    }
    assert.ok(f.store.state.signals.some((s) => s.kind === 'tool-chain' && s.agentId === 'agent-b'),
      'a real six-tool chain repeated three times must be reported');
  } finally { f.cleanup(); }
});

test('signal collector does not emit tool-repeat for plugin bookkeeping tools', async () => {
  const f = fixture();
  try {
    const collector = new SignalCollector({ store: f.store, config: { enabled: true } });
    for (const name of ['plugin_manager', 'memory_update', 'handoff_read']) {
      const exec = { name, arguments: { cmd: 'same' }, agent: { id: 'agent-a' } };
      for (let i = 0; i < 4; i++) collector.onToolResult(exec, { isError: false });
    }
    assert.equal(f.store.state.signals.some((s) => s.kind === 'tool-repeat'), false);
  } finally { f.cleanup(); }
});

test('AutoEvolver ignores below-threshold turns and parks proposals unless autoApply is on', async () => {
  const f = fixture();
  try {
    const raw = JSON.stringify({ skills: [proposal({ rationale: 'same failure twice' })] });
    const fc = fakeCtx({ stream: [{ type: 'text-delta', text: raw }, { type: 'finish', reason: { kind: 'stop' } }] });
    const config = resolveConfig({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, provider: 'commandcode', model: 'fixture/model', autoEvolve: true, autoApply: false, nudgeInterval: 2, minSignals: 1 });
    const signals = new SignalCollector({ store: f.store, config });
    const evolver = new AutoEvolver({ ctx: fc.ctx, store: f.store, config, signals, logger: fc.ctx.logger });
    const agent = { id: 'agent-a', session: { deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Repeat the fixture workflow.' }] }, { role: 'assistant', content: [{ type: 'text', text: 'I verified the workflow marker.' }] }] } };
    evolver.onToolResult({ agent: { id: 'agent-a' } });
    await evolver.onTurnStopping({ agent });
    assert.equal(f.store.pendingProposals().length, 0);
    assert.equal(evolver.iterations.get('agent-a'), 1);
    f.store.addSignal({ at: Date.now(), agentId: 'agent-a', kind: 'tool-failure', detail: 'x', signature: 'x', tool: 'shell', count: 1 });
    await evolver.review(agent, 'agent-a');
    assert.equal(f.store.pendingProposals().length, 1);
    assert.equal(f.store.managedSkills().length, 0, 'autoApply=false must park, not write');
    assert.equal(f.store.state.signals.length, 1);
    const pendingTools = buildTools({ ctx: fc.ctx, store: f.store, config, signals, logger: fc.ctx.logger });
    const listed = await expectTool(pendingTools, 'skill_evolve_apply_pending', {});
    assert.match(listed.report, /fixture-workflow/);
    assert.equal(f.store.managedSkills().length, 0);
  } finally { f.cleanup(); }
});

test('AutoEvolver prompts with the existing inventory so it can park a patch', async () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'existing-skill', description: 'Reusable existing fixture workflow', body: BODY });
    const requests = [];
    const fc = fakeCtx();
    fc.llm.stream = async function* (request) {
      requests.push(request);
      const raw = JSON.stringify({ skills: [{ action: 'patch', name: 'existing-skill', section: '## Verification\n\nCheck the patch marker.', rationale: 'Adds a verified step.' }] });
      yield { type: 'text-delta', text: raw };
      yield { type: 'finish', reason: { kind: 'stop' } };
    };
    const config = resolveConfig({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, provider: 'commandcode', model: 'fixture/model', autoEvolve: true, autoApply: false, minSignals: 1 });
    const evolver = new AutoEvolver({ ctx: fc.ctx, store: f.store, config, signals: new SignalCollector({ store: f.store, config }), logger: fc.ctx.logger });
    f.store.addSignal({ at: Date.now(), agentId: 'agent-a', kind: 'tool-failure', tool: 'shell', signature: 'x', detail: 'x', count: 2 });
    const agent = { id: 'agent-a', session: { deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Recheck the existing fixture workflow.' }] }] } };
    const result = await evolver.review(agent, 'agent-a');
    assert.equal(requests.length, 1);
    const prompt = requests[0].messages[0].content[0].text;
    assert.match(prompt, /当前已有技能（含描述）/);
    assert.match(prompt, /existing-skill：Reusable existing fixture workflow/);
    assert.equal(result.skills[0].action, 'patch');
    assert.equal(f.store.pendingProposals().length, 1);
    assert.equal(f.store.pendingProposals()[0].skills[0].name, 'existing-skill');
  } finally { f.cleanup(); }
});

test('curator protects pinned/cron/protected skills and archives stale owned skills reversibly', async () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'stale-skill', description: 'Old fixture workflow', body: BODY });
    f.store.createSkill({ name: 'pinned-skill', description: 'Pinned fixture skill', body: BODY, extra: { pinned: true } });
    f.store.createSkill({ name: 'cron-skill', description: 'Scheduled fixture skill', body: BODY, extra: { cron: true } });
    f.store.createSkill({ name: 'safe-skill', description: 'Protected fixture skill', body: BODY });
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    for (const skillName of ['stale-skill', 'pinned-skill', 'cron-skill', 'safe-skill'])
      f.store.state.skills[skillName].lastActivityAt = old;
    const config = { staleAfterDays: 14, archiveAfterDays: 30, protectedSkills: 'safe-skill' };
    const plan = planDeterministic(f.store, config);
    assert.deepEqual(plan.archiveCandidates.map((s) => s.name), ['stale-skill']);
    assert.deepEqual(new Set(plan.skipped.map((s) => s.name)), new Set(['pinned-skill', 'cron-skill', 'safe-skill']));
    await applyCuratorPlan(f.store, {
      consolidations: [{ from: 'pinned-skill', into: 'safe-skill', section: '## X' }],
      prunings: [{ name: 'cron-skill', absorbedInto: 'safe-skill', reason: 'bad' }, { name: 'safe-skill', absorbedInto: 'stale-skill', reason: 'bad' }],
      newUmbrellas: [],
    }, { runtime: { config } });
    assert.equal(f.store.managedSkills().length, 4);
    const archived = archiveDeterministic(f.store, plan.archiveCandidates[0], { force: false });
    assert.equal(archived.ok, true);
    assert.equal(f.store.readSkill('stale-skill'), null);
    f.store.restore('stale-skill');
    assert.ok(f.store.readSkill('stale-skill'));
  } finally { f.cleanup(); }
});

test('mount registers tools and subscribers through Cordis context and is reload-safe', async () => {
  const f = fixture();
  try {
    const fc = fakeCtx();
    const config = { skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, provider: 'commandcode', model: 'fixture/model' };
    const mounted = mount(fc.ctx, config);
    assert.equal(mounted, undefined, 'Cordis plugin apply must not return a business object as an effect');
    assert.equal(fc.registered.size, 8);
    for (const t of fc.registered.values()) {
      assert.equal(typeof t.description, 'string');
      assert.equal(typeof t.output.render, 'function');
      assert.equal(t.parameters.type, 'object');
      assert.equal(t.parameters.additionalProperties, false);
      assert.ok(Array.isArray(t.parameters.required));
    }
    assert.ok(fc.listeners.get('tools/result').length >= 1);
    assert.ok(fc.listeners.get('agent/turn-stopping').length >= 1);
    const resolved = resolveConfig(config);
    assert.equal(resolved.provider, 'commandcode');
    assert.equal(resolved.model, 'fixture/model');
    assert.equal(resolved.autoApply, false);
    assert.equal(resolved.autoEvolve, true);
    const output = await fc.registered.get('skill_evolve_status').execute({}, {});
    assert.equal(typeof output.report, 'string');
    assert.match(output.report, /技能自进化/);
    const rendered = fc.registered.get('skill_evolve_status').output.render({}, output);
    assert.deepEqual(rendered[0].type, 'text');
    mount(fakeCtx().ctx, config);
    assert.ok(f.store.recentAudit(10).filter((e) => e.op === 'plugin.mount').length >= 2);
  } finally { f.cleanup(); }
});

test('session digest reads derived messages and falls back to snapshot events', () => {
  const agent = {
    session: { deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: 'Please analyze the fixture' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Starting the run' }, { type: 'tool-call', name: 'shell', arguments: '{"cmd":"run"}' }] },
      { role: 'tool', content: [{ type: 'text', text: 'all green' }] },
    ] },
  };
  const digest = buildSessionDigest(agent);
  assert.match(digest, /\[用户\] Please analyze the fixture/);
  assert.match(digest, /\[调用 shell/);
  assert.match(digest, /\[工具结果\] all green/);
  const fallback = buildSessionDigest({ session: { snapshotEvents: () => [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hi' }] } } },
  ] } });
  assert.match(fallback, /\[用户\] hello/);
  assert.match(fallback, /\[助手\] hi/);
});

test('real skill loads bump useCount and veto archiving of an otherwise old skill', () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'used-skill', description: 'A skill that is actually loaded', body: BODY });
    const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    f.store.state.skills['used-skill'].lastActivityAt = old;
    f.store.state.skills['used-skill'].createdAt = old;
    const config = { staleAfterDays: 14, archiveAfterDays: 30 };
    assert.deepEqual(planDeterministic(f.store, config).archiveCandidates.map((s) => s.name), ['used-skill']);
    assert.equal(f.store.recordUse('used-skill', { source: 'load', agentId: 'agent-a' }), true);
    const rec = f.store.state.skills['used-skill'];
    assert.equal(rec.useCount, 1);
    assert.equal(rec.lastUseSource, 'load');
    assert.ok(Date.parse(rec.lastUsedAt) > Date.now() - 5000);
    assert.deepEqual(planDeterministic(f.store, config).archiveCandidates, []);
    assert.equal(f.store.recordUse('missing-skill'), false);
  } finally { f.cleanup(); }
});

test('the signal collector records a skill load as real usage', () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'loaded-skill', description: 'Skill loaded through the skill tool', body: BODY });
    const collector = new SignalCollector({ store: f.store, config: { enabled: true } });
    const exec = { name: 'skill', arguments: { name: 'loaded-skill' }, agent: { id: 'agent-a' } };
    collector.onToolResult(exec, { isError: false, content: [] });
    collector.onToolResult(exec, { isError: false, content: [] });
    assert.equal(f.store.state.skills['loaded-skill'].useCount, 2);
    collector.onToolResult({ name: 'shell', arguments: {}, agent: { id: 'agent-a' } }, { isError: false, content: [] });
    assert.equal(f.store.state.skills['loaded-skill'].useCount, 2, 'unrelated tools never count as use');
  } finally { f.cleanup(); }
});

test('createSkill stages support files and patchSkill rolls back a failed support write', () => {
  const f = fixture();
  try {
    f.store.createSkill({
      name: 'pkg-skill',
      description: 'A packaged fixture skill',
      body: BODY,
      supportFiles: [{ path: 'references/a.md', content: 'A' }],
    });
    const skill = f.store.readSkill('pkg-skill');
    assert.equal(readFileSync(join(skill.dir, 'references', 'a.md'), 'utf8'), 'A');
    assert.equal(readdirSync(f.skillsRoot).filter((name) => name.startsWith('.staging')).length, 0);
    const before = readFileSync(skill.file, 'utf8');
    assert.throws(() => f.store.patchSkill({
      name: 'pkg-skill',
      section: '## Added',
      supportFiles: [{ path: 'references/b.md', content: 'B' }, { path: '../escape.md', content: 'x' }],
    }), /support file 路径非法/);
    assert.equal(readFileSync(skill.file, 'utf8'), before, 'failed patch must restore SKILL.md');
    assert.equal(existsSync(join(skill.dir, 'references', 'b.md')), false, 'staged support file must not land');
    const patched = f.store.patchSkill({
      name: 'pkg-skill',
      section: '## Added',
      supportFiles: [{ path: 'references/b.md', content: 'B' }],
    });
    assert.match(readFileSync(patched.path, 'utf8'), /## Added/);
    assert.equal(readFileSync(join(skill.dir, 'references', 'b.md'), 'utf8'), 'B');
    assert.ok(f.store.listVersions('pkg-skill').length >= 1);
  } finally { f.cleanup(); }
});

test('state saves merge signals from two live store instances instead of clobbering', () => {
  const f = fixture();
  try {
    const a = new SkillStore({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot });
    const b = new SkillStore({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot });
    a.addSignal({ at: 1, agentId: 'a', kind: 'tool-failure', signature: 'one', detail: 'one', count: 1 });
    b.addSignal({ at: 2, agentId: 'b', kind: 'tool-failure', signature: 'two', detail: 'two', count: 1 });
    a.saveState();
    const again = new SkillStore({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot });
    assert.deepEqual(again.state.signals.map((s) => s.signature).sort(), ['one', 'two']);
  } finally { f.cleanup(); }
});

test('AutoEvolver scopes signals to its agent, keeps the counter while busy, and applies a cooldown', async () => {
  const f = fixture();
  try {
    let requests = 0;
    const fc = fakeCtx();
    fc.llm.stream = async function* () {
      requests += 1;
      yield { type: 'text-delta', text: '{"skills":[]}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    };
    const config = resolveConfig({
      skillsRoot: f.skillsRoot,
      logsRoot: f.logsRoot,
      provider: 'commandcode',
      model: 'fixture/model',
      autoEvolve: true,
      minSignals: 1,
      nudgeInterval: 1,
      minReviewGapMinutes: 1,
    });
    const evolver = new AutoEvolver({
      ctx: fc.ctx,
      store: f.store,
      config,
      signals: new SignalCollector({ store: f.store, config }),
      logger: fc.ctx.logger,
    });
    const agent = { id: 'agent-a', session: { deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'do work' }] }] } };
    f.store.addSignal({ at: Date.now(), agentId: 'agent-b', kind: 'tool-failure', tool: 'shell', signature: 'x', detail: 'x', count: 1 });
    assert.equal(await evolver.review(agent, 'agent-a'), null);
    assert.equal(requests, 0, 'another agent\'s signal must not start a review');
    f.store.addSignal({ at: Date.now(), agentId: 'agent-a', kind: 'tool-failure', tool: 'shell', signature: 'y', detail: 'y', count: 1 });
    assert.equal(await evolver.review(agent, 'agent-a'), null);
    assert.equal(requests, 1);
    // A running review must keep the accumulated iterations for the next boundary.
    evolver.iterations.set('agent-a', 1);
    evolver.busy.add('agent-a');
    await evolver.onTurnStopping({ agent });
    assert.equal(evolver.iterations.get('agent-a'), 1);
    evolver.busy.delete('agent-a');
    // Cooldown: a review started just now must hold the next boundary.
    const before = evolver.reviewsToday;
    evolver.lastReviewAt.set('agent-a', Date.now());
    await evolver.onTurnStopping({ agent });
    assert.equal(evolver.iterations.get('agent-a'), 1, 'counter stays while cooling down');
    assert.equal(evolver.reviewsToday, before);
  } finally { f.cleanup(); }
});

test('callModelResilient retries transport errors, doubles truncation budget and times out', async () => {
  let calls = 0;
  const flaky = {
    stream: async function* () {
      calls += 1;
      if (calls === 1) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'network blip' } } };
        return;
      }
      yield { type: 'text-delta', text: '{"skills":[]}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const retried = await callModelResilient(flaky, { prompt: 'p', maxTokens: 100 }, { timeoutMs: 1000, retries: 1 });
  assert.equal(retried.attempts, 2);
  assert.equal(retried.error, undefined);
  assert.match(retried.text, /skills/);

  const budgets = [];
  let n = 0;
  const cutting = {
    stream: async function* (request) {
      budgets.push(request.maxTokens);
      n += 1;
      if (n === 1) {
        yield { type: 'finish', reason: { kind: 'max-tokens' } };
        return;
      }
      yield { type: 'text-delta', text: '{"skills":[]}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const cut = await callModelResilient(cutting, { prompt: 'p', maxTokens: 100 }, { timeoutMs: 1000, retries: 1 });
  assert.equal(cut.attempts, 2);
  assert.deepEqual(budgets, [100, 200]);
  assert.equal(cut.error, undefined);

  const slow = {
    stream: async function* (request) {
      await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
      throw new Error('aborted by test');
    },
  };
  const timedOut = await callModelResilient(slow, { prompt: 'p' }, { timeoutMs: 30, retries: 0 });
  assert.equal(timedOut.attempts, 1);
  assert.match(timedOut.error, /model call failed/);
});

test('curator merge patches the umbrella with a base hash and restores it when archiving the source fails', async () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'umbrella-skill', description: 'Umbrella fixture workflow', body: BODY });
    f.store.createSkill({ name: 'narrow-skill', description: 'Narrow fixture workflow', body: BODY });
    const ok = await applyCuratorPlan(f.store, {
      newUmbrellas: [],
      consolidations: [{ from: 'narrow-skill', into: 'umbrella-skill', reason: 'duplicate procedure', section: '## Merged narrow procedure\n\n1. Reuse the umbrella steps.' }],
      prunings: [],
    }, { runtime: { config: {} } });
    assert.deepEqual(ok.failures, []);
    assert.equal(ok.actions.length, 1);
    assert.match(readFileSync(f.store.readSkill('umbrella-skill').file, 'utf8'), /## Merged narrow procedure/);
    assert.equal(f.store.readSkill('narrow-skill'), null, 'merged source must be archived, not deleted');

    f.store.createSkill({ name: 'second-narrow-skill', description: 'Second narrow workflow', body: BODY });
    const before = readFileSync(f.store.readSkill('umbrella-skill').file, 'utf8');
    const realArchive = f.store.archive.bind(f.store);
    f.store.archive = () => { throw new Error('disk full'); };
    const failed = await applyCuratorPlan(f.store, {
      newUmbrellas: [],
      consolidations: [{ from: 'second-narrow-skill', into: 'umbrella-skill', reason: 'duplicate procedure', section: '## Should be rolled back\n\n1. Never appear twice.' }],
      prunings: [],
    }, { runtime: { config: {} } });
    f.store.archive = realArchive;
    assert.equal(failed.failures.length, 1);
    assert.match(failed.failures[0].error, /disk full/);
    assert.equal(readFileSync(f.store.readSkill('umbrella-skill').file, 'utf8'), before, 'a failed merge must not leave the section half-applied');
    assert.ok(f.store.readSkill('second-narrow-skill'));
  } finally { f.cleanup(); }
});

test('curator merge refuses to append to an umbrella that changed after planning', async () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'umbrella-two', description: 'Umbrella fixture workflow', body: BODY });
    f.store.createSkill({ name: 'narrow-two', description: 'Narrow fixture workflow', body: BODY });
    const read = f.store.readSkill.bind(f.store);
    let reads = 0;
    f.store.readSkill = (name) => {
      const skill = read(name);
      if (name === 'umbrella-two' && skill !== null) {
        reads += 1;
        // First read is the existence check; the edit lands between planning
        // and the hash check.
        if (reads === 2)
          writeFileSync(skill.file, readFileSync(skill.file, 'utf8') + '\n## Concurrent edit\n\nchanged by someone else\n', 'utf8');
      }
      return skill;
    };
    const result = await applyCuratorPlan(f.store, {
      newUmbrellas: [],
      consolidations: [{ from: 'narrow-two', into: 'umbrella-two', reason: 'duplicate', section: '## Stale section\n\n1. Must not be appended.' }],
      prunings: [],
    }, { runtime: { config: {} } });
    f.store.readSkill = read;
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0].error, /base_hash/);
    assert.ok(f.store.readSkill('narrow-two'), 'a refused merge must not archive its source');
    const after = readFileSync(read('umbrella-two').file, 'utf8');
    assert.doesNotMatch(after, /Stale section/);
  } finally { f.cleanup(); }
});

test('AutoCurator is plan-only by default, writes a report and telemetry, and respects idle/busy gates', async () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'old-managed-skill', description: 'A managed skill that went stale', body: BODY });
    const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    Object.assign(f.store.state.skills['old-managed-skill'], { createdAt: old, lastActivityAt: old });
    const config = resolveConfig({
      skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, autoCurate: true, autoCurateApply: false,
      curatorTickMinutes: 15, curatorIdleMinutes: 10, curatorIntervalMinutes: 1440,
    });
    let busy = false;
    let clock = Date.parse('2026-12-17T12:00:00.000Z');
    const curator = new AutoCurator({ ctx: { on: () => () => {} }, store: f.store, config, logger: { info() {}, warn() {} }, isBusy: () => busy, now: () => clock });
    // Active host: a tick right after activity must not run.
    let res = await curator.maybeRun();
    assert.equal(res.ran, false);
    assert.equal(res.reason, 'active');
    clock += 11 * 60 * 1000;
    busy = true;
    res = await curator.maybeRun();
    assert.equal(res.ran, false);
    assert.equal(res.reason, 'review-busy');
    busy = false;
    res = await curator.maybeRun();
    assert.equal(res.ran, true);
    assert.equal(res.mode, 'plan');
    assert.equal(res.plan.archiveCandidates.length, 1);
    assert.equal(res.actions.length, 0);
    assert.ok(f.store.readSkill('old-managed-skill'), 'plan mode must not archive');
    assert.ok(existsSync(res.reportFile));
    assert.match(readFileSync(res.reportFile, 'utf8'), /仅计划/);
    assert.equal(f.store.state.curator.auto.runs, 1);
    assert.equal(f.store.state.curator.auto.lastMode, 'plan');
    // Interval gate: the next tick inside the 24h window skips.
    clock += 5 * 60 * 1000;
    res = await curator.maybeRun();
    assert.equal(res.ran, false);
    assert.equal(res.reason, 'cooldown');
    assert.equal(f.store.state.curator.auto.runs, 1, 'skipped ticks do not churn state');
  } finally { f.cleanup(); }
});

test('AutoCurator apply mode archives stale managed skills reversibly and refuses packages without force', async () => {
  const f = fixture();
  try {
    f.store.createSkill({ name: 'stale-plain-skill', description: 'Plain stale managed skill', body: BODY });
    f.store.createSkill({ name: 'stale-packaged-skill', description: 'Packaged stale managed skill', body: BODY, supportFiles: [{ path: 'references/a.md', content: 'A' }] });
    const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    for (const name of ['stale-plain-skill', 'stale-packaged-skill'])
      Object.assign(f.store.state.skills[name], { createdAt: old, lastActivityAt: old });
    const config = resolveConfig({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, autoCurateApply: true, autoCurateForce: false });
    const curator = new AutoCurator({ ctx: { on: () => () => {} }, store: f.store, config, logger: { info() {}, warn() {} } });
    const res = await curator.maybeRun({ force: true });
    assert.equal(res.ran, true);
    assert.equal(res.mode, 'apply');
    assert.deepEqual(res.actions.map((a) => a.skill), ['stale-plain-skill']);
    assert.equal(res.failures.length, 1);
    assert.match(res.failures[0].error, /支持文件/);
    assert.equal(f.store.readSkill('stale-plain-skill'), null);
    assert.ok(f.store.listArchives('stale-plain-skill').length >= 1, 'archived copy must be restorable');
    assert.ok(f.store.readSkill('stale-packaged-skill'), 'packaged skill must survive without force');
    assert.ok(f.store.restore('stale-plain-skill'), 'archive is reversible');
  } finally { f.cleanup(); }
});

test('mount wires AutoCurator through the Cordis timer service and status exposes telemetry', async () => {
  const f = fixture();
  try {
    const fc = fakeCtx();
    let ticks = 0;
    let intervalMs = 0;
    let intervalDisposer;
    fc.ctx.interval = (fn, ms) => { ticks += 1; intervalMs = ms; fc.ctx.tickFn = fn; intervalDisposer = () => {}; return intervalDisposer; };
    const mounted = mount(fc.ctx, { skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, provider: 'commandcode', model: 'fixture/model', autoCurate: true });
    assert.equal(mounted, undefined, 'Cordis plugin apply must not return a business object as an effect');
    assert.equal(ticks, 1);
    assert.equal(intervalMs, 15 * 60 * 1000);
    assert.equal(typeof intervalDisposer, 'function');
    assert.equal(typeof fc.ctx.tickFn, 'function');
    // The scheduled tick runs the idle gate (host is active) without throwing.
    fc.ctx.tickFn();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fc.listeners.get('tools/result').length >= 1, true);
    const out = await fc.registered.get('skill_evolve_status').execute({ detail: 'telemetry' }, {});
    assert.match(out.report, /自动遥测/);
    assert.match(out.report, /后台策展运行次数/);
  } finally { f.cleanup(); }
});
