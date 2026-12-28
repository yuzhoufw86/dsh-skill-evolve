import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SkillStore, skillHash } from '../store.js';
import { resolveConfig } from '../index.js';
import { AutoCurator } from '../autoCurator.js';
import { buildTools } from '../tools.js';
import { SignalCollector } from '../signals.js';
import { recordModelCall } from '../telemetry.js';

const BODY = [
  '# Fixture workflow',
  '',
  '## When to Use',
  '',
  'Use this fixture when verifying autonomous umbrella consolidation under controlled conditions.',
  '',
  '## Procedure',
  '',
  '1. Create a temporary directory.',
  '2. Run the fixture workflow and record the result.',
  '',
  '## Verification',
  '',
  'Confirm the expected marker exists and cleanup succeeds.',
  '',
].join('\n');

const UMBRELLA_BODY = [
  '# Fixture umbrella',
  '',
  '## When to Use',
  '',
  'Use this umbrella when selecting among fixture workflows for consolidation testing.',
  '',
  '## Procedure',
  '',
  '1. Pick the matching fixture workflow.',
  '2. Follow its steps and verify the marker.',
  '',
  '## Verification',
  '',
  'Confirm each merged fixture section keeps its verification step.',
  '',
].join('\n');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'skill-evolve-p3-'));
  const skillsRoot = join(root, 'skills');
  const logsRoot = join(root, 'logs');
  const store = new SkillStore({ skillsRoot, logsRoot });
  return { root, skillsRoot, logsRoot, store, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function fakeCtx({ stream = [], streams = null, onStream = null } = {}) {
  let streamIndex = 0;
  const llm = {
    listProviders: () => [{ id: 'commandcode' }],
    listModels: async () => [{ id: 'fixture/model', name: 'Fixture' }],
    stream: async function* (request) {
      onStream?.(request);
      const chunksToYield = streams ? streams[streamIndex++] ?? [] : stream;
      for (const chunk of chunksToYield) yield chunk;
    },
  };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register() { return () => {}; }, execute: async () => ({ results: [] }) },
    get(service) { return service === 'llm' ? llm : undefined; },
    on() { return () => {}; },
    effect(fn) { const cleanup = fn(); return cleanup; },
  };
  return { ctx, llm };
}

function chunks(payload, usage = { inputTokens: 100, outputTokens: 50, totalTokens: 150 }) {
  return [
    { type: 'text-delta', text: JSON.stringify(payload) },
    { type: 'usage', usage },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
}

function truncatedChunks(text = '{"new_umbrellas":[{"name":"cut') {
  return [
    { type: 'text-delta', text },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ];
}

function seedSkills(store) {
  for (const name of ['alpha-workflow', 'beta-workflow', 'packaged-workflow', 'prune-workflow']) {
    store.createSkill({
      name,
      description: `Managed ${name} for consolidation fixtures`,
      body: BODY,
      ...(name === 'packaged-workflow' ? { supportFiles: [{ path: 'references/a.md', content: 'packaged reference' }] } : {}),
    });
  }
}

function seedUserSkill(skillsRoot, name = 'user-authored') {
  const dir = join(skillsRoot, name);
  mkdirSync(dir, { recursive: true });
  const raw = [
    '---',
    `name: ${name}`,
    'description: A user-authored skill the plugin must never modify',
    'version: 1.0.0',
    '---',
    '',
    '# User skill',
    '',
    '## Procedure',
    '',
    '1. Keep this body unchanged.',
    '',
  ].join('\n');
  writeFileSync(join(dir, 'SKILL.md'), raw, 'utf8');
  return raw;
}

function baseConfig(f, overrides = {}) {
  return resolveConfig({
    skillsRoot: f.skillsRoot,
    logsRoot: f.logsRoot,
    provider: 'commandcode',
    model: 'fixture/model',
    autoEvolve: false,
    autoCurate: true,
    ...overrides,
  });
}

function manySectionBody(title, count) {
  const sections = [];
  for (let i = 0; i < count; i++) {
    const tag = `${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`;
    sections.push(`## Fixture topic ${tag}\n\nKeep workflow step ${i * 37 + 11} dated, tagged and traceable in the audit log for marker ${tag}.`);
  }
  return `# ${title}\n\n${sections.join('\n\n')}\n`;
}

test('staged umbrella with an over-long description is rejected early and its dependants are skipped', async () => {
  const f = fixture();
  try {
    seedSkills(f.store);
    const longDesc = 'Umbrella for fixture workflows whose description is deliberately far too long to pass validation';
    assert.ok(longDesc.length > 60, 'fixture description must exceed the 60-char ceiling');
    const outline = {
      new_umbrellas: [{ name: 'bad-umbrella', description: longDesc, reason: 'group fixtures' }],
      consolidations: [{ from: 'alpha-workflow', into: 'bad-umbrella', reason: 'same domain' }],
      prunings: [{ name: 'prune-workflow', absorbed_into: 'bad-umbrella', reason: 'absorbed by umbrella' }],
    };
    const requests = [];
    const fc = fakeCtx({
      streams: [
        truncatedChunks(), truncatedChunks(), chunks(outline),
        chunks({ body: UMBRELLA_BODY }), // must never be requested for a rejected umbrella
        chunks({ section: '## Alpha workflow\n\n1. Run the alpha fixture.' }),
      ],
      onStream: (request) => { requests.push(request.prompt); },
    });
    const config = baseConfig(f, { autoCurateApply: true, consolidate: true });
    const curator = new AutoCurator({ ctx: fc.ctx, store: f.store, config, logger: fc.ctx.logger });
    const result = await curator.maybeRun({ force: true });

    assert.equal(result.consolidation.status, 'applied');
    assert.deepEqual(result.consolidation.planned, { newUmbrellas: 0, consolidations: 0, prunings: 0 });
    assert.equal(result.consolidation.appliedActions.length, 0);
    assert.equal(result.consolidation.appliedFailures.length, 0, 'no cascade "目标技能不存在" failures');
    const lines = result.consolidation.lines.join('\n');
    assert.match(lines, /new_umbrellas\.bad-umbrella：description \d+ 字符，超过上限 60/);
    assert.match(lines, /合并 alpha-workflow → bad-umbrella 已跳过：新伞 bad-umbrella 未通过校验/);
    assert.match(lines, /prunings\.prune-workflow 已跳过：吸收目标 .*bad-umbrella/);
    assert.equal(f.store.readSkill('bad-umbrella'), null);
    assert.ok(f.store.readSkill('alpha-workflow'), 'source must remain untouched');
    assert.ok(f.store.readSkill('prune-workflow'), 'source must remain untouched');
    assert.equal(requests.length, 3, 'no body/section authored for a rejected umbrella');
  } finally { f.cleanup(); }
});

test('non-staged planner pre-validates umbrella descriptions so dependants never reach apply', async () => {
  const f = fixture();
  try {
    seedSkills(f.store);
    const longDesc = 'Umbrella for fixture workflows whose description is deliberately far too long to pass validation';
    const payload = {
      new_umbrellas: [{ name: 'bad-umbrella', description: longDesc, body: UMBRELLA_BODY, reason: 'group fixtures' }],
      consolidations: [{ from: 'alpha-workflow', into: 'bad-umbrella', section: '## Alpha workflow\n\n1. Run the alpha fixture.' }],
      prunings: [{ name: 'prune-workflow', absorbed_into: 'bad-umbrella', reason: 'absorbed by umbrella' }],
    };
    const calls = [];
    const fc = fakeCtx({ stream: chunks(payload), onStream: (r) => calls.push(r.prompt) });
    const config = baseConfig(f, { autoCurateApply: true, consolidate: true });
    const curator = new AutoCurator({ ctx: fc.ctx, store: f.store, config, logger: fc.ctx.logger });
    const result = await curator.maybeRun({ force: true });

    assert.equal(calls.length, 1, 'a valid all-in-one plan must not fall back to staged calls');
    assert.equal(result.consolidation.status, 'applied');
    assert.deepEqual(result.consolidation.planned, { newUmbrellas: 0, consolidations: 0, prunings: 0 });
    assert.equal(result.consolidation.appliedActions.length, 0);
    assert.equal(result.consolidation.appliedFailures.length, 0);
    const lines = result.consolidation.lines.join('\n');
    assert.match(lines, /new_umbrellas\.bad-umbrella：description \d+ 字符，超过上限 60/);
    assert.match(lines, /合并 alpha-workflow → bad-umbrella 已跳过：新伞 bad-umbrella 未通过校验/);
    assert.equal(f.store.readSkill('bad-umbrella'), null);
    assert.ok(f.store.readSkill('alpha-workflow'));
  } finally { f.cleanup(); }
});

test('auto consolidation retries after a short delay when the provider is not yet registered', async () => {
  const f = fixture();
  try {
    seedSkills(f.store);
    const payload = {
      new_umbrellas: [],
      consolidations: [{ from: 'alpha-workflow', into: 'beta-workflow', section: '## Alpha workflow\n\n1. Run the alpha fixture.' }],
      prunings: [],
    };
    let clock = Date.parse('2026-12-24T00:00:00.000Z');
    let providersReady = false;
    const fc = fakeCtx({ stream: chunks(payload) });
    fc.llm.listProviders = () => (providersReady ? [{ id: 'commandcode' }] : []);
    const config = baseConfig(f, { autoCurateApply: false, consolidate: true });
    const curator = new AutoCurator({ ctx: fc.ctx, store: f.store, config, logger: fc.ctx.logger, now: () => clock });
    const first = await curator.maybeRun({ force: true });
    assert.equal(first.consolidation.status, 'no-model');
    assert.match(first.consolidation.summary, /commandcode 未注册/);
    assert.equal(f.store.state.curator.auto.runs, 1);

    // One tick (15 min) later the provider is up: the no-model pass must not
    // hold the next attempt until the 24h interval elapses.
    clock += 15 * 60 * 1000;
    providersReady = true;
    curator.lastActivityAt = clock - 60 * 60 * 1000;
    const second = await curator.maybeRun();
    assert.equal(second.ran, true, 'no-model must be retried after the tick delay, not after 24h');
    assert.equal(second.consolidation.status, 'planned');
    assert.equal(f.store.state.curator.auto.runs, 2);
    assert.equal(f.store.state.curator.auto.lastConsolidate.status, 'planned');

    // A real planned pass keeps the normal 24h cooldown.
    clock += 15 * 60 * 1000;
    const third = await curator.maybeRun();
    assert.equal(third.ran, false);
    assert.equal(third.reason, 'cooldown');
  } finally { f.cleanup(); }
});

test('proposal validation rejects a section append that would pass the 24-section ceiling', async () => {
  const f = fixture();
  try {
    // Build a skill already at the ceiling through the store (fixture-ceiling style).
    const blocks = [];
    const sections = ['## When to Use', '## Procedure', '## Verification'];
    // Fill to 24 named sections with distinct, non-similar bodies.
    let seed = '';
    for (let i = 0; i < 24; i++) {
      const tag = `zone-${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`;
      seed += `\n## Section ${tag}\n\nDetail one for ${tag}: keep every workflow step dated, tagged and traceable in the audit log with a unique ${tag} marker ${i * 37 + 11}.\n`;
      if (i === 2)
        seed = seed.replace('Detail one for', 'Detail one for');
    }
    const body = `# Ceiling fixture\n${seed}`;
    f.store.createSkill({ name: 'full-skill', description: 'A skill already holding the maximum named sections', body });
    const raw = f.store.readSkill('full-skill').raw;
    const hash = skillHash(raw);
    const { validateProposal } = await import('../propose.js');
    const validation = validateProposal({
      skills: [{ action: 'patch', name: 'full-skill', base_hash: hash, section: '## One more\n\nFresh unique text about zebra telemetry and quasar deployment verification without repeating prior words.' }],
    }, f.store, resolveConfig({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, maxDescriptionChars: 60 }));
    assert.equal(validation.ok, false);
    assert.ok(validation.errors.some((e) => /超过上限 24/.test(e) && /edits/.test(e)), validation.errors.join('\n'));
    // Editing an existing section still validates.
    const editOk = validateProposal({
      skills: [{ action: 'patch', name: 'full-skill', base_hash: hash, edits: [{ old_text: 'Detail one for zone-aa', new_text: 'Revised one for zone-aa' }] }],
    }, f.store, resolveConfig({ skillsRoot: f.skillsRoot, logsRoot: f.logsRoot, maxDescriptionChars: 60 }));
    assert.equal(editOk.ok, true, editOk.errors.join('\n'));
  } finally { f.cleanup(); }
});

test('auto consolidation is opt-in, plan-only by default, and records a budgeted model call', async () => {
  const f = fixture();
  try {
    seedSkills(f.store);
    const payload = {
      new_umbrellas: [{ name: 'fixture-umbrella', description: 'Umbrella for fixture workflows', body: UMBRELLA_BODY, reason: 'group fixtures' }],
      consolidations: [{ from: 'alpha-workflow', into: 'fixture-umbrella', section: '## Alpha workflow', reason: 'same domain' }],
      prunings: [{ name: 'prune-workflow', absorbed_into: 'fixture-umbrella', reason: 'absorbed by umbrella' }],
    };
    let calls = 0;
    const fc = fakeCtx({ stream: chunks(payload), onStream: () => { calls += 1; } });
    const offConfig = baseConfig(f, { autoCurateApply: false, consolidate: false });
    const off = new AutoCurator({ ctx: fc.ctx, store: f.store, config: offConfig, logger: fc.ctx.logger });
    const skipped = await off.maybeRun({ force: true });
    assert.equal(skipped.ran, true);
    assert.equal(calls, 0, 'consolidation must stay off unless consolidate=true');
    assert.equal(skipped.consolidation, null);

    const config = baseConfig(f, { autoCurateApply: false, consolidate: true });
    const curator = new AutoCurator({ ctx: fc.ctx, store: f.store, config, logger: fc.ctx.logger });
    const result = await curator.maybeRun({ force: true });
    assert.equal(result.ran, true);
    assert.equal(calls, 1);
    assert.equal(result.consolidation.status, 'planned');
    assert.deepEqual(result.consolidation.planned, { newUmbrellas: 1, consolidations: 1, prunings: 1 });
    assert.equal(result.actions.length, 0);
    assert.equal(f.store.readSkill('alpha-workflow') !== null, true, 'plan-only must not archive');
    assert.equal(f.store.readSkill('fixture-umbrella'), null, 'plan-only must not create the umbrella');
    assert.ok(result.reportFile && existsSync(result.reportFile));
    const report = readFileSync(result.reportFile, 'utf8');
    assert.match(report, /## 合并策展/);
    assert.match(report, /新建伞 fixture-umbrella/);
    assert.match(report, /合并 alpha-workflow → fixture-umbrella/);
    assert.match(report, /归档 prune-workflow → 并入 fixture-umbrella/);

    const t = f.store.state.telemetry;
    assert.equal(t.calls, 1);
    assert.equal(t.tokens.total, 150);
    assert.equal(t.byTrigger['auto-curate:consolidate'].calls, 1);
    const auto = f.store.state.curator.auto;
    assert.equal(auto.lastConsolidate.status, 'planned');
    assert.equal(auto.consolidateEnabled, true);
    assert.match(auto.lastSummary, /合并策展：planned/);
    assert.ok(f.store.recentAudit(10).some((a) => a.op === 'curator.auto-run' && a.consolidate === 'planned'));
  } finally { f.cleanup(); }
});

test('auto consolidation apply writes managed umbrellas and guards user skills, packages and telemetry', async () => {
  const f = fixture();
  try {
    seedSkills(f.store);
    const userRaw = seedUserSkill(f.skillsRoot);
    const payload = {
      new_umbrellas: [{ name: 'fixture-umbrella', description: 'Umbrella for fixture workflows', body: UMBRELLA_BODY, reason: 'group fixtures' }],
      consolidations: [
        { from: 'alpha-workflow', into: 'fixture-umbrella', section: '## Alpha workflow\n\n1. Run the alpha fixture.', reason: 'same domain' },
        { from: 'beta-workflow', into: 'user-authored', section: '## Beta workflow\n\n1. Run the beta fixture.', reason: 'must be refused' },
        { from: 'packaged-workflow', into: 'fixture-umbrella', section: '## Packaged workflow\n\n1. Run the packaged fixture.', reason: 'must be refused without force' },
      ],
      prunings: [{ name: 'prune-workflow', absorbed_into: 'fixture-umbrella', reason: 'absorbed by umbrella' }],
    };
    let calls = 0;
    const fc = fakeCtx({ stream: chunks(payload), onStream: () => { calls += 1; } });
    const config = baseConfig(f, { autoCurateApply: true, consolidate: true });
    const curator = new AutoCurator({ ctx: fc.ctx, store: f.store, config, logger: fc.ctx.logger });
    const result = await curator.maybeRun({ force: true });
    assert.equal(calls, 1);
    assert.equal(result.consolidation.status, 'applied');
    assert.deepEqual(result.consolidation.planned, { newUmbrellas: 1, consolidations: 3, prunings: 1 });

    const names = f.store.managedSkills().map((s) => s.name).sort();
    assert.deepEqual(names, ['beta-workflow', 'fixture-umbrella', 'packaged-workflow']);
    assert.equal(f.store.readSkill('alpha-workflow'), null);
    assert.equal(f.store.readSkill('prune-workflow'), null);
    const umbrella = f.store.readSkill('fixture-umbrella');
    assert.ok(umbrella);
    assert.match(umbrella.raw, /## Alpha workflow/);
    assert.equal(readFileSync(join(f.skillsRoot, 'user-authored', 'SKILL.md'), 'utf8'), userRaw, 'user skill body must stay byte-identical');
    assert.ok(f.store.readSkill('beta-workflow'));
    assert.ok(existsSync(join(f.skillsRoot, 'packaged-workflow', 'references', 'a.md')), 'packaged skill stays intact');

    const actions = result.actions.map((a) => a.op).sort();
    assert.deepEqual(actions, ['archive', 'create-umbrella', 'merge']);
    assert.equal(result.failures.length, 2, 'user-owned target and packaged source are both refused');
    assert.ok(result.failures.some((x) => x.op === 'merge' && /不是本插件管理的技能/.test(x.error)));
    assert.ok(result.failures.some((x) => x.op === 'merge' && /带支持文件/.test(x.error)));
    assert.ok(result.failures.every((x) => !x.error.includes('beta-workflow') || /不是本插件管理/.test(x.error)));
    const report = readFileSync(result.reportFile, 'utf8');
    assert.match(report, /自动安全检查拒绝：merge beta-workflow → user-authored/);
    assert.match(report, /自动安全检查拒绝：merge packaged-workflow → fixture-umbrella/);
    assert.match(report, /## 失败/);
    assert.match(report, /运行方式：自动写盘/);

    const auto = f.store.state.curator.auto;
    assert.equal(auto.lastConsolidate.status, 'applied');
    assert.equal(auto.lastConsolidate.actions, 3);
    assert.equal(auto.lastConsolidate.failures, 2);
    assert.match(auto.lastSummary, /归档 1 项，合并 1 组，新建伞 1 个，失败 2 项/);
    assert.equal(f.store.state.telemetry.calls, 1);
    assert.ok(f.store.recentAudit(20).some((a) => a.op === 'curator.consolidate-applied' && /失败 2 项/.test(a.reason)));
    assert.ok(f.store.recentAudit(20).some((a) => a.op === 'curator.auto-run' && a.consolidate === 'applied'));
  } finally { f.cleanup(); }
});

test('consolidation respects the shared daily budget; manual curate records telemetry and status shows it', async () => {
  const f = fixture();
  try {
    seedSkills(f.store);
    const payload = {
      new_umbrellas: [],
      consolidations: [{ from: 'alpha-workflow', into: 'beta-workflow', section: '', reason: 'duplicate' }],
      prunings: [],
    };
    let calls = 0;
    const fc = fakeCtx({ stream: chunks(payload, { inputTokens: 30, outputTokens: 20, totalTokens: 50 }), onStream: () => { calls += 1; } });
    recordModelCall(f.store, { trigger: 'seed', provider: 'commandcode', model: 'fixture/model', attempts: 1, durationMs: 1, usage: { input: 10, output: 5, total: 15 } });
    const capped = baseConfig(f, { autoCurateApply: true, consolidate: true, dailyModelCallLimit: 1, dailyTokenBudget: 1000 });
    const curator = new AutoCurator({ ctx: fc.ctx, store: f.store, config: capped, logger: fc.ctx.logger });
    const blocked = await curator.maybeRun({ force: true });
    assert.equal(blocked.ran, true);
    assert.equal(blocked.consolidation.status, 'budget-exceeded');
    assert.equal(calls, 0, 'no model call past the shared daily cap');
    assert.equal(f.store.state.telemetry.calls, 1);
    assert.equal(f.store.readSkill('alpha-workflow') !== null, true);
    assert.equal(f.store.state.curator.auto.lastConsolidate.status, 'budget-exceeded');

    const config = baseConfig(f, { consolidate: true, dailyModelCallLimit: 10, dailyTokenBudget: 10000 });
    const signals = new SignalCollector({ store: f.store, config });
    const runtime = { ctx: fc.ctx, store: f.store, config, signals, logger: fc.ctx.logger };
    const tools = buildTools(runtime);
    const curate = tools.find((t) => t.name === 'skill_evolve_curate');
    const out = await curate.execute({ consolidate: true, mode: 'plan' }, {});
    assert.match(out.report, /伞式合并：新建伞 0 个，合并 1 组，归档 0 个/);
    assert.match(out.report, /合并 alpha-workflow → beta-workflow/);
    assert.equal(calls, 1);
    assert.equal(f.store.readSkill('alpha-workflow') !== null, true, 'mode=plan must not archive');
    const t = f.store.state.telemetry;
    assert.equal(t.calls, 2);
    assert.equal(t.tokens.total, 65);
    assert.equal(t.byTrigger['manual-curate:consolidate'].calls, 1);
    assert.equal(t.byTrigger['manual-curate:consolidate'].tokens, 50);
    const status = tools.find((x) => x.name === 'skill_evolve_status');
    const telemetryOut = await status.execute({ detail: 'telemetry' }, {});
    assert.match(telemetryOut.report, /manual-curate:consolidate/);
    assert.match(telemetryOut.report, /合并策展: budget-exceeded/);
  } finally { f.cleanup(); }
});

test('truncated consolidation falls back to bounded outline and per-item authoring', async () => {
  const f = fixture();
  try {
    seedSkills(f.store);
    const outline = {
      new_umbrellas: [{ name: 'fixture-umbrella', description: 'Umbrella for fixture workflows', reason: 'group fixtures' }],
      consolidations: [{ from: 'alpha-workflow', into: 'fixture-umbrella', reason: 'same domain' }],
      prunings: [{ name: 'prune-workflow', absorbed_into: 'fixture-umbrella', reason: 'absorbed by umbrella' }],
    };
    const requests = [];
    const fc = fakeCtx({
      streams: [
        truncatedChunks(),
        truncatedChunks(),
        chunks(outline, { inputTokens: 100, outputTokens: 40, totalTokens: 140 }),
        chunks({ body: UMBRELLA_BODY }, { inputTokens: 120, outputTokens: 120, totalTokens: 240 }),
        chunks({ section: '## Alpha workflow\n\n1. Run the alpha fixture.\n2. Verify its marker.' }, { inputTokens: 130, outputTokens: 30, totalTokens: 160 }),
      ],
      onStream: (request) => {
        requests.push(request.messages.flatMap((m) => m.content.map((part) => part.text ?? '')).join('\n'));
      },
    });
    const config = baseConfig(f, { autoCurateApply: true, consolidate: true });
    const curator = new AutoCurator({ ctx: fc.ctx, store: f.store, config, logger: fc.ctx.logger });
    const result = await curator.maybeRun({ force: true });

    assert.equal(result.consolidation.status, 'applied');
    assert.deepEqual(result.consolidation.planned, { newUmbrellas: 1, consolidations: 1, prunings: 1 });
    assert.equal(result.consolidation.appliedFailures.length, 0);
    assert.equal(requests.length, 5, '2 truncated full-plan attempts + outline + one body + one section');
    assert.match(requests[2], /只做合并决策/);
    assert.match(requests[3], /为下面这一个新伞式技能撰写完整正文/);
    assert.match(requests[4], /只输出一个 JSON 对象：\{"section":"\.\.\."\}/);

    const umbrella = f.store.readSkill('fixture-umbrella');
    assert.ok(umbrella);
    assert.match(umbrella.raw, /## Alpha workflow/);
    assert.match(umbrella.raw, /Verify its marker/);
    assert.equal(f.store.readSkill('alpha-workflow'), null);
    assert.equal(f.store.readSkill('prune-workflow'), null);

    const t = f.store.state.telemetry;
    assert.equal(t.calls, 1, 'all staged requests are one logical curation call');
    assert.equal(t.failures, 0);
    assert.equal(t.retries, 4);
    assert.equal(t.tokens.input >= 350, true);
    assert.equal(t.tokens.output >= 190, true);
    assert.equal(t.tokens.total >= 540, true);
    assert.equal(t.recent.at(-1).attempts, 5);
    assert.equal(t.recent.at(-1).truncated, true, 'telemetry keeps the recovered truncation visible');
    assert.equal(t.recent.at(-1).error, undefined);
  } finally { f.cleanup(); }
});

test('bounded consolidation skips a failed umbrella and still applies safe independent merges', async () => {
  const f = fixture();
  try {
    seedSkills(f.store);
    const outline = {
      new_umbrellas: [{ name: 'unavailable-umbrella', description: 'New umbrella whose body will be cut', reason: 'group fixtures' }],
      consolidations: [
        { from: 'alpha-workflow', into: 'unavailable-umbrella', reason: 'target body failed' },
        { from: 'beta-workflow', into: 'prune-workflow', reason: 'independent merge into existing target' },
      ],
      prunings: [{ name: 'packaged-workflow', absorbed_into: 'unavailable-umbrella', reason: 'must not archive without its umbrella' }],
    };
    const fc = fakeCtx({
      streams: [
        truncatedChunks(),
        truncatedChunks(),
        chunks(outline),
        truncatedChunks('{"body":"# Unfinished umbrella'),
        truncatedChunks('{"body":"# Still unfinished umbrella'),
        chunks({ section: '## Beta workflow\n\n1. Run the beta fixture.' }),
      ],
    });
    const config = baseConfig(f, { autoCurateApply: true, consolidate: true });
    const curator = new AutoCurator({ ctx: fc.ctx, store: f.store, config, logger: fc.ctx.logger });
    const result = await curator.maybeRun({ force: true });

    assert.equal(result.consolidation.status, 'applied');
    assert.deepEqual(result.consolidation.planned, { newUmbrellas: 0, consolidations: 1, prunings: 0 });
    assert.equal(result.consolidation.appliedFailures.length, 0);
    assert.equal(result.consolidation.appliedActions.length, 1);
    assert.equal(result.consolidation.appliedActions[0].op, 'merge');
    const lines = result.consolidation.lines.join('\n');
    assert.match(lines, /unavailable-umbrella 正文生成失败/);
    assert.match(lines, /合并 alpha-workflow → unavailable-umbrella 已跳过/);
    assert.match(lines, /prunings\.packaged-workflow 已跳过/);
    assert.equal(f.store.readSkill('unavailable-umbrella'), null);
    assert.ok(f.store.readSkill('alpha-workflow'), 'source of the failed umbrella must remain intact');
    assert.ok(f.store.readSkill('packaged-workflow'), 'pruning into a missing umbrella must be skipped');
    assert.match(f.store.readSkill('prune-workflow').raw, /## Beta workflow/);
    assert.equal(f.store.readSkill('beta-workflow'), null);
  } finally { f.cleanup(); }
});

test('consolidation refuses merges past the section ceiling at plan time and never prunes their sources', async () => {
  const f = fixture();
  try {
    seedSkills(f.store);
    f.store.createSkill({
      name: 'full-umbrella',
      description: 'Umbrella already holding the maximum number of sections',
      body: manySectionBody('Full umbrella', 24),
    });
    const fullRaw = f.store.readSkill('full-umbrella').raw;
    const payload = {
      new_umbrellas: [],
      consolidations: [
        { from: 'alpha-workflow', into: 'full-umbrella', reason: 'would overflow the ceiling', section: '## Alpha workflow\n\n1. Run the alpha fixture and verify its marker.' },
        { from: 'prune-workflow', into: 'beta-workflow', reason: 'fits in a roomy umbrella', section: '## Pruned workflow\n\n1. Run the pruned fixture and verify its marker.' },
      ],
      prunings: [{ name: 'alpha-workflow', absorbed_into: 'full-umbrella', reason: 'must not archive when the merge was rejected' }],
    };
    const prompts = [];
    const fc = fakeCtx({
      stream: chunks(payload),
      onStream: (request) => {
        prompts.push(request.messages.flatMap((m) => m.content.map((part) => part.text ?? '')).join('\n'));
      },
    });
    const config = baseConfig(f, { autoCurateApply: true, consolidate: true });
    const curator = new AutoCurator({ ctx: fc.ctx, store: f.store, config, logger: fc.ctx.logger });
    const result = await curator.maybeRun({ force: true });

    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /full-umbrella[^\n]*已有二级小节 24\/24（剩余 0）/);
    assert.equal(result.consolidation.status, 'applied');
    assert.deepEqual(result.consolidation.planned, { newUmbrellas: 0, consolidations: 1, prunings: 0 });
    assert.equal(result.consolidation.appliedFailures.length, 0);
    const lines = result.consolidation.lines.join('\n');
    assert.match(lines, /合并 alpha-workflow → full-umbrella 已跳过：追加后将达到 25 个二级小节，超过上限 24/);
    assert.match(lines, /prunings\.alpha-workflow 已列入合并计划，忽略重复的剪枝项/);
    assert.equal(f.store.readSkill('full-umbrella').raw, fullRaw, 'full umbrella stays untouched');
    assert.ok(f.store.readSkill('alpha-workflow'), 'rejected merge source must not be pruned away');
    assert.equal(f.store.readSkill('prune-workflow'), null);
    assert.match(f.store.readSkill('beta-workflow').raw, /## Pruned workflow/);
  } finally { f.cleanup(); }
});

test('staged consolidation reserves remaining section slots before authoring and skips overflow', async () => {
  const f = fixture();
  try {
    seedSkills(f.store);
    f.store.createSkill({
      name: 'near-full-umbrella',
      description: 'Umbrella with exactly one section slot remaining',
      body: manySectionBody('Near full umbrella', 23),
    });
    const outline = {
      new_umbrellas: [],
      consolidations: [
        { from: 'alpha-workflow', into: 'near-full-umbrella', reason: 'first merge takes the last slot' },
        { from: 'beta-workflow', into: 'near-full-umbrella', reason: 'second merge would pass the ceiling' },
      ],
      prunings: [],
    };
    const requests = [];
    const fc = fakeCtx({
      streams: [
        truncatedChunks(),
        truncatedChunks(),
        chunks(outline),
        chunks({ section: '## Alpha workflow\n\n1. Run the alpha fixture and verify its marker.' }),
      ],
      onStream: (request) => {
        requests.push(request.messages.flatMap((m) => m.content.map((part) => part.text ?? '')).join('\n'));
      },
    });
    const config = baseConfig(f, { autoCurateApply: true, consolidate: true });
    const curator = new AutoCurator({ ctx: fc.ctx, store: f.store, config, logger: fc.ctx.logger });
    const result = await curator.maybeRun({ force: true });

    assert.equal(requests.length, 4, 'only the first merge gets a section-authoring call');
    assert.match(requests[2], /near-full-umbrella[^\n]*已有二级小节 23\/24（剩余 1）/);
    assert.equal(result.consolidation.status, 'applied');
    assert.deepEqual(result.consolidation.planned, { newUmbrellas: 0, consolidations: 1, prunings: 0 });
    assert.equal(result.consolidation.appliedFailures.length, 0);
    const lines = result.consolidation.lines.join('\n');
    assert.match(lines, /合并 beta-workflow → near-full-umbrella 已跳过：合并目标 near-full-umbrella 已有 24\/24 个二级小节，没有剩余追加位/);
    assert.equal(f.store.readSkill('alpha-workflow'), null);
    assert.ok(f.store.readSkill('beta-workflow'), 'overflowing merge source must remain');
    const umbrella = f.store.readSkill('near-full-umbrella');
    assert.equal(f.store.readSkill('near-full-umbrella').raw.match(/^## /gm).length, 24);
    assert.match(umbrella.raw, /## Alpha workflow/);
    assert.doesNotMatch(umbrella.raw, /## Beta workflow/);
  } finally { f.cleanup(); }
});
