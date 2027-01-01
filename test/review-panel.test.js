import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const source = readFileSync(join(root, 'client.js'), 'utf8');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function loadClient(states) {
  let spec = null;
  const window = { __ModuleLoader__: { load(value) { spec = value; } } };
  new Function('window', source)(window);
  assert.ok(spec, 'client registers with __ModuleLoader__');
  assert.equal(spec.id, pkg.name);
  let hookIndex = 0;
  const react = {
    createElement(type, props, ...children) { return { type, props, children }; },
    useState(initial) {
      const value = states ? states[hookIndex++] : (typeof initial === 'function' ? initial() : initial);
      return [value, () => {}];
    },
    useEffect() {},
    useRef(initial) { return { current: initial }; },
    useCallback(fn) { return fn; },
  };
  const mod = spec.factory((name) => {
    assert.equal(name, 'react');
    return react;
  });
  return { spec, mod };
}

test('client manifest and export are valid and the panel registers in the composer dock', () => {
  assert.equal(pkg.exports['./client'], './client.js');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.dsh.client.immediately, true);
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'));
  assert.equal(existsSync(join(root, 'client.js')), true);
  assert.equal(existsSync(join(root, 'review.js')), true);
  const { mod, spec } = loadClient(null);
  assert.equal(spec.id, pkg.name);
  assert.deepEqual(mod.inject, ['slots']);
  let registration = null;
  let injected = '';
  const ctx = {
    slots: {
      inject(name, callback) {
        injected = name;
        return callback();
      },
      register(config, component) {
        registration = { config, component };
        return () => {};
      },
    },
  };
  const dispose = mod.apply(ctx);
  assert.equal(injected, 'conversation.composer.dock');
  assert.equal(registration.config.name, 'conversation.composer.dock');
  assert.equal(registration.config.id, 'skill-evolve-review');
  assert.equal(typeof registration.component, 'function');
  assert.equal(typeof dispose, 'function');
});

test('panel renders its launcher when closed and shows loading when opened with no state yet', () => {
  const { mod } = loadClient(null);
  let component = null;
  mod.apply({
    slots: {
      inject(name, callback) { return callback(); },
      register(config, c) { component = c; return () => {}; },
    },
  });
  const closed = component();
  assert.ok(JSON.stringify(closed).includes('技能演化'));
  const { mod: openedMod } = loadClient([null, true, '', '', '', '', '']);
  let opened = null;
  openedMod.apply({
    slots: {
      inject(name, callback) { return callback(); },
      register(config, c) { opened = c; return () => {}; },
    },
  });
  const tree = opened();
  const text = JSON.stringify(tree);
  assert.ok(text.includes('读取中'));
  assert.ok(text.includes('技能演化 · 待确认'));
});

test('client script parses without a build step and contains no network URL other than its own route', () => {
  assert.doesNotThrow(() => new Function('window', source));
  assert.match(source, /ENDPOINT = '\/skill-evolve\/review'/);
  assert.ok(source.includes('fetch(ENDPOINT'));
  // The only literal URL-like string should be the plugin-local endpoint.
  const urls = source.match(/https?:\/\/[^\s'"`)]+/g) ?? [];
  assert.deepEqual(urls, []);
});

test('review dialog stays compact and collapses proposal content until expanded', () => {
  const review = {
    total: 1,
    pending: [{
      id: 'p-compact', trigger: 'manual', at: '2026-12-29T00:00:00.000Z',
      skills: [{ action: 'create', name: 'compact-demo', description: 'demo', rationale: 'why', body: '# body' }],
    }],
  };
  const { mod } = loadClient([review, true, '', '', '', '', '']);
  let component = null;
  mod.apply({
    slots: {
      inject(name, callback) { return callback(); },
      register(config, c) { component = c; return () => {}; },
    },
  });
  const tree = component();
  const walk = (node, visit) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((child) => walk(child, visit)); return; }
    if (typeof node.type === 'function') { walk(node.type(node.props), visit); return; }
    visit(node);
    if (Array.isArray(node.children)) node.children.forEach((child) => walk(child, visit));
  };
  let dialog = null;
  const details = [];
  walk(tree, (node) => {
    if (node.props?.role === 'dialog') dialog = node;
    if (node.type === 'details') details.push(node);
  });
  assert.ok(dialog, 'open panel renders its dialog');
  assert.equal(dialog.props.style.width, 'min(410px, calc(100vw - 24px))');
  assert.equal(dialog.props.style.maxHeight, 'min(320px, 56vh)');
  const detail = details.find((node) => JSON.stringify(node).includes('查看新建内容'));
  assert.ok(detail, 'skill content sits inside a disclosure');
  assert.equal(detail.props.open, undefined, 'disclosure starts collapsed');
  assert.ok(JSON.stringify(detail).includes('查看新建内容'));
});
