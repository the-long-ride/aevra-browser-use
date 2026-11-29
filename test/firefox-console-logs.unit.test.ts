import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { patchFirefoxRuntimeJs } from '../src/extension/firefox.js';

// Tests run from .test-dist/test, two levels below the repository root.
const repoRoot = path.join(import.meta.dirname, '..', '..');

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'aevra-firefox-logs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Verbatim compiled output of aevra's console-logs.ts and service-worker.ts (the shapes the patch targets).
const CONSOLE_LOGS_JS = `const MAX_LOGS = 500;
const consoleLogs = [];
export function recordConsoleLog(text, level = 'log', source) {
    if (!source?.documentId || !Number.isInteger(source.tabId))
        return;
    consoleLogs.push({
        ...source,
        entry: { at: new Date().toISOString(), kind: 'console', level, text },
    });
    if (consoleLogs.length > MAX_LOGS)
        consoleLogs.splice(0, consoleLogs.length - MAX_LOGS);
}
export function clearConsoleLogs(tabId) {
    if (tabId === undefined)
        consoleLogs.length = 0;
    else
        for (let index = consoleLogs.length - 1; index >= 0; index--)
            if (consoleLogs[index].tabId === tabId)
                consoleLogs.splice(index, 1);
}
export async function readConsoleLogs(id, limit) {
    const [frame] = await chrome.scripting.executeScript({
        target: { tabId: id, frameIds: [0] },
        world: 'ISOLATED',
        func: () => undefined,
    });
    if (!frame?.documentId)
        return [];
    return consoleLogs
        .filter((row) => row.tabId === id && row.documentId === frame.documentId)
        .slice(-Math.max(1, limit))
        .map((row) => ({ ...row.entry }));
}
`;
const SERVICE_WORKER_JS = `import { clearConsoleLogs, createChromeBridge, recordConsoleLog } from './bridge.js';
export function startServiceWorker() {
    createChromeBridge();
    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
        if (changeInfo.status === 'loading' || changeInfo.url)
            clearConsoleLogs(tabId);
    });
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message?.type === 'aevra:console') {
            // Only Chrome's top-frame sender identity is authoritative; page payload is not.
            if (sender?.tab?.id !== undefined && sender.frameId === 0 && sender.documentId)
                recordConsoleLog(String(message.text ?? ''), String(message.level ?? 'log'), {
                    tabId: sender.tab.id,
                    documentId: sender.documentId,
                });
        }
    });
}
startServiceWorker();
`;

interface ScriptFrame {
  documentId?: string;
  result?: unknown;
}

interface PatchedConsole {
  recordConsoleLog(
    text: string,
    level: string,
    source: { tabId: number; documentId?: string; origin?: string },
  ): void;
  clearConsoleLogs(tabId?: number): void;
  readConsoleLogs(id: number, limit: number): Promise<Array<{ text: string }>>;
}

const scope = globalThis as { chrome?: unknown; __swTest?: unknown };

/** Writes patched code to a temp ES module and loads it, so the patched paths really run. */
async function loadModule<T>(t: TestContext, name: string, code: string): Promise<T> {
  const file = path.join(tempDir(t), name);
  writeFileSync(file, code);
  return (await import(`${pathToFileURL(file).href}?${Math.random()}`)) as T;
}

async function patchedConsole(t: TestContext, frame: () => ScriptFrame): Promise<PatchedConsole> {
  const patched = patchFirefoxRuntimeJs('apps/extension/src/console-logs.js', CONSOLE_LOGS_JS, {
    strict: true,
  });
  scope.chrome = { scripting: { executeScript: async () => [frame()] } };
  t.after(() => void delete scope.chrome);
  return loadModule<PatchedConsole>(t, 'console-logs.mjs', patched);
}

const textsOf = (rows: Array<{ text: string }>) => rows.map((row) => row.text);

test('patched Firefox console logs without a documentId only return the current page origin', async (t) => {
  let page: ScriptFrame = { result: 'https://a.example' };
  const logs = await patchedConsole(t, () => page);
  logs.recordConsoleLog('from a', 'log', { tabId: 1, origin: 'https://a.example' });
  logs.recordConsoleLog('from b', 'log', { tabId: 1, origin: 'https://b.example' });
  logs.recordConsoleLog('other tab', 'log', { tabId: 2, origin: 'https://a.example' });
  logs.recordConsoleLog('no origin', 'log', { tabId: 1 });
  logs.recordConsoleLog('opaque', 'log', { tabId: 1, origin: 'null' });

  assert.deepEqual(textsOf(await logs.readConsoleLogs(1, 10)), ['from a']);

  // The tab is now on another host: the earlier host's logs must not come back.
  page = { result: 'https://b.example' };
  assert.deepEqual(textsOf(await logs.readConsoleLogs(1, 10)), ['from b']);
});

test('patched Firefox console logs fail closed on a missing or opaque origin', async (t) => {
  let page: ScriptFrame = { result: 'null' };
  const logs = await patchedConsole(t, () => page);
  logs.recordConsoleLog('opaque', 'log', { tabId: 1, origin: 'null' });
  logs.recordConsoleLog('a', 'log', { tabId: 1, origin: 'https://a.example' });
  for (const result of ['null', '', undefined, 42, null]) {
    page = { result };
    assert.deepEqual(await logs.readConsoleLogs(1, 10), [], `origin ${String(result)}`);
  }
  page = {};
  assert.deepEqual(await logs.readConsoleLogs(1, 10), []);
});

test('patched Firefox console logs keep documentId matching when the browser supplies one', async (t) => {
  let page: ScriptFrame = { documentId: 'doc-1', result: 'https://a.example' };
  const logs = await patchedConsole(t, () => page);
  const origin = 'https://a.example';
  logs.recordConsoleLog('one', 'log', { tabId: 1, documentId: 'doc-1', origin });
  logs.recordConsoleLog('two', 'log', { tabId: 1, documentId: 'doc-2', origin });
  assert.deepEqual(textsOf(await logs.readConsoleLogs(1, 10)), ['one']);
  page = { documentId: 'doc-2' };
  assert.deepEqual(textsOf(await logs.readConsoleLogs(1, 10)), ['two']);
  logs.clearConsoleLogs(1);
  assert.deepEqual(await logs.readConsoleLogs(1, 10), []);
});

test('patched Firefox service worker records the sender page origin and clears on navigation', async (t) => {
  const recorded: Array<{ text: string; source: Record<string, unknown> }> = [];
  const cleared: number[] = [];
  const dir = tempDir(t);
  writeFileSync(
    path.join(dir, 'bridge.js'),
    `export const createChromeBridge = () => ({});
export const clearConsoleLogs = (tabId) => globalThis.__swTest.cleared.push(tabId);
export const recordConsoleLog = (text, level, source) => globalThis.__swTest.recorded.push({ text, source });
`,
  );
  const patched = patchFirefoxRuntimeJs('apps/extension/src/service-worker.js', SERVICE_WORKER_JS, {
    strict: true,
  });
  writeFileSync(path.join(dir, 'service-worker.js'), patched);
  let onMessage: (message: unknown, sender: unknown) => void = () => undefined;
  let onUpdated: (tabId: number, change: unknown) => void = () => undefined;
  scope.__swTest = { recorded, cleared };
  scope.chrome = {
    tabs: { onUpdated: { addListener: (fn: typeof onUpdated) => (onUpdated = fn) } },
    runtime: { onMessage: { addListener: (fn: typeof onMessage) => (onMessage = fn) } },
  };
  t.after(() => {
    delete scope.chrome;
    delete scope.__swTest;
  });
  await import(`${pathToFileURL(path.join(dir, 'service-worker.js')).href}?${Math.random()}`);

  const message = { type: 'aevra:console', text: 'hello', level: 'log' };
  // No documentId (Firefox): the entry is still recorded, with the sender's origin.
  onMessage(message, { tab: { id: 7 }, frameId: 0, url: 'https://a.example/path?q=1' });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.source.tabId, 7);
  assert.equal(recorded[0]?.source.origin, 'https://a.example');
  assert.equal(recorded[0]?.source.documentId, undefined);

  // A documentId is passed through unchanged; sub-frames are still ignored.
  onMessage(message, { tab: { id: 7 }, frameId: 0, documentId: 'd', url: 'https://a.example/' });
  assert.equal(recorded[1]?.source.documentId, 'd');
  onMessage(message, { tab: { id: 7 }, frameId: 3, url: 'https://a.example/' });
  assert.equal(recorded.length, 2);

  // An unparsable sender URL records no origin, so the entry can never be returned.
  onMessage(message, { tab: { id: 7 }, frameId: 0, url: 'not a url' });
  assert.equal(recorded[2]?.source.origin, undefined);

  onUpdated(7, { status: 'loading' });
  onUpdated(8, { url: 'https://b.example/' });
  assert.deepEqual(cleared, [7, 8]);
});

test('strict Firefox patching of console logs and service worker fails loudly when a pattern is gone', () => {
  for (const file of ['console-logs.js', 'service-worker.js']) {
    const name = `apps/extension/src/${file}`;
    assert.throws(
      () => patchFirefoxRuntimeJs(name, 'const unrelated = 1;', { strict: true }),
      /did not match/,
    );
    assert.doesNotThrow(() => patchFirefoxRuntimeJs(name, 'const unrelated = 1;'));
  }
  // The navigation clear is part of the guarantee: dropping it must fail the build.
  const noClear = SERVICE_WORKER_JS.replace('clearConsoleLogs(tabId);', 'void 0;');
  assert.throws(
    () => patchFirefoxRuntimeJs('apps/extension/src/service-worker.js', noClear, { strict: true }),
    /clear on navigation/,
  );
  // Each console-logs rule is checked on its own.
  const noProbe = CONSOLE_LOGS_JS.replace('func: () => undefined,', 'func: () => 1,');
  assert.throws(
    () => patchFirefoxRuntimeJs('apps/extension/src/console-logs.js', noProbe, { strict: true }),
    /page origin probe/,
  );
});

test('the strict Firefox patch accepts the real built extension when it is present', (t) => {
  const built = path.join(
    repoRoot,
    'shared/aevra/apps/extension/build/aevra-extension/apps/extension/src',
  );
  if (!existsSync(built)) return t.skip('shared extension is not built');
  for (const file of ['console-logs.js', 'service-worker.js']) {
    const source = readFileSync(path.join(built, file), 'utf8');
    const out = patchFirefoxRuntimeJs(`apps/extension/src/${file}`, source, { strict: true });
    assert.match(out, /origin/);
  }
});
