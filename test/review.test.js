import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { SkillStore, skillHash } from '../store.js';
import { SignalCollector } from '../signals.js';
import { resolveConfig, mountReviewRoute } from '../index.js';
import { createReviewService, reviewState, handleReviewRequest } from '../review.js';

const BODY = [
  '# Review fixture',
  '',
  '## When to Use',
  '',
  'Use this fixture when verifying a human-approved skill proposal in a temporary library.',
  '',
  '## Procedure',
  '',
  '1. Read the preview carefully and keep the change scoped to one workflow.',
  '2. Validate the complete replacement before it is persisted.',
  '',
  '## Verification',
  '',
  'Confirm the managed skill exists, the audit log records the outcome and pending is empty.',
].join('\n');

const SECOND_BODY = [
  '# Quasar telemetry workbook',
  '',
  '## When to Use',
  '',
  'Open this unrelated workbook whenever an operator must reconcile orbital beacon counters.',
  '',
  '## Procedure',
  '',
  '1. Archive each sensor reading, compare the frozen baseline, and annotate every drift.',
  '2. Export a signed manifest with epoch labels, station identifiers and checksum values.',
  '',
  '## Verification',
  '',
  'Verify the archived ledger matches the signed manifest and record the discrepancy count.',
].join('\n');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-skill-evolve-review-'));
  const skillsRoot = join(root, 'skills');
  const logsRoot = join(root, 'logs');
  const store = new SkillStore({ skillsRoot, logsRoot });
  return {
    root, skillsRoot, logsRoot, store,
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function proposal(overrides = {}) {
  return {
    action: 'create',
    name: 'review-fixture',
    description: 'Review a proposal before applying it',
    rationale: 'A short fixture for the review panel tests',
    body: BODY,
    ...overrides,
  };
}

function makeRuntime(f, overrides = {}) {
  const config = resolveConfig({
    skillsRoot: f.skillsRoot, logsRoot: f.logsRoot,
    provider: 'commandcode', model: 'fixture/model', autoEvolve: false, ...overrides,
  });
  const signals = new SignalCollector({ store: f.store, config });
  return {
    ctx: { logger: console }, store: f.store, config, signals, logger: console,
    memoryScope: 'workspace',
  };
}

function addProposal(store, id, skills, extra = {}) {
  store.addPendingProposal({
    id, at: new Date().toISOString(), agentId: 'agent-review', source: 'auto-evolve',
    trigger: 'workflow', provenance: { id, provider: 'commandcode', model: 'fixture/model', signalCount: 3 },
    skills, ...extra,
  });
}

test('review edit validates and updates a pending proposal without writing, then apply writes it', async () => {
  const f = fixture();
  try {
    const rt = makeRuntime(f);
    const reviewer = createReviewService(rt);
    addProposal(f.store, 'rev-create-1', [proposal()]);

    const bad = await reviewer.act('edit', 'rev-create-1', {
      skills: [proposal({ name: 'rev-edited', description: 'x'.repeat(500) })],
    });
    assert.equal(bad.ok, false);
    assert.equal(f.store.pendingProposals().length, 1);
    assert.equal(f.store.managedSkills().length, 0, 'invalid edit must not write');
    assert.equal(f.store.readSkill('rev-edited'), null);

    const edited = await reviewer.act('edit', 'rev-create-1', {
      skills: [proposal({ name: 'rev-edited', description: 'Edited before approval' })],
    });
    assert.equal(edited.ok, true, edited.report);
    assert.equal(f.store.pendingProposals().length, 1, 'edit keeps it pending');
    const pending = f.store.pendingProposals()[0];
    assert.equal(pending.id, 'rev-create-1');
    assert.equal(pending.skills[0].name, 'rev-edited');
    assert.ok(pending.editedAt, 'editedAt recorded');
    assert.equal(f.store.managedSkills().length, 0);
    assert.ok(f.store.recentAudit(10).some((a) => a.op === 'review.edited' && a.proposalId === 'rev-create-1'));
    const state = reviewState(rt);
    assert.equal(state.pending[0].skills[0].name, 'rev-edited');
    assert.equal(state.pending[0].skills[0].raw.name, 'rev-edited');
    assert.equal(state.pending[0].editedAt, pending.editedAt);

    const applied = await reviewer.act('apply', 'rev-create-1');
    assert.equal(applied.ok, true, applied.report);
    assert.equal(f.store.pendingProposals().length, 0);
    assert.equal(f.store.managedSkills().length, 1);
    assert.match(f.store.readSkill('rev-edited').raw, /# Review fixture/);
    const audit = f.store.recentAudit(10);
    assert.ok(audit.some((a) => a.op === 'review.approved' && a.proposalId === 'rev-create-1' && /1 成功 \/ 0 失败/.test(a.reason)));
  } finally { f.cleanup(); }
});

test('review patch edit preserves baseHash and reject leaves the skill untouched', async () => {
  const f = fixture();
  try {
    const rt = makeRuntime(f);
    const reviewer = createReviewService(rt);
    f.store.createSkill({ name: 'rev-patch', description: 'Patch fixture', body: BODY });
    const raw = f.store.readSkill('rev-patch').raw;
    const hash = skillHash(raw);
    addProposal(f.store, 'rev-patch-1', [{
      action: 'patch', name: 'rev-patch', base_hash: hash,
      edits: [{ old_text: 'Use this fixture when verifying', new_text: 'Use this revised fixture when verifying' }],
    }]);
    const state = reviewState(rt);
    const preview = state.pending[0].skills[0];
    assert.equal(preview.predicted.includes('Use this revised fixture'), true);
    assert.equal(preview.raw.baseHash, hash);

    const edited = await reviewer.act('edit', 'rev-patch-1', { skills: [preview.raw] });
    assert.equal(edited.ok, true, edited.report);
    const applied = await reviewer.act('apply', 'rev-patch-1');
    assert.equal(applied.ok, true, applied.report);
    assert.match(f.store.readSkill('rev-patch').raw, /Use this revised fixture/);
    assert.equal(f.store.pendingProposals().length, 0);

    addProposal(f.store, 'rev-reject-1', [proposal({ name: 'rev-never-written' })]);
    const rejected = await reviewer.act('reject', 'rev-reject-1');
    assert.equal(rejected.ok, true, rejected.report);
    assert.match(rejected.report, /已拒绝并移除提案 rev-reject-1/);
    assert.equal(f.store.pendingProposals().length, 0);
    assert.equal(f.store.readSkill('rev-never-written'), null);
    assert.ok(f.store.recentAudit(10).some((a) => a.op === 'review.rejected' && a.proposalId === 'rev-reject-1'));
  } finally { f.cleanup(); }
});

test('review apply keeps only failed entries after a partial failure and retry does not duplicate', async () => {
  const f = fixture();
  try {
    const rt = makeRuntime(f);
    const reviewer = createReviewService(rt);
    addProposal(f.store, 'rev-partial-1', [
      proposal({ name: 'rev-first' }),
      proposal({ name: 'rev-second', description: 'Reconcile unrelated orbital beacon counters', body: SECOND_BODY }),
    ]);
    const original = f.store.createSkill.bind(f.store);
    let calls = 0;
    f.store.createSkill = (...args) => {
      calls += 1;
      if (calls === 2) throw new Error('simulated disk full');
      return original(...args);
    };
    const first = await reviewer.act('apply', 'rev-partial-1');
    assert.equal(first.ok, false);
    assert.equal(first.applied.length, 1);
    assert.equal(first.failed.length, 1);
    assert.equal(f.store.readSkill('rev-first') !== null, true);
    assert.equal(f.store.readSkill('rev-second'), null);
    assert.equal(f.store.pendingProposals().length, 1);
    assert.deepEqual(f.store.pendingProposals()[0].skills.map((s) => s.name), ['rev-second']);
    f.store.createSkill = original;
    const retry = await reviewer.act('apply', 'rev-partial-1');
    assert.equal(retry.ok, true, retry.report);
    assert.equal(retry.applied.length, 1);
    assert.equal(f.store.pendingProposals().length, 0);
    assert.equal(f.store.managedSkills().length, 2);
  } finally { f.cleanup(); }
});

function fakeRes() {
  return {
    status: 0, headers: {}, body: '', headersSent: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; return this; },
    end(chunk) { if (chunk) this.body += chunk; return this; },
  };
}

async function callRoute(handler, { method = 'GET', body, headers = {} } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
  req.method = method;
  req.headers = headers;
  const res = fakeRes();
  await handler(req, res);
  return { status: res.status, json: JSON.parse(res.body || '{}') };
}

test('review HTTP endpoint guards origin/content-type and supports edit, approve and 404', async () => {
  const f = fixture();
  try {
    const rt = makeRuntime(f);
    const reviewer = createReviewService(rt);
    addProposal(f.store, 'rev-http-1', [proposal({ name: 'rev-http' })]);
    const handler = (req, res) => handleReviewRequest(reviewer, req, res);

    const state = await callRoute(handler);
    assert.equal(state.status, 200);
    assert.equal(state.json.state.pending.length, 1);
    assert.equal(state.json.state.pending[0].skills[0].raw.name, 'rev-http');

    const cross = await callRoute(handler, {
      method: 'POST', body: JSON.stringify({ action: 'reject', proposalId: 'rev-http-1' }),
      headers: { origin: 'http://evil.invalid', host: 'localhost:1', 'content-type': 'application/json' },
    });
    assert.equal(cross.status, 403);
    assert.equal(f.store.pendingProposals().length, 1);

    const wrongType = await callRoute(handler, {
      method: 'POST', body: '{}', headers: { host: 'localhost:1', 'content-type': 'text/plain' },
    });
    assert.equal(wrongType.status, 415);

    const badJson = await callRoute(handler, {
      method: 'POST', body: '{bad', headers: { host: 'localhost:1', 'content-type': 'application/json' },
    });
    assert.equal(badJson.status, 400);

    const edit = await callRoute(handler, {
      method: 'POST', body: JSON.stringify({ action: 'edit', proposalId: 'rev-http-1', skills: [proposal({ name: 'rev-http-edited' })] }),
      headers: { host: 'localhost:1', 'content-type': 'application/json' },
    });
    assert.equal(edit.status, 200, JSON.stringify(edit.json));
    assert.equal(edit.json.state.pending[0].skills[0].name, 'rev-http-edited');
    assert.equal(f.store.managedSkills().length, 0);

    const approved = await callRoute(handler, {
      method: 'POST', body: JSON.stringify({ action: 'approve', proposalId: 'rev-http-1' }),
      headers: { host: 'localhost:1', 'content-type': 'application/json' },
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.state.total, 0);
    assert.equal(f.store.readSkill('rev-http-edited') !== null, true);

    const missing = await callRoute(handler, {
      method: 'POST', body: JSON.stringify({ action: 'approve', proposalId: 'rev-http-1' }),
      headers: { host: 'localhost:1', 'content-type': 'application/json' },
    });
    assert.equal(missing.status, 404);
  } finally { f.cleanup(); }
});

test('review preview passes the same safety validator as apply', async () => {
  const f = fixture();
  try {
    const rt = makeRuntime(f);
    const reviewer = createReviewService(rt);
    addProposal(f.store, 'rev-validate-1', [proposal({ body: 'not a markdown heading' })]);
    const plan = await reviewer.act('plan', 'rev-validate-1');
    assert.equal(plan.ok, true);
    assert.equal(plan.valid, false);
    const applied = await reviewer.act('apply', 'rev-validate-1');
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'invalid');
    assert.equal(f.store.pendingProposals().length, 1);
    assert.equal(f.store.managedSkills().length, 0);
    // A raw snake_case proposal is still accepted by the shared edit path.
    const snake = { ...proposal({ name: 'rev-snake' }), support_files: [] };
    const edited = await reviewer.act('edit', 'rev-validate-1', { skills: [snake] });
    assert.equal(edited.ok, true, edited.report);
    assert.equal(f.store.pendingProposals()[0].skills[0].supportFiles.length, 0);
  } finally { f.cleanup(); }
});

test('review route waits for webServer and owns its registration in a scoped effect', () => {
  const injected = [];
  const effects = [];
  const routes = [];
  const ctx = {
    inject(deps, callback) { injected.push({ deps, callback }); },
  };
  assert.equal(mountReviewRoute(ctx, {}, {}), true);
  assert.deepEqual(injected.map((entry) => entry.deps), [['webServer']]);
  assert.equal(routes.length, 0, 'route must not register before webServer exists');

  const scoped = {
    webServer: {
      register(route) {
        routes.push(route);
        return () => routes.pop();
      },
    },
    effect(fn, label) {
      effects.push(label);
      fn();
    },
  };
  injected[0].callback(scoped);
  assert.deepEqual(effects, ['dsh-skill-evolve: review route']);
  assert.equal(routes.length, 1);
  assert.equal(routes[0].kind, 'exact');
  assert.equal(routes[0].path, '/skill-evolve/review');
  assert.equal(routes[0].auth, 'required');
  assert.equal(typeof routes[0].handler, 'function');
});

test('review route still mounts tools without a web server and supports simple contexts', () => {
  const directRoutes = [];
  const direct = {
    get(service) { return service === 'webServer' ? { register: (route) => { directRoutes.push(route); } } : undefined; },
    effect(fn) { fn(); },
  };
  assert.equal(mountReviewRoute(direct, {}, {}), true);
  assert.equal(directRoutes.length, 1);
  assert.equal(directRoutes[0].path, '/skill-evolve/review');
  assert.equal(mountReviewRoute({ get() { return undefined; } }, {}, {}), false);
});
