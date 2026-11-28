/**
 * Firefox MV3 manifest & runtime compatibility helpers.
 * Converts the canonical Chromium MV3 extension bundle into a Gecko-compatible
 * MV3 package (Firefox 121+) without mutating the verified shared Chromium snapshot.
 */

export type BrowserFlavor = 'chrome' | 'firefox';

export const FIREFOX_GECKO_ID = 'aevra-browser@the-long-ride.dev';
export const FIREFOX_MIN_VERSION = '121.0';
export const FIREFOX_EXTENSION_FOLDER = 'aevra-extension-firefox';

export function firefoxExtensionZipUrl(version: string): string {
  return `https://github.com/the-long-ride/aevra-browser-use/releases/download/v${version}/aevra-browser-extension-firefox.zip`;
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

/**
 * Applies minimal runtime shims to compiled JS files inside the Firefox package:
 * 1. `native-click.js`: Firefox lacks `chrome.debugger`; bypass temporary debugger
 *    viewport attach/detach so `captureVisibleTab` vision snapshots work natively.
 * 2. `console-logs.js` & `service-worker.js`: Firefox does not always populate
 *    Chromium's `documentId`, so fall back cleanly to a per-tab key.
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
  if (fileName.endsWith('/console-logs.js')) {
    const out = source
      .replace(
        /if\s*\(!frame\?\.documentId\)\s*return\s*\[\];/,
        'if (!frame) return [];\n    const docId = frame.documentId ?? `tab-${id}`;',
      )
      .replace('row.documentId === frame.documentId', 'row.documentId === docId');
    if (options.strict && !out.includes('docId')) {
      throw new Error(`Firefox patch pattern did not match ${fileName}`);
    }
    return out;
  }
  if (fileName.endsWith('/service-worker.js')) {
    const out = source
      .replace(
        'sender?.tab?.id !== undefined && sender.frameId === 0 && sender.documentId',
        'sender?.tab?.id !== undefined && sender.frameId === 0',
      )
      .replace(
        'documentId: sender.documentId,',
        'documentId: sender.documentId ?? `tab-${sender.tab.id}`,',
      );
    if (options.strict && out.includes('&& sender.documentId')) {
      throw new Error(`Firefox patch pattern did not match ${fileName}`);
    }
    return out;
  }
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
}
