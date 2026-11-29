/**
 * Where release extension archives live and what they are called. Imported by
 * the installer, the Firefox helpers and `scripts/build-extension.mjs` (through
 * `dist/`), so the file names the build writes are the ones the installer asks for.
 */
export const RELEASE_DOWNLOAD_BASE =
  'https://github.com/the-long-ride/aevra-browser-use/releases/download';
/** Folder inside the Chromium zip, and the packer's unpacked output folder. */
export const CHROME_EXTENSION_FOLDER = 'aevra-extension';
export const CHROME_EXTENSION_ZIP = 'aevra-browser-extension.zip';
export const FIREFOX_EXTENSION_ZIP = 'aevra-browser-extension-firefox.zip';

export function releaseAssetUrl(version: string, asset: string): string {
  return `${RELEASE_DOWNLOAD_BASE}/v${version}/${asset}`;
}
