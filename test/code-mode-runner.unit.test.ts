import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runCodeMode, type RunnerOptions } from '../src/mcp/code-mode-runner.js';

const fixture = fileURLToPath(new URL('./helpers/code-mode-wire.js', import.meta.url));
const options: RunnerOptions = {
  launch: { command: process.execPath, args: [fixture] },
  methods: ['read_tab'],
  code: 'success',
  maxResultBytes: 64,
  async call() {
    throw new Error('private broker message');
  },
};

test('shared v1 broker: ordered RPC, result-only return and private host errors', async () => {
  const ids: unknown[] = [];
  assert.equal(
    await runCodeMode({
      ...options,
      async call(name, args) {
        assert.equal(name, 'read_tab');
        ids.push(args.tabId);
        return { text: 'fixture' };
      },
    }),
    7,
  );
  assert.deepEqual(ids, ['11', '22']);
  assert.equal(await runCodeMode({ ...options, code: 'denied' }), 'Read unavailable.');
});

test('shared v1 broker: invalid frames never pass through to the host or model', async () => {
  let observed = false;
  for (const code of ['unauthorized', 'malformed', 'large', 'bad output', 'failure']) {
    await assert.rejects(
      runCodeMode({
        ...options,
        code,
        async call() {
          observed = true;
        },
      }),
      (error: Error) =>
        error.message.startsWith('Code Mode:') && !error.message.includes('untrusted frame'),
    );
  }
  assert.equal(observed, false);
});

test('shared v1 broker: invalid local configuration or cancelled requests cannot start', async () => {
  for (const overrides of [
    { launch: { command: 'relative' } },
    { methods: [] },
    { methods: ['bad name'] },
    { methods: ['ok', 'ok'] },
    { code: ' ' },
    { signal: AbortSignal.abort() },
  ])
    await assert.rejects(runCodeMode({ ...options, ...overrides }), /Code Mode:/);
  const cancel = new AbortController();
  let closed = false;
  await assert.rejects(
    runCodeMode({
      ...options,
      code: 'wait',
      signal: cancel.signal,
      async call(_name, _args, signal) {
        cancel.abort();
        closed = signal.aborted;
        return null;
      },
    }),
    /Cancelled/,
  );
  assert.equal(closed, true);
});
