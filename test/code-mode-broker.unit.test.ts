import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { updateConfig } from '../src/config.js';
import { CodeModeTabs } from '../src/daemon/code-mode-tabs.js';
import { createCodeMode } from '../src/mcp/code-mode.js';
import type { Executor } from '../src/mcp/code-mode-package.js';
import { resolvePaths } from '../src/paths.js';
import type { ExtensionServer } from '../src/vendor.js';
import { jsonOf, textOf } from './helpers/handlers.js';

async function grant(tabs: CodeModeTabs, id: string, url: string) {
  const recipient = tabs.recipient()!.id;
  const challenge = await tabs.prepare(id, url, recipient);
  await tabs.approve(id, url, recipient, challenge);
}

async function setup(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), 'aevra-broker-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  updateConfig(stateDir, { codeMode: true });
  const paths = resolvePaths({ AEVRA_BROWSER_HOME: stateDir });
  const messages: string[] = [];
  const url = 'https://news.example.org/allowed';
  const auth = { active: true };
  const server = {
    call: async (op: string, params: { tabId: string }) => {
      messages.push(op + ':' + params.tabId);
      const documentId = 'doc-' + params.tabId;
      return op === 'code_mode_read'
        ? { documentId, text: 'Private fixture ' + params.tabId }
        : { documentId };
    },
  } as unknown as ExtensionServer;
  const attachment = { server, client: 'C', peerId: 'P', generation: 1 };
  const tabs = new CodeModeTabs(
    () => ({ ...attachment }),
    () => ({}),
  );
  await grant(tabs, '11', url);
  await grant(tabs, '22', url);
  messages.length = 0;
  const run = (execute: Executor, client = 'C') =>
    createCodeMode(paths, tabs, execute).invoke(
      'code_mode',
      { code: 'return 1;' },
      client,
      () => auth.active,
    );
  return { paths, auth, url, tabs, attachment, messages, run };
}
const signal = new AbortController().signal;

test('a rendered grant is bound to its specific recipient even after reconnecting to the same tab', async (t) => {
  const { tabs, attachment, url, messages } = await setup(t);
  const original = tabs.recipient()!;
  attachment.generation++;
  attachment.client = 'new-client';
  const changed = tabs.recipient()!;
  assert.notEqual(changed.id, original.id);
  await assert.rejects(tabs.prepare('11', url, original.id));
  assert.deepEqual(messages, []);
});

test('grant expiry invalidates a running program even when its final line is pure data', async (t) => {
  const { tabs } = await setup(t);
  const access = tabs.begin('C', Number.MAX_SAFE_INTEGER, () => true);
  await access.read('11');
  const expired = performance.now() + 16 * 60 * 1000;
  t.mock.method(performance, 'now', () => expired);
  await assert.rejects(access.verify());
});

test('broker returns a computed value only, marks it untrusted and rechecks each document', async (t) => {
  const { run, messages } = await setup(t);
  const response = await run(async ({ call, methods }) => {
    assert.deepEqual(methods, ['server_info', 'capabilities', 'read_tab']);
    const first = (await call('read_tab', { tabId: '11' }, signal)) as { text: string };
    if (!first.text.includes('fixture')) return 0;
    const next = (await call('read_tab', { tabId: '22' }, signal)) as { text: string };
    return next.text.split(' ').length;
  });
  assert.equal(jsonOf(response).result, 3);
  assert.equal(jsonOf(response).untrusted, true);
  assert.doesNotMatch(textOf(response), /Private fixture/);
  assert.deepEqual(messages, [
    'code_mode_read:11',
    'code_mode_read:22',
    'code_mode_verify:11',
    'code_mode_verify:22',
  ]);
});

test('wrong bearer, invalid arguments, unknown capabilities and excess reads fail closed', async (t) => {
  const { run, messages } = await setup(t);
  for (const [method, args] of [
    ['read_tab', { tabId: '11', extra: true }],
    ['read_tab', { tabId: 11 }],
    ['read_tab', { tabId: '0' }],
    ['read_tab', { tabId: '33' }],
    ['server_info', { secret: 1 }],
    ['browser_navigate', {}],
  ] as const) {
    const reply = await run(async ({ call }) => call(method, args, signal).catch(() => 'partial'));
    assert.equal(reply.isError, true);
    assert.doesNotMatch(textOf(reply), /partial/);
  }
  assert.equal(
    (await run(async ({ call }) => call('read_tab', { tabId: '11' }, signal), 'other')).isError,
    true,
  );
  assert.deepEqual(messages, []);
  assert.equal(
    (
      await run(async ({ call }) => {
        for (let i = 0; i < 4; i++) await call('read_tab', { tabId: '11' }, signal);
        return true;
      })
    ).isError,
    true,
  );
  assert.equal(messages.length, 3);
  assert.equal(
    (
      await run(async ({ call }) => {
        for (let i = 0; i < 9; i++) await call('server_info', {}, signal);
        return true;
      })
    ).isError,
    true,
  );
});

test('revoke, re-grant, changed attachment, revoked caller or disabled setting abort before disclosure', async (t) => {
  for (const change of ['revoke', 'regrant', 'attachment', 'caller', 'off', 'malformed']) {
    const { run, auth, tabs, attachment, paths, url } = await setup(t);
    const reply = await run(async ({ call }) => {
      const first = await call('read_tab', { tabId: '11' }, signal);
      if (change === 'caller') auth.active = false;
      if (change === 'attachment') attachment.generation++;
      if (change === 'off') updateConfig(paths.stateDir, { codeMode: false });
      if (change === 'malformed') writeFileSync(join(paths.stateDir, 'config.json'), 'not-json');
      if (change === 'revoke' || change === 'regrant') tabs.revoke('11');
      if (change === 'regrant') await grant(tabs, '11', url);
      return first;
    });
    assert.equal(reply.isError, true, change);
    assert.doesNotMatch(textOf(reply), /Private fixture/);
  }
});

test('a new approval after execution starts cannot expand that execution', async (t) => {
  const { run, tabs, url, messages } = await setup(t);
  const reply = await run(async ({ call }) => {
    await grant(tabs, '44', url);
    return call('read_tab', { tabId: '44' }, signal);
  });
  assert.equal(reply.isError, true);
  assert.deepEqual(messages, ['code_mode_document:44', 'code_mode_verify:44']);
});

test('invalid inputs fail before launching, invocation limits and bounded results are enforced', async (t) => {
  const { paths, tabs } = await setup(t);
  let launches = 0;
  const host = createCodeMode(paths, tabs, async ({ code }) => {
    launches++;
    if (code === 'wait') await new Promise((resolve) => setImmediate(resolve));
    return code === 'large' ? 'x'.repeat(8200) : 1;
  });
  for (const args of [
    null,
    [],
    {},
    { code: ' ' },
    { code: 1 },
    { code: 'π'.repeat(2050) },
    { code: 'a', script: 'b' },
    { target: 'a' },
  ]) {
    assert.equal((await host.invoke('code_mode', args, 'C', () => true)).isError, true);
  }
  assert.equal(launches, 0);
  assert.equal(
    (await host.invoke('code_mode_search', { query: 'a'.repeat(81) }, 'C', () => true)).isError,
    true,
  );
  const first = host.invoke('code_mode', { code: 'wait' }, 'C', () => true);
  assert.equal((await host.invoke('code_mode', { code: 'other' }, 'C', () => true)).isError, true);
  assert.deepEqual(jsonOf(await first), { result: 1 });
  assert.equal((await host.invoke('code_mode', { code: 'large' }, 'C', () => true)).isError, true);
  assert.equal(launches, 2);
  assert.equal((await host.invoke('code_mode', { code: 'value' }, 'C', () => false)).isError, true);
  assert.equal(
    (await host.invoke('code_mode', { code: 'value' }, 'C', () => true)).isError,
    undefined,
  );
});

test('document approval is single-use and fails if revoked, stale or no longer attached', async (t) => {
  const { tabs, url, attachment } = await setup(t);
  const recipient = tabs.recipient()!.id;
  const start = () => tabs.prepare('33', url, recipient);
  const finish = (challenge: string) => tabs.approve('33', url, recipient, challenge);
  const first = await start();
  const second = await start();
  await assert.rejects(finish(first));
  await finish(second);
  await assert.rejects(finish(second));
  const revoked = await start();
  tabs.revoke('33');
  await assert.rejects(finish(revoked));
  const expired = await start();
  const after = performance.now() + 61000;
  t.mock.method(performance, 'now', () => after);
  await assert.rejects(finish(expired));
  const changed = await start();
  attachment.generation++;
  await assert.rejects(finish(changed));
  assert.deepEqual(tabs.list(), []);
});

test('the transport can withhold a result after execution until the last disclosure check', async (t) => {
  const { tabs, paths, auth } = await setup(t);
  let check: (() => void) | undefined;
  const host = createCodeMode(paths, tabs, async ({ call }) =>
    call('read_tab', { tabId: '11' }, signal),
  );
  const response = await host.invoke(
    'code_mode',
    { code: 'return 1;' },
    'C',
    () => auth.active,
    undefined,
    (guard) => {
      check = guard;
    },
  );
  assert.equal(response.isError, undefined);
  assert.ok(check);
  check();
  auth.active = false;
  assert.throws(check);
});
