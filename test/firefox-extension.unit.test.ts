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
import {
  CHROME_EXTENSION_ZIP,
  FIREFOX_EXTENSION_ZIP,
  RELEASE_DOWNLOAD_BASE,
} from '../src/extension/release.js';
import { buildZip } from './helpers/zip.js';

// Tests run from .test-dist/test, two levels below the repository root.
const repoRoot = path.join(import.meta.dirname, '..', '..');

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

test('patchFirefoxRuntimeJs patches only withDebuggerViewport in native-click.js', () => {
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

test('explainFirefoxInstall says what the nested release zip is for', () => {
  const lines: string[] = [];
  explainFirefoxInstall('/tmp/aevra-extension-firefox', (line) => lines.push(line));
  const joined = lines.join('\n');
  assert.match(joined, /aevra-browser-extension-firefox\.zip/);
  assert.match(joined, /aevra-browser extension install/);
  assert.match(joined, /aevra-extension-firefox\/manifest\.json/);
  assert.match(readFileSync(path.join(repoRoot, 'README.md'), 'utf8'), /nests that folder/);
});

test('release names and the download base have a single source', () => {
  assert.equal(
    firefoxExtensionZipUrl('2.3.4'),
    `${RELEASE_DOWNLOAD_BASE}/v2.3.4/${FIREFOX_EXTENSION_ZIP}`,
  );
  assert.equal(
    extensionZipUrl('2.3.4', 'chrome'),
    `${RELEASE_DOWNLOAD_BASE}/v2.3.4/${CHROME_EXTENSION_ZIP}`,
  );
  for (const file of ['src/extension/firefox.ts', 'src/extension/install.ts']) {
    const text = readFileSync(path.join(repoRoot, file), 'utf8');
    assert.equal(text.includes('github.com'), false, `${file} repeats the release URL`);
    assert.equal(/aevra-browser-extension/.test(text.replace(/\/\/.*$/gm, '')), false, file);
  }
});

test('the extension build script takes names from release.ts and always compiles first', () => {
  const script = readFileSync(path.join(repoRoot, 'scripts/build-extension.mjs'), 'utf8');
  for (const literal of [
    "'aevra-browser-extension.zip'",
    "'aevra-browser-extension-firefox.zip'",
    "'aevra-extension'",
    'aevra-browser-extension.zip\n',
    'aevra-browser-extension-firefox.zip\n',
  ]) {
    assert.equal(script.includes(literal), false, `build-extension.mjs hard-codes ${literal}`);
  }
  assert.match(script, /dist\/src\/extension\/release\.js/);
  // No "only build when firefox.js is missing" shortcut: a stale dist/ must never be packaged.
  assert.equal(/existsSync\(firefoxMod\)|firefoxMod/.test(script), false);
  const compile = script.indexOf("scripts/build.mjs'");
  assert.ok(compile > 0, 'the script compiles src/');
  assert.ok(compile < script.indexOf("dist/src/extension/firefox.js'"), 'compile precedes import');
});
