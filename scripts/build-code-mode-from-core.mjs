import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  artifactName,
  CORE_REPOSITORY,
  PACKAGE_ROOT,
  readPin,
  readRunner,
  stageArtifactInput,
} from './lib/code-mode-release.mjs';

const platform = process.platform + '-' + process.arch;
artifactName(platform);
if (process.env.AEVRA_RELEASE_PLATFORM)
  assert.equal(
    platform,
    process.env.AEVRA_RELEASE_PLATFORM,
    'Runner architecture does not match its release job',
  );
const pin = readPin();
const checkout = mkdtempSync(join(tmpdir(), 'browser-code-mode-core-'));
function run(command, args, cwd = checkout, env = process.env, capture = false) {
  const child = spawnSync(command, args, {
    cwd,
    env,
    shell: false,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    windowsHide: true,
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, command + ' failed');
  return child.stdout?.trim();
}
try {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    RUSTUP_TOOLCHAIN: pin.rust,
    CARGO_BUILD_JOBS: '1',
  };
  run('git', ['init', '-q'], checkout, env);
  run('git', ['fetch', '--quiet', '--depth=1', CORE_REPOSITORY, pin.revision], checkout, env);
  run('git', ['checkout', '-q', '--detach', 'FETCH_HEAD'], checkout, env);
  assert.equal(run('git', ['rev-parse', 'HEAD'], checkout, env, true), pin.revision);
  run('rustup', [
    'toolchain',
    'install',
    pin.rust,
    '--profile',
    'minimal',
    '--target',
    'wasm32-wasip1',
  ]);
  run(process.execPath, ['scripts/build-code-mode.mjs'], checkout, env);
  const source = join(checkout, 'code-mode-bin', platform);
  const { name, sha256 } = readRunner(source, platform);
  run(
    process.execPath,
    ['scripts/stage-code-mode-runner.mjs', join(source, name), sha256],
    PACKAGE_ROOT,
  );
  mkdirSync(join(PACKAGE_ROOT, 'build'), { recursive: true });
  stageArtifactInput(
    join(PACKAGE_ROOT, 'build', 'release-code-mode-artifact'),
    platform,
    source,
    pin.revision,
  );
} finally {
  rmSync(checkout, { recursive: true, force: true });
}
