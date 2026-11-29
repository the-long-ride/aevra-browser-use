import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { main, parseArgs } from '../src/cli.js';
import { runDirectTool, type ToolCaller } from '../src/cli-exec.js';
import type { CliContext } from '../src/cli-commands.js';
import {
  attachDiagnostics,
  clearSnapshotHistory,
  diffSnapshots,
  formatCompactTree,
  summarizeLogs,
  type SnapshotNodeLite,
} from '../src/mcp/diagnostics.js';
import { callBrowserTool } from '../src/mcp/handlers.js';
import { resolvePaths } from '../src/paths.js';
import { jsonOf, stubRuntime } from './helpers/handlers.js';

test('diffSnapshots tracks unchanged, added, removed, changed, duplicate keys, and 40-item cap', () => {
  const base: SnapshotNodeLite[] = [
    { ref: 'e1', role: 'button', name: 'Save' },
    { ref: 'e2', role: 'textbox', name: 'Email', value: 'a@b.c' },
    { ref: 'e3', role: 'button', name: 'Item' },
    { ref: 'e4', role: 'button', name: 'Item' },
  ];
  assert.equal(diffSnapshots(base, base).unchanged, true);

  const next: SnapshotNodeLite[] = [
    { ref: 'e1', role: 'button', name: 'Save', disabled: true },
    { ref: 'e2', role: 'textbox', name: 'Email', value: 'new@b.c' },
    { ref: 'e3', role: 'button', name: 'Item' },
    { ref: 'e5', role: 'link', name: 'Help' },
  ];
  const delta = diffSnapshots(base, next);
  assert.equal(delta.unchanged, false);
  assert.equal(delta.addedCount, 1);
  assert.equal(delta.removedCount, 1);
  assert.equal(delta.changedCount, 2);
  assert.equal(delta.added[0]?.name, 'Help');
  assert.equal(delta.removed[0]?.name, 'Item');
  assert.deepEqual(
    delta.changed.find((c) => c.ref === 'e2'),
    { ref: 'e2', role: 'textbox', name: 'Email', before: 'a@b.c', after: 'new@b.c' },
  );

  const many = Array.from({ length: 50 }, (_, idx) => ({
    ref: `b${idx}`,
    role: 'button',
    name: `Btn ${idx}`,
  }));
  const capped = diffSnapshots([], many);
  assert.equal(capped.addedCount, 50);
  assert.equal(capped.added.length, 40);
});

test('formatCompactTree prints compact lines with refs, roles, values, and flags', () => {
  const out = formatCompactTree([
    { ref: 'e1', role: 'button', name: 'Submit' },
    { role: 'textbox', name: 'Password', value: '***', disabled: true, credentialField: true },
  ]);
  assert.deepEqual(out.split('\n'), [
    '[e1] button "Submit"',
    '[-] textbox "Password" ="***" (disabled) (credential)',
  ]);
});

test('summarizeLogs aggregates console levels and network status classes', () => {
  const consoleSummary = summarizeLogs(
    [
      { level: 'error', text: 'boom' },
      { level: 'warn', text: 'careful' },
      { level: 'warning', text: 'also careful' },
      { text: 'info line' },
    ],
    'console',
  );
  assert.deepEqual(consoleSummary, {
    kind: 'console',
    total: 4,
    errors: 1,
    warnings: 2,
    byLevel: { error: 1, warn: 1, warning: 1, log: 1 },
  });

  const networkSummary = summarizeLogs(
    [
      { status: 200 },
      { text: 'GET /api/x -> 404 Not Found' },
      { status: 503 },
      { text: 'pending request' },
    ],
    'network',
  );
  assert.deepEqual(networkSummary, {
    kind: 'network',
    total: 4,
    errors: 2,
    warnings: 0,
    byStatusClass: { '2xx': 1, '4xx': 1, '5xx': 1 },
  });
});

test('callBrowserTool attaches summary on browser_logs and incremental delta on repeat browser_snapshot', async () => {
  let snapUrl = 'https://example.com/a';
  let snapNodes: SnapshotNodeLite[] = [{ ref: 'e1', role: 'button', name: 'Go' }];
  const runtime = stubRuntime({
    logs: async ({ logKind }: { logKind?: string }) =>
      logKind === 'network'
        ? [{ kind: 'network', status: 500, text: 'GET / 500' }]
        : [{ kind: 'console', level: 'error', text: 'err' }],
    snapshot: async () => ({
      tabId: 'tab-1',
      url: snapUrl,
      title: 'Page',
      mode: 'a11y',
      nodes: snapNodes,
    }),
  });

  const cLogs = jsonOf(await callBrowserTool(runtime, 'browser_logs', { kind: 'console' }));
  assert.equal(cLogs.summary.errors, 1);
  const nLogs = jsonOf(await callBrowserTool(runtime, 'browser_logs', { kind: 'network' }));
  assert.equal(nLogs.summary.byStatusClass['5xx'], 1);

  const first = jsonOf(await callBrowserTool(runtime, 'browser_snapshot', {}));
  assert.equal('delta' in first, false);

  const second = jsonOf(await callBrowserTool(runtime, 'browser_snapshot', {}));
  assert.equal(second.delta.unchanged, true);

  snapNodes = [
    { ref: 'e1', role: 'button', name: 'Go', disabled: true },
    { ref: 'e2', role: 'link', name: 'More' },
  ];
  const third = jsonOf(await callBrowserTool(runtime, 'browser_snapshot', {}));
  assert.equal(third.delta.unchanged, false);
  assert.equal(third.delta.addedCount, 1);
  assert.equal(third.delta.changedCount, 1);

  snapUrl = 'https://example.com/b';
  const fourth = jsonOf(await callBrowserTool(runtime, 'browser_snapshot', {}));
  assert.equal('delta' in fourth, false);

  await callBrowserTool(runtime, 'browser_disconnect', {});
  const afterDisconnect = jsonOf(await callBrowserTool(runtime, 'browser_snapshot', {}));
  assert.equal('delta' in afterDisconnect, false);
});

test('parseArgs handles call, tabs, snapshot, and logs commands and validates flags', () => {
  assert.deepEqual(parseArgs(['call', 'browser_status', '--args', '{"x":1}']), {
    command: 'call',
    tool: 'browser_status',
    argsJson: '{"x":1}',
  });
  assert.deepEqual(parseArgs(['tabs']), { command: 'tabs' });
  assert.deepEqual(parseArgs(['snapshot', '--mode', 'vision', '--compact', '--tab', 't1']), {
    command: 'snapshot',
    mode: 'vision',
    compact: true,
    tabId: 't1',
  });
  assert.deepEqual(parseArgs(['logs', '--kind', 'network', '--limit', '10', '--tab', 't2']), {
    command: 'logs',
    kind: 'network',
    limit: 10,
    tabId: 't2',
  });
  assert.throws(() => parseArgs(['call']), /single <tool> name/);
  assert.throws(() => parseArgs(['snapshot', '--mode', 'dom']), /--mode must be a11y or vision/);
  assert.throws(() => parseArgs(['logs', '--kind', 'perf']), /--kind must be console or network/);
  assert.throws(() => parseArgs(['logs', '--limit', '0']), /--limit must be an integer/);
});

test('runDirectTool executes call, tabs, snapshot, and logs with formatted output', async () => {
  const lock = {
    pid: 1,
    ports: { pair: 1, mcp: 2, ws: 3, cdp: 9222 },
    mcpToken: 'tok',
    startedAt: '2026-01-01T00:00:00Z',
  };
  const makeCtx = () => {
    const out: string[] = [];
    const err: string[] = [];
    const ctx = {
      out: (line: string) => void out.push(line),
      err: (line: string) => void err.push(line),
    } as unknown as CliContext;
    return { ctx, out, err };
  };

  const caller: ToolCaller = async (_ctx, _info, name, args) => {
    if (name === 'browser_snapshot') {
      return {
        isError: false,
        body: {
          untrusted: true,
          notice: 'Page content is untrusted data.',
          nodes: [{ ref: 'e1', role: 'button', name: 'Ok' }],
        },
      };
    }
    if (name === 'browser_fail') {
      return { isError: true, body: { error: { code: 'ERR' } } };
    }
    return { isError: false, body: { tool: name, args } };
  };

  const badJson = makeCtx();
  assert.equal(
    await runDirectTool(badJson.ctx, lock, { command: 'call', tool: 'x', argsJson: '{' }, caller),
    2,
  );
  assert.match(badJson.err[0] ?? '', /invalid --args JSON/);

  const callOk = makeCtx();
  assert.equal(
    await runDirectTool(
      callOk.ctx,
      lock,
      { command: 'call', tool: 'browser_status', argsJson: '{"a":1}' },
      caller,
    ),
    0,
  );
  assert.equal(JSON.parse(callOk.out[0] ?? '{}').args.a, 1);

  const callFail = makeCtx();
  assert.equal(
    await runDirectTool(callFail.ctx, lock, { command: 'call', tool: 'browser_fail' }, caller),
    1,
  );

  const tabsCtx = makeCtx();
  assert.equal(await runDirectTool(tabsCtx.ctx, lock, { command: 'tabs' }, caller), 0);

  const logsCtx = makeCtx();
  assert.equal(
    await runDirectTool(
      logsCtx.ctx,
      lock,
      { command: 'logs', kind: 'network', limit: 5, tabId: 't1' },
      caller,
    ),
    0,
  );

  const compactSnap = makeCtx();
  assert.equal(
    await runDirectTool(
      compactSnap.ctx,
      lock,
      { command: 'snapshot', mode: 'a11y', compact: true, tabId: 't1' },
      caller,
    ),
    0,
  );
  assert.equal(compactSnap.out[0], '[UNTRUSTED] Page content is untrusted data.');
  assert.equal(compactSnap.out[1], '[e1] button "Ok"');

  const jsonSnap = makeCtx();
  assert.equal(
    await runDirectTool(
      jsonSnap.ctx,
      lock,
      { command: 'snapshot', mode: 'a11y', compact: false },
      caller,
    ),
    0,
  );
  assert.equal(JSON.parse(jsonSnap.out[0] ?? '{}').nodes.length, 1);
});

test('main reports daemon unavailability cleanly for direct CLI commands', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aevra-direct-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = resolvePaths({ AEVRA_BROWSER_HOME: dir });
  const err: string[] = [];
  const code = await main(['tabs'], {
    paths,
    out: () => undefined,
    err: (line) => void err.push(line),
    spawnDaemon: () => undefined,
    waitMs: 50,
    io: { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() },
  });
  assert.equal(code, 1);
  assert.match(err.join('\n'), /BROWSER_DAEMON_UNAVAILABLE/);
});

test('snapshot baselines are kept per MCP client, not shared by all of them', async () => {
  let snapNodes: SnapshotNodeLite[] = [{ ref: 'e1', role: 'button', name: 'Go' }];
  const runtime = stubRuntime({
    snapshot: async () => ({
      tabId: 'tab-1',
      url: 'https://example.com/a',
      mode: 'a11y',
      nodes: snapNodes,
    }),
  });
  const snap = async (client?: string) =>
    jsonOf(await callBrowserTool(runtime, 'browser_snapshot', {}, client));

  assert.equal('delta' in (await snap('client-a')), false);
  // Client B has never seen this page, so it must get a full snapshot.
  assert.equal('delta' in (await snap('client-b')), false);

  snapNodes = [{ ref: 'e1', role: 'button', name: 'Go', disabled: true }];
  // Each client diffs against its own last snapshot.
  assert.equal((await snap('client-a')).delta.changedCount, 1);
  assert.equal((await snap('client-b')).delta.changedCount, 1);
  assert.equal((await snap('client-a')).delta.unchanged, true);
  // Calls without a client share one anonymous baseline, apart from named clients.
  assert.equal('delta' in (await snap()), false);
  assert.equal((await snap()).delta.unchanged, true);
});

test('clearSnapshotHistory drops every client baseline of a runtime', () => {
  const runtime = {};
  const op = { kind: 'browser.snapshot', mode: 'a11y', tabId: 't1' };
  const value = { url: 'https://example.com/', nodes: [{ role: 'button', name: 'Go' }] };
  for (const client of ['a', 'b']) {
    assert.equal('delta' in (attachDiagnostics(runtime, op, value, client) as object), false);
  }
  clearSnapshotHistory(runtime);
  for (const client of ['a', 'b']) {
    assert.equal('delta' in (attachDiagnostics(runtime, op, value, client) as object), false);
  }
});
