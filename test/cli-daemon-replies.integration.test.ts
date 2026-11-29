import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { main } from '../src/cli.js';
import { serve } from '../src/daemon/serve.js';
import { resolvePaths } from '../src/paths.js';

async function daemon(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'aevra-browser-cli-replies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = resolvePaths({ AEVRA_BROWSER_HOME: dir });
  const paths = { ...base, ports: { pair: 0, mcp: 0, ws: 0, cdp: 0 } };
  const result = await serve(paths);
  assert.equal(result.status, 'started');
  if (result.status !== 'started') throw new Error('unreachable');
  t.after(() => result.stop());
  return { paths };
}

/** The real daemon for everything except POST /mcp, which answers with `reply`. */
async function runWithMcpReply(
  t: TestContext,
  argv: string[],
  reply: () => Response,
): Promise<{ code: number; out: string; err: string }> {
  const { paths } = await daemon(t);
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    paths,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    io: { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() },
    spawnDaemon: () => assert.fail('the daemon is already running'),
    waitMs: 500,
    fetch: async (input, init) =>
      String(input).endsWith('/mcp') && init?.method === 'POST' ? reply() : fetch(input, init),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('a non-JSON tool reply is a clear error and a non-zero exit, not a crash', async (t) => {
  const textOf = (text: string) =>
    new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ text }] } }), {
      status: 200,
    });
  const result = await runWithMcpReply(t, ['tabs'], () => textOf('<html>proxy error</html>'));
  assert.equal(result.code, 1);
  assert.match(result.err, /INVALID_RESPONSE: The daemon reply is not valid JSON/);
  assert.equal(result.out, '');
});

test('an HTTP 401 from the daemon says so and exits non-zero instead of printing null', async (t) => {
  const result = await runWithMcpReply(
    t,
    ['call', 'browser_status'],
    () =>
      new Response(
        JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Bearer token required' } }),
        {
          status: 401,
        },
      ),
  );
  assert.equal(result.code, 1);
  assert.match(result.err, /UNAUTHORIZED: Bearer token required/);
  assert.equal(result.out.includes('null'), false);
});

test('a non-JSON HTTP error body and an empty tool result are reported too', async (t) => {
  const html = await runWithMcpReply(
    t,
    ['tabs'],
    () => new Response('<h1>502</h1>', { status: 502 }),
  );
  assert.equal(html.code, 1);
  assert.match(html.err, /HTTP_502: The daemon answered with HTTP 502/);

  const empty = await runWithMcpReply(
    t,
    ['tabs'],
    () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200 }),
  );
  assert.equal(empty.code, 1);
  assert.match(empty.err, /INVALID_RESPONSE: The daemon reply has no tool result/);
});
