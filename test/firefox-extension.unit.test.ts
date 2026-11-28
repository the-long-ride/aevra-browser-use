import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseArgs } from '../src/cli-args.js';
import {
  explainFirefoxInstall,
  FIREFOX_EXTENSION_FOLDER,
  FIREFOX_GECKO_ID,
  FIREFOX_MIN_VERSION,
  firefoxExtensionZipUrl,
  patchFirefoxRuntimeJs,
  toFirefoxManifest,
} from '../src/extension/firefox.js';
import { extensionZipUrl, installExtension } from '../src/extension/install.js';
import { buildZip } from './helpers/zip.js';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'aevra-firefox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('firefoxExtensionZipUrl and extensionZipUrl point to the Firefox release asset', () => {
  const url = firefoxExtensionZipUrl('1.0.1');
  assert.match(url, /\/v1\.0\.1\/aevra-browser-extension-firefox\.zip$/);
  assert.equal(extensionZipUrl('1.0.1', 'firefox'), url);
  assert.match(extensionZipUrl('1.0.1', 'chrome'), /\/aevra-browser-extension\.zip$/);
});

test('toFirefoxManifest converts MV3 service worker, options_page, permissions, and gecko metadata', () => {
  const converted = toFirefoxManifest({
    manifest_version: 2,
    name: 'Aevra',
    version: '1.0.0',
    background: { service_worker: 'apps/extension/src/service-worker.js', type: 'module' },
    options_page: 'apps/extension/src/options.html',
    permissions: ['tabs', 'debugger', 'storage'],
  });
  assert.equal(converted.manifest_version, 3);
  assert.deepEqual(converted.background, {
    scripts: ['apps/extension/src/service-worker.js'],
    type: 'module',
  });
  assert.deepEqual(converted.options_ui, {
    page: 'apps/extension/src/options.html',
    open_in_tab: true,
  });
  assert.equal('options_page' in converted, false);
  assert.deepEqual(converted.permissions, ['tabs', 'storage']);
  assert.deepEqual(converted.browser_specific_settings, {
    gecko: { id: FIREFOX_GECKO_ID, strict_min_version: FIREFOX_MIN_VERSION },
  });

  const minimal = toFirefoxManifest({ manifest_version: 3, background: {} });
  assert.deepEqual(minimal.background, {});
  assert.equal('options_ui' in minimal, false);
});

test('patchFirefoxRuntimeJs patches only withDebuggerViewport in native-click.js and handles console fallback', () => {
  const nativeClickSample = [
    'function attachTarget(tabId, deadline) {',
    '    return chrome.debugger.attach({ tabId }, "1.3");',
    '}',
    'async function nativeClick(tabId, deadline) {',
    '    const target = await attachTarget(tabId, deadline);',
    '    return target;',
    '}',
    'export async function withDebuggerViewport(tabId, work, isCancelled) {',
    '    const target = await attachTarget(tabId, deadline);',
    '    return await work(() => !isCancelled?.());',
    '}',
  ].join('\n');
  const patchedClick = patchFirefoxRuntimeJs(
    'apps/extension/src/native-click.js',
    nativeClickSample,
    { strict: true },
  );
  const attachIdx = patchedClick.indexOf('function attachTarget');
  const firstIdx = patchedClick.indexOf('async function nativeClick');
  const exportIdx = patchedClick.indexOf('export async function withDebuggerViewport');
  assert.equal(
    patchedClick.slice(attachIdx, firstIdx).includes('BROWSER_NATIVE_INPUT_UNAVAILABLE'),
    true,
  );
  assert.equal(patchedClick.slice(firstIdx, exportIdx).includes('work(() =>'), false);
  assert.equal(patchedClick.slice(exportIdx).includes('!chrome.debugger'), true);
  assert.throws(
    () =>
      patchFirefoxRuntimeJs('apps/extension/src/native-click.js', 'const nope = 1;', {
        strict: true,
      }),
    /did not match/,
  );

  const consoleSample = [
    'if (!frame?.documentId)',
    '    return [];',
    'return consoleLogs.filter((row) => row.tabId === id && row.documentId === frame.documentId);',
  ].join('\n');
  const patchedConsole = patchFirefoxRuntimeJs('apps/extension/src/console-logs.js', consoleSample);
  assert.match(patchedConsole, /const docId = frame\.documentId \?\? `tab-\$\{id\}`/);
  assert.match(patchedConsole, /row\.documentId === docId/);

  const swSample = [
    'if (sender?.tab?.id !== undefined && sender.frameId === 0 && sender.documentId)',
    '  recordConsoleLog(text, level, { tabId: sender.tab.id, documentId: sender.documentId, });',
  ].join('\n');
  const patchedSw = patchFirefoxRuntimeJs('apps/extension/src/service-worker.js', swSample);
  assert.equal(patchedSw.includes('&& sender.documentId'), false);
  assert.match(patchedSw, /sender\.documentId \?\? `tab-\$\{sender\.tab\.id\}`/);

  assert.equal(
    patchFirefoxRuntimeJs('apps/extension/src/other.js', 'const x = 1;'),
    'const x = 1;',
  );
});

test('explainFirefoxInstall prints Firefox about:debugging steps', () => {
  const lines: string[] = [];
  explainFirefoxInstall('/tmp/aevra-extension-firefox', (line) => lines.push(line));
  const joined = lines.join('\n');
  assert.match(joined, /about:debugging#\/runtime\/this-firefox/);
  assert.match(joined, /Load Temporary Add-on/);
  assert.match(joined, /manifest\.json/);
});

test('parseArgs parses extension install --browser chrome|firefox and rejects invalid browsers', () => {
  assert.deepEqual(parseArgs(['extension', 'install', '--browser', 'firefox']), {
    command: 'extension-install',
    browser: 'firefox',
    yes: false,
  });
  assert.deepEqual(parseArgs(['extension', 'install', '--browser=chrome', '--yes']), {
    command: 'extension-install',
    browser: 'chrome',
    yes: true,
  });
  assert.throws(
    () => parseArgs(['extension', 'install', '--browser', 'safari']),
    /--browser must be chrome or firefox/,
  );
});

test('installExtension installs Firefox bundle into aevra-extension-firefox and validates archive prefix', async (t) => {
  const dir = tempDir(t);
  const logs: string[] = [];
  const errors: string[] = [];
  const code = await installExtension({
    version: '1.0.1',
    browser: 'firefox',
    dir,
    yes: true,
    download: async (url) => {
      assert.match(url, /aevra-browser-extension-firefox\.zip$/);
      return buildZip([
        {
          name: `${FIREFOX_EXTENSION_FOLDER}/manifest.json`,
          data: JSON.stringify({ version: '1.0.1' }),
        },
        { name: `${FIREFOX_EXTENSION_FOLDER}/service-worker.js`, data: 'console.log("ok");' },
      ]);
    },
    log: (m) => void logs.push(m),
    error: (m) => void errors.push(m),
  });
  assert.equal(code, 0, errors.join('\n'));
  const dest = path.join(dir, FIREFOX_EXTENSION_FOLDER);
  assert.equal(existsSync(path.join(dest, 'manifest.json')), true);
  assert.match(logs.join('\n'), /about:debugging/);

  const keptCode = await installExtension({
    version: '1.0.1',
    browser: 'firefox',
    dir,
    yes: false,
    download: async () =>
      buildZip([
        {
          name: `${FIREFOX_EXTENSION_FOLDER}/manifest.json`,
          data: JSON.stringify({ version: '1.0.1' }),
        },
      ]),
    log: (m) => void logs.push(m),
    error: (m) => void errors.push(m),
  });
  assert.equal(keptCode, 0);

  const badDir = tempDir(t);
  mkdirSync(path.join(badDir, FIREFOX_EXTENSION_FOLDER), { recursive: true });
  writeFileSync(path.join(badDir, FIREFOX_EXTENSION_FOLDER, 'manifest.json'), '{}');
  const mismatchErrors: string[] = [];
  const badCode = await installExtension({
    version: '1.0.1',
    browser: 'firefox',
    dir: badDir,
    yes: true,
    download: async () =>
      buildZip([
        { name: 'aevra-extension/manifest.json', data: JSON.stringify({ version: '1.0.1' }) },
      ]),
    log: () => undefined,
    error: (m) => void mismatchErrors.push(m),
  });
  assert.equal(badCode, 1);
  assert.match(mismatchErrors.join('\n'), /outside aevra-extension-firefox\//);
  assert.equal(
    readFileSync(path.join(badDir, FIREFOX_EXTENSION_FOLDER, 'manifest.json'), 'utf8'),
    '{}',
  );
});
