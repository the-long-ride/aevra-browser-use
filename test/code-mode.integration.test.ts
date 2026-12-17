import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { updateConfig } from '../src/config.js';
import { serve } from '../src/daemon/serve.js';
import { transportOptions } from './helpers/code-mode-executor.js';
import { resolvePaths } from '../src/paths.js';

interface ToolListReply {
  result: { tools: { name: string }[] };
}

interface CodeModeReply {
  result: { isError?: boolean; content: { text: string }[] };
}

test('local Code Mode is opt-in, requires bearer auth, and only returns synthetic metadata', async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'aevra-code-mode-'));
  const env = { AEVRA_BROWSER_HOME: stateDir };
  const goodScript =
    'const info = await tools.server_info({}); const caps = await tools.capabilities({}); return [info, caps];';
  let baseline: string[] = [];
  try {
    for (const enabled of [false, true, false]) {
      if (enabled || baseline.length) updateConfig(stateDir, { codeMode: enabled }, env);
      const daemon = await serve(
        {
          ...resolvePaths(env),
          ports: { pair: 0, mcp: 0, ws: 0, cdp: 0 },
        },
        transportOptions(),
      );
      assert.equal(daemon.status, 'started');
      if (daemon.status !== 'started') throw new Error('Test daemon did not start');
      try {
        const rpc = (method: string, params?: object, authorized = true) =>
          fetch(`http://127.0.0.1:${daemon.info.ports.mcp}/mcp`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(authorized ? { authorization: `Bearer ${daemon.info.mcpToken}` } : {}),
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          });
        const invoke = async (script: string): Promise<CodeModeReply> => {
          const response = await rpc('tools/call', { name: 'code_mode', arguments: { script } });
          return (await response.json()) as CodeModeReply;
        };

        assert.equal((await rpc('tools/list', undefined, false)).status, 401);
        const listed = (await (await rpc('tools/list')).json()) as ToolListReply;
        const toolNames = listed.result.tools.map((tool) => tool.name);
        if (!baseline.length) {
          baseline = toolNames;
          assert.ok(baseline.includes('browser_status'));
          assert.ok(!baseline.includes('code_mode'));
        }
        assert.deepEqual(
          toolNames,
          enabled ? [...baseline, 'code_mode_search', 'code_mode'] : baseline,
        );

        const good = await invoke(goodScript);
        if (!enabled) {
          assert.equal(good.result.isError, true);
          continue;
        }
        const search = await rpc('tools/call', {
          name: 'code_mode_search',
          arguments: { query: 'tab' },
        });
        const found = (await search.json()) as CodeModeReply;
        assert.match(found.result.content[0].text, /read_tab/);
        assert.doesNotMatch(found.result.content[0].text, /browser_navigate|https:|browser_tabs/);
        assert.equal(good.result.isError, undefined);
        const [info, caps] = JSON.parse(good.result.content[0].text);
        assert.deepEqual(Object.keys(info), ['service', 'version']);
        assert.equal(info.service, 'aevra-browser');
        assert.deepEqual(caps, {
          metadataOnly: false,
          toolCalls: ['server_info', 'capabilities', 'read_tab'],
        });
        for (const script of [
          'const x = await tools.browser_tabs({}); return x;',
          'const x = await tools.server_info({}); return x.constructor;',
          'const x = await tools.server_info({ "target": "anything" }); return x;',
          'const x = await tools.server_info({}); return missing;',
          `${goodScript} extra();`,
          ' '.repeat(4097),
        ]) {
          const bad = await invoke(script);
          assert.equal(bad.result.isError, true);
        }
      } finally {
        await daemon.stop();
      }
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
