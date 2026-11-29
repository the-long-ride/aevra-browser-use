/**
 * Firefox MV3 manifest & runtime compatibility helpers.
 * Converts the canonical Chromium MV3 extension bundle into a Gecko-compatible
 * MV3 package (Firefox 121+) without mutating the verified shared Chromium snapshot.
 */

import { FIREFOX_EXTENSION_ZIP, releaseAssetUrl } from './release.js';

export type BrowserFlavor = 'chrome' | 'firefox';

export const FIREFOX_GECKO_ID = 'aevra-browser@the-long-ride.dev';
export const FIREFOX_MIN_VERSION = '121.0';
export const FIREFOX_EXTENSION_FOLDER = 'aevra-extension-firefox';

export function firefoxExtensionZipUrl(version: string): string {
  return releaseAssetUrl(version, FIREFOX_EXTENSION_ZIP);
}

/**
 * Rewrites a Chromium MV3 manifest into a Firefox MV3 manifest:
 * - Replaces `background.service_worker` with `background.scripts` (ESM module).
 * - Replaces `options_page` with `options_ui` (`open_in_tab: true`).
 * - Strips Chromium-only `debugger` permission.
 * - Adds `browser_specific_settings.gecko` id + min version.
 */
export function toFirefoxManifest(
  chromeManifest: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...chromeManifest, manifest_version: 3 };
  const bg = chromeManifest.background as { service_worker?: string; type?: string } | undefined;
  if (bg?.service_worker) {
    out.background = {
      scripts: [bg.service_worker],
      ...(bg.type ? { type: bg.type } : {}),
    };
  }
  if (typeof chromeManifest.options_page === 'string') {
    out.options_ui = { page: chromeManifest.options_page, open_in_tab: true };
    delete out.options_page;
  }
  if (Array.isArray(chromeManifest.permissions)) {
    out.permissions = chromeManifest.permissions.filter((perm) => perm !== 'debugger');
  }
  out.browser_specific_settings = {
    gecko: {
      id: FIREFOX_GECKO_ID,
      strict_min_version: FIREFOX_MIN_VERSION,
    },
  };
  return out;
}

type Rule = readonly [label: string, pattern: RegExp | string, replacement: string];

/** Applies each rule once; in strict mode a rule that finds nothing is an error. */
function applyRules(
  fileName: string,
  source: string,
  rules: readonly Rule[],
  options: { strict?: boolean },
): string {
  let out = source;
  for (const [label, pattern, replacement] of rules) {
    const next = out.replace(pattern, () => replacement);
    if (options.strict && next === out) {
      throw new Error(`Firefox patch pattern did not match ${fileName} (${label})`);
    }
    out = next;
  }
  return out;
}

/**
 * Chromium keys console logs by `documentId`, which is unique to one page load.
 * Firefox does not always supply it, and a per-tab key would let `browser_logs`
 * return what an earlier page on another host wrote. Without a documentId this
 * keeps only entries recorded for the page origin the top frame has now, and
 * fails closed (no logs) when either origin is missing or the opaque "null".
 */
function patchConsoleLogs(fileName: string, source: string, options: { strict?: boolean }): string {
  return applyRules(
    fileName,
    source,
    [
      [
        'record guard',
        /if\s*\(!source\?\.documentId\s*\|\|\s*!Number\.isInteger\(source\.tabId\)\)/,
        'if (!(source?.documentId || source?.origin) || !Number.isInteger(source.tabId))',
      ],
      [
        'page origin probe',
        /func:\s*\(\)\s*=>\s*undefined,/,
        'func: () => globalThis.location?.origin,',
      ],
      [
        'document guard',
        /if\s*\(!frame\?\.documentId\)\s*return\s*\[\];/,
        'if (!frame) return [];\n' +
          '    const docId = frame.documentId;\n' +
          '    const pageOrigin = typeof frame.result === "string" ? frame.result : "";\n' +
          '    if (!docId && (!pageOrigin || pageOrigin === "null")) return [];',
      ],
      [
        'row filter',
        /row\.documentId === frame\.documentId/,
        '(docId ? row.documentId === docId : row.origin === pageOrigin)',
      ],
    ],
    options,
  );
}

/**
 * Records the sender page's origin with each console entry (taken from the
 * browser-supplied `sender.url`, never from the page's own message), and keeps
 * the per-tab clear on navigation that Aevra's service worker already has.
 */
function patchServiceWorker(fileName: string, source: string, options: { strict?: boolean }) {
  const out = applyRules(
    fileName,
    source,
    [
      [
        'sender guard',
        'sender?.tab?.id !== undefined && sender.frameId === 0 && sender.documentId',
        'sender?.tab?.id !== undefined && sender.frameId === 0',
      ],
      [
        'sender origin',
        /documentId: sender\.documentId,/,
        'documentId: sender.documentId,\n' +
          '                    origin: (() => {\n' +
          '                        try {\n' +
          '                            return new URL(sender.url).origin;\n' +
          '                        } catch {\n' +
          '                            return undefined;\n' +
          '                        }\n' +
          '                    })(),',
      ],
    ],
    options,
  );
  if (
    options.strict &&
    !/changeInfo\.status === 'loading'[\s\S]{0,80}clearConsoleLogs\(tabId\)/.test(out)
  ) {
    throw new Error(`Firefox patch pattern did not match ${fileName} (clear on navigation)`);
  }
  return out;
}

/**
 * Applies minimal runtime shims to compiled JS files inside the Firefox package:
 * 1. `native-click.js`: Firefox lacks `chrome.debugger`; bypass temporary debugger
 *    viewport attach/detach so `captureVisibleTab` vision snapshots work natively.
 * 2. `console-logs.js` & `service-worker.js`: Firefox does not always populate
 *    Chromium's `documentId`, so console logs fall back to the page origin and
 *    fail closed (see `patchConsoleLogs`).
 */
export function patchFirefoxRuntimeJs(
  fileName: string,
  source: string,
  options: { strict?: boolean } = {},
): string {
  if (fileName.endsWith('/native-click.js')) {
    const out = source
      .replace(
        /(function attachTarget\(tabId, deadline\)\s*\{)/,
        '$1\n    if (typeof chrome === "undefined" || !chrome.debugger) {\n' +
          '        throw inputError("BROWSER_NATIVE_INPUT_UNAVAILABLE", tabId);\n' +
          '    }',
      )
      .replace(
        /(export async function withDebuggerViewport[\s\S]*?)(const target = await attachTarget\(tabId, deadline\);)/,
        '$1if (typeof chrome === "undefined" || !chrome.debugger) {\n' +
          '        return await work(() => !isCancelled?.());\n' +
          '    }\n' +
          '    $2',
      );
    if (
      options.strict &&
      (!out.includes('BROWSER_NATIVE_INPUT_UNAVAILABLE') || !out.includes('!chrome.debugger'))
    ) {
      throw new Error(`Firefox patch pattern did not match ${fileName}`);
    }
    return out;
  }
  if (fileName.endsWith('/console-logs.js')) return patchConsoleLogs(fileName, source, options);
  if (fileName.endsWith('/service-worker.js')) return patchServiceWorker(fileName, source, options);
  return source;
}

export function explainFirefoxInstall(destination: string, log: (message: string) => void): void {
  log('');
  log('Load it into Firefox (121+):');
  log('  1. Open about:debugging#/runtime/this-firefox');
  log('  2. Click "Load Temporary Add-on..."');
  log(`  3. Select ${destination}/manifest.json`);
  log('');
  log('For persistent unsigned installs, use Firefox Developer Edition or Nightly');
  log('with xpinstall.signatures.required=false, or load via web-ext / about:debugging.');
  log('');
  log('Then run `aevra-browser pair` and enter the code in the extension popup.');
  log('');
  // The release zip nests everything in aevra-extension-firefox/, which is the
  // layout `extension install` expects: do not point Firefox at the zip itself.
  log(`The release zip (${FIREFOX_EXTENSION_ZIP}) is for \`aevra-browser extension install\`,`);
  log(`or unzip it and load ${FIREFOX_EXTENSION_FOLDER}/manifest.json yourself.`);
}
