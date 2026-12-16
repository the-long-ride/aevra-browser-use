import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const CORE_REPOSITORY = 'https://github.com/the-long-ride/aevra.git';
export const PLATFORMS = ['linux-x64', 'darwin-arm64', 'win32-x64'];
const MARKER = 'core-revision.txt';
const runtimeName = (platform) =>
  platform === 'win32-x64' ? 'aevra-code-mode.exe' : 'aevra-code-mode';

export function readPin(path = join(PACKAGE_ROOT, 'scripts/code-mode-core-pin.json')) {
  const pin = JSON.parse(readFileSync(path, 'utf8'));
  assert.match(pin.revision, /^(?!0+$)[a-f0-9]{40}$/, 'Set an exact reviewed Core commit SHA');
  assert.match(pin.rust, /^\d+\.\d+\.\d+$/, 'Use an exact Rust toolchain version');
  return pin;
}

export function artifactName(platform) {
  assert.ok(PLATFORMS.includes(platform), 'No Code Mode release for ' + platform);
  return 'browser-code-mode-' + platform;
}

export function readRunner(directory, platform) {
  artifactName(platform);
  assert.ok(lstatSync(directory).isDirectory(), 'Expected a regular Code Mode directory');
  const name = runtimeName(platform);
  assert.deepEqual(readdirSync(directory).sort(), [name, 'manifest.json'].sort());
  const file = join(directory, name);
  const manifest = join(directory, 'manifest.json');
  const binary = lstatSync(file);
  const info = lstatSync(manifest);
  assert.ok(
    binary.isFile() &&
      binary.size > 0 &&
      binary.size <= 96 * 1024 * 1024 &&
      info.isFile() &&
      info.size <= 1_024,
    'Invalid Code Mode artifact files for ' + platform,
  );
  const record = JSON.parse(readFileSync(manifest, 'utf8'));
  const data = readFileSync(file);
  const sha256 = createHash('sha256').update(data).digest('hex');
  assert.deepEqual(record, { protocol: 1, sha256 }, 'Code Mode checksum mismatch for ' + platform);
  return { name, data, sha256 };
}

export function stageArtifactInput(output, platform, source, revision) {
  mkdirSync(output);
  const runner = readRunner(source, platform);
  writeRunner(output, platform, runner);
  writeFileSync(join(output, MARKER), revision + '\n', { flag: 'wx' });
}

function writeRunner(root, platform, runner) {
  const output = join(root, platform);
  mkdirSync(output);
  const path = join(output, runner.name);
  writeFileSync(path, runner.data, { mode: 0o755, flag: 'wx' });
  chmodSync(path, 0o755);
  writeFileSync(
    join(output, 'manifest.json'),
    JSON.stringify({ protocol: 1, sha256: runner.sha256 }) + '\n',
    { flag: 'wx' },
  );
}

// Release reads exact artifacts from its own reusable CI jobs, no downloads from
// unrelated runs, arbitrary paths in manifests, or persisted credentials.
export function assembleRunners(downloaded, destination, revision) {
  const expected = PLATFORMS.map(artifactName).sort();
  assert.deepEqual(readdirSync(downloaded).sort(), expected, 'Expected exactly three CI artifacts');
  for (const platform of PLATFORMS) {
    const source = join(downloaded, artifactName(platform));
    assert.ok(lstatSync(source).isDirectory(), 'Expected a regular artifact directory');
    assert.deepEqual(readdirSync(source).sort(), [MARKER, platform].sort());
    const marker = join(source, MARKER);
    const metadata = lstatSync(marker);
    assert.ok(metadata.isFile() && metadata.size === 41);
    assert.equal(readFileSync(marker, 'utf8'), revision + '\n', 'Artifact Core revision mismatch');
    readRunner(join(source, platform), platform);
  }
  mkdirSync(destination);
  for (const platform of PLATFORMS) {
    const runner = readRunner(join(downloaded, artifactName(platform), platform), platform);
    writeRunner(destination, platform, runner);
  }
}

export function verifyPlatformSet(root) {
  assert.deepEqual(readdirSync(root).sort(), [...PLATFORMS].sort());
  return PLATFORMS.map((platform) => readRunner(join(root, platform), platform).sha256);
}
