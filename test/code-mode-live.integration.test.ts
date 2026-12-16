import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { updateConfig } from '../src/config.js';
import { ClientCredentials } from '../src/daemon/client-credentials.js';
import { serve } from '../src/daemon/serve.js';
import { installedExecutor } from '../src/mcp/code-mode-package.js';
import { transportOptions } from './helpers/code-mode-executor.js';
import { resolvePaths } from '../src/paths.js';
import { pairCodeModePeer, type PeerCommand } from './helpers/code-mode-peer.js';

test('Code Mode only reads specific owner-approved unchanged documents over the real MCP transport', async (t) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'aevra-live-code-mode-'));
  updateConfig(stateDir, { codeMode: true });
  const daemon = await serve(
    {
      ...resolvePaths({ AEVRA_BROWSER_HOME: stateDir }),
      ports: { pair: 0, mcp: 0, ws: 0, cdp: 0 },
      codeMode: true,
    },
    transportOptions(),
  );
  assert.equal(daemon.status, 'started');
  if (daemon.status !== 'started') throw new Error('Daemon failed to start');
  t.after(async () => {
    await daemon.stop();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const { ports, mcpToken } = daemon.info;
  const commands: PeerCommand[] = [];
  const urls = {
    '11': 'https://news.example.org/first',
    '22': 'https://news.example.org/second',
    '33': 'https://login.example.org/sign-in',
  };
  let verifyChanged = false;
  let changed = false;
  let stall = false;
  const syntheticToken = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  await pairCodeModePeer(t, daemon.info, (command) => {
    commands.push(command);
    if (command.op === 'tabs')
      return Object.entries(urls).map(([tabId, url]) => ({
        tabId,
        url,
        title: 'Synthetic tab',
        active: tabId === '11',
        originClass: 'NORMAL',
      }));
    if (command.op === 'code_mode_document') return { documentId: `doc-${command.params.tabId}` };
    if (command.op === 'code_mode_verify')
      return { documentId: verifyChanged ? 'replacement' : command.params.documentId };
    if (command.op === 'code_mode_read' && !stall)
      return {
        documentId: changed ? 'replacement-document' : command.params.documentId,
        text: `Document ${command.params.tabId} text. ${syntheticToken}`,
      };
  });
  const rpc = async (name: string, args: object, token = mcpToken) => {
    const response = await fetch(`http://127.0.0.1:${ports.mcp}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const result = (await response.json()) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    return result.result;
  };
  assert.equal((await rpc('browser_connect', { transport: 'extension' })).isError, undefined);
  const a = 'const first = await tools.read_tab({"tabId":"11"});';
  const b = 'const second = await tools.read_tab({"tabId":"22"});';
  const read = (script: string) => rpc('code_mode', { script });
  assert.equal((await read(a + 'return first;')).isError, true);
  assert.ok(!commands.some((item) => item.op === 'code_mode_read'));

  const bootstrap = await fetch(`http://127.0.0.1:${ports.mcp}/ui-bootstrap`, {
    method: 'POST',
    headers: { authorization: `Bearer ${mcpToken}` },
  });
  const { token } = (await bootstrap.json()) as { token: string };
  const origin = `http://127.0.0.1:${ports.pair}`;
  const session = await fetch(origin + '/api/session', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(session.status, 200);
  const cookie = session.headers.get('set-cookie')!.split(';')[0]!;
  const { csrf } = (await session.json()) as { csrf: string };
  const settings = await fetch(origin + '/api/settings', { headers: { cookie } });
  const snapshot = (
    (await settings.json()) as { snapshot: { codeMode: { recipient: { id: string } } } }
  ).snapshot;
  const recipient = snapshot.codeMode.recipient.id;
  assert.ok(recipient);
  const post = (action: string, id: keyof typeof urls, csrfValue = csrf, challenge?: string) =>
    fetch(origin + '/api/action', {
      method: 'POST',
      headers: { origin, cookie, 'x-aevra-csrf': csrfValue, 'content-type': 'application/json' },
      body: JSON.stringify({ action, id, url: urls[id], recipient, challenge }),
    });
  const approve = async (action: string, id: keyof typeof urls, csrfValue = csrf) => {
    if (action === 'code-mode-revoke') return post(action, id, csrfValue);
    const prepared = await post('code-mode-prepare', id, csrfValue);
    if (!prepared.ok) return prepared;
    const { challenge } = (await prepared.json()) as { challenge: string };
    assert.ok(challenge);
    return post(action, id, csrfValue, challenge);
  };
  assert.equal((await post('code-mode-approve', '11')).status, 400);
  verifyChanged = true;
  assert.equal((await approve('code-mode-approve', '11')).status, 400);
  verifyChanged = false;
  assert.equal((await approve('code-mode-approve', '11', 'invalid')).status, 403);
  assert.equal((await approve('code-mode-approve', '33')).status, 400);
  assert.equal((await approve('code-mode-approve', '11')).status, 200);
  const secondClient = await new ClientCredentials(stateDir).create('other');
  const denied = await rpc('code_mode', { script: a + 'return first;' }, secondClient.token);
  assert.equal(denied.isError, true);
  assert.ok(!commands.some((item) => item.op === 'code_mode_read'));
  const mixed = await read(a + b + 'return [first, second];');
  assert.equal(mixed.isError, true);
  assert.ok(!mixed.content[0]!.text.includes('Document 11'));
  assert.equal((await approve('code-mode-approve', '22')).status, 200);
  const success = await read(a + b + 'return [first, second];');
  assert.equal(success.isError, undefined);
  const content = JSON.parse(success.content[0]!.text) as {
    tabId: string;
    text: string;
    untrusted: boolean;
  }[];
  assert.deepEqual(
    content.map(({ tabId, text, untrusted }) => [tabId, text, untrusted]),
    [
      ['11', 'Document 11 text. [REDACTED]', true],
      ['22', 'Document 22 text. [REDACTED]', true],
    ],
  );
  assert.ok(!success.content[0]!.text.includes('news.example.org'));
  await t.test(
    'packaged runtime: model code branches across approved documents and only returns a summary',
    {
      skip: installedExecutor()
        ? false
        : 'Optional native runner not staged in this source checkout.',
    },
    async () => {
      const count = () => commands.filter((c) => c.op === 'code_mode_read').length;
      const before = count();
      const branch = (match: string) =>
        rpc('code_mode', {
          code:
            a +
            'if (!first.text.includes(' +
            JSON.stringify(match) +
            ')) return 0;' +
            b +
            'return second.text.split(" ").filter(word => word === "Document").length;',
        });
      const skipped = await branch('absent');
      assert.equal(skipped.isError, undefined);
      assert.equal(JSON.parse(skipped.content[0]!.text).result, 0);
      assert.equal(count(), before + 1);
      const used = await branch('Document');
      const value = JSON.parse(used.content[0]!.text);
      assert.equal(value.untrusted, true);
      assert.equal(value.result, 1);
      assert.doesNotMatch(used.content[0]!.text, /Document 11|Document 22|ghp_|news.example.org/);
      assert.equal(count(), before + 3);
      await approve('code-mode-revoke', '22');
      const blocked = await branch('Document');
      assert.equal(blocked.isError, true);
      assert.doesNotMatch(blocked.content[0]!.text, /Document 11|Document 22|ghp_/);
      assert.equal((await approve('code-mode-approve', '22')).status, 200);
    },
  );
  const reads = commands.filter((item) => item.op === 'code_mode_read').length;
  assert.equal(
    (await read(a + 'const x = await tools.browser_navigate({}); return x;')).isError,
    true,
  );
  assert.equal(
    (
      await read(
        a + b + a.replace('first', 'third') + b.replace('second', 'fourth') + 'return first;',
      )
    ).isError,
    true,
  );
  assert.equal(commands.filter((item) => item.op === 'code_mode_read').length, reads);

  verifyChanged = true;
  assert.equal((await read(a + 'return first;')).isError, true);
  verifyChanged = false;
  changed = true;
  const stale = await read(a + 'return first;');
  assert.equal(stale.isError, true);
  assert.ok(!stale.content[0]!.text.includes('Document 11'));
  changed = false;
  stall = true;
  const start = performance.now();
  assert.equal((await read(a + b + 'return [first, second];')).isError, true);
  assert.ok(performance.now() - start < 5000);
  stall = false;
  assert.equal((await approve('code-mode-revoke', '11')).status, 200);
  assert.equal((await read(a + 'return first;')).isError, true);
  await rpc('browser_disconnect', {});
  assert.equal((await read(b + 'return second;')).isError, true);
});
