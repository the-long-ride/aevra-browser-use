import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { storeZip } from '../shared/aevra/scripts/lib/zip.mjs';

// Builds the verified shared aevra extension snapshot (with the standalone Code Mode adapter)
// using aevra’s packer and copies the zip to build/<CHROME_EXTENSION_ZIP>. File and
// folder names come from src/extension/release.ts, shared with the installer.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const aevra = join(root, 'vendor', 'aevra');
const shared = join(root, 'shared', 'aevra');
assert.ok(
  existsSync(join(aevra, 'package.json')),
  'vendor/aevra is missing: run `git submodule update --init`',
);

// npm is invoked through its own entry point under this Node, so no shell or
// .cmd shim is involved.
const npmCli = [
  join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  resolve(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  process.env.npm_execpath,
].find((candidate) => candidate && existsSync(candidate) && candidate.endsWith('npm-cli.js'));
assert.ok(npmCli, 'Cannot locate npm-cli.js');

function run(args) {
  const result = spawnSync(process.execPath, args, {
    cwd: aevra,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// The packer needs TypeScript and @types/chrome. Install scripts stay off so
// nothing from the dependency tree runs. Only install if not already present.
if (!existsSync(join(aevra, 'node_modules', '@types', 'chrome'))) {
  run([npmCli, 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error']);
}
const sharedManifest = JSON.parse(readFileSync(join(root, 'shared/aevra-source.json'), 'utf8'));
// The snapshot must say which root release it came from (scripts/export-browser-shared.mjs).
assert.match(
  String(sharedManifest.rootVersion),
  /^\d+\.\d+\.\d+/,
  'shared/aevra-source.json has no rootVersion',
);
assert.ok(sharedManifest.rootCommit, 'shared/aevra-source.json has no rootCommit');
for (const [file, expected] of Object.entries(sharedManifest.files)) {
  const actual = createHash('sha256')
    .update(readFileSync(join(shared, file)))
    .digest('hex');
  assert.equal(actual, expected, `Shared source hash mismatch: ${file}`);
}
const packed = spawnSync(
  process.execPath,
  [
    join(shared, 'scripts/pack-extension.mjs'),
    '--typescript',
    join(root, 'node_modules/typescript/bin/tsc'),
    '--type-roots',
    join(aevra, 'node_modules/@types'),
  ],
  { cwd: shared, stdio: 'inherit', windowsHide: true },
);
assert.equal(packed.status, 0, 'Shared extension packaging failed');

// Always compile src/ first: a stale dist/ would package yesterday's patch rules.
const compiled = spawnSync(process.execPath, [join(root, 'scripts/build.mjs')], {
  cwd: root,
  stdio: 'inherit',
  windowsHide: true,
});
assert.equal(compiled.status, 0, 'Compiling src/ failed');
const { FIREFOX_EXTENSION_FOLDER, patchFirefoxRuntimeJs, toFirefoxManifest } = await import(
  new URL('../dist/src/extension/firefox.js', import.meta.url).href
);
const { CHROME_EXTENSION_FOLDER, CHROME_EXTENSION_ZIP, FIREFOX_EXTENSION_ZIP } = await import(
  new URL('../dist/src/extension/release.js', import.meta.url).href
);

const built = join(shared, 'apps', 'extension', 'build', `${CHROME_EXTENSION_FOLDER}.zip`);
assert.ok(existsSync(built), `the packer did not produce ${built}`);
const outDir = join(root, 'build');
mkdirSync(outDir, { recursive: true });
const zip = join(outDir, CHROME_EXTENSION_ZIP);
copyFileSync(built, zip);
const digest = createHash('sha256').update(readFileSync(zip)).digest('hex');
writeFileSync(`${zip}.sha256`, `${digest}  ${CHROME_EXTENSION_ZIP}\n`);
console.log(`[build-extension] ${zip}`);
console.log(`[build-extension] sha256 ${digest}`);

function collectTree(dir, prefix = '') {
  const entries = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) entries.push(...collectTree(full, rel));
    else entries.push({ name: rel, data: readFileSync(full) });
  }
  return entries;
}

const unpackedDir = join(shared, 'apps', 'extension', 'build', CHROME_EXTENSION_FOLDER);
assert.ok(existsSync(unpackedDir), `the packer did not produce ${unpackedDir}`);
const firefoxEntries = collectTree(unpackedDir).map((entry) => {
  if (entry.name === 'manifest.json') {
    const rewritten = toFirefoxManifest(JSON.parse(entry.data.toString('utf8')));
    return {
      name: `${FIREFOX_EXTENSION_FOLDER}/manifest.json`,
      data: Buffer.from(`${JSON.stringify(rewritten, null, 2)}\n`, 'utf8'),
    };
  }
  if (entry.name.endsWith('.js')) {
    const patched = patchFirefoxRuntimeJs(entry.name, entry.data.toString('utf8'), {
      strict: true,
    });
    return {
      name: `${FIREFOX_EXTENSION_FOLDER}/${entry.name}`,
      data: Buffer.from(patched, 'utf8'),
    };
  }
  return { name: `${FIREFOX_EXTENSION_FOLDER}/${entry.name}`, data: entry.data };
});
const firefoxZip = join(outDir, FIREFOX_EXTENSION_ZIP);
writeFileSync(firefoxZip, storeZip(firefoxEntries));
const firefoxDigest = createHash('sha256').update(readFileSync(firefoxZip)).digest('hex');
writeFileSync(`${firefoxZip}.sha256`, `${firefoxDigest}  ${FIREFOX_EXTENSION_ZIP}\n`);
console.log(`[build-extension] ${firefoxZip}`);
console.log(`[build-extension] sha256 ${firefoxDigest}`);
