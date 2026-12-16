import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import { createHash } from 'node:crypto';
import {
  artifactName,
  assembleRunners,
  PLATFORMS,
  readPin,
  stageArtifactInput,
  verifyPlatformSet,
} from './lib/code-mode-release.mjs';

const ci = readFileSync('.github/workflows/ci.yml', 'utf8').replaceAll('\r\n', '\n');
const release = readFileSync('.github/workflows/release.yml', 'utf8').replaceAll('\r\n', '\n');

test('CI builds pushes/PRs/manual runs and releases test/package the resolved tag SHA', () => {
  for (const trigger of ['push', 'pull_request', 'workflow_dispatch', 'workflow_call'])
    assert.match(ci, new RegExp(`^  ${trigger}:`, 'm'));
  assert.match(release, /workflow_dispatch:/);
  assert.match(release, /v\*\.\*\.\*/);
  assert.match(release, /release-sha:.*steps\.target\.outputs\.release-sha/);
  assert.match(release, /uses: \.\/\.github\/workflows\/ci.yml/);
  assert.match(release, /ref:.*needs\.resolve\.outputs\.release-sha/);
  assert.match(release, /needs:.*(?:resolve|ci)/);
  assert.match(release, /node scripts\/release-target.mjs/);
  assert.match(release, /  ci:\n    needs: resolve/);
  assert.match(release, /needs: \[resolve, ci\]/);
  if (release.includes('  publish:')) assert.match(release, /needs: \[resolve, package\]/);
  for (const step of ci.matchAll(/uses: actions\/checkout@v6\s+with:([\s\S]*?)(?=\n\s+- |$)/g))
    assert.match(step[1], /ref:.*inputs\.ref \|\| github\.sha/);
  assert.doesNotMatch(release, /pull_request_target/);
  for (const text of [ci, release]) {
    for (const use of text.matchAll(/uses:\s+(actions\/[^\s]+)@(\S+)/g))
      assert.equal(use[2], 'v6', use[1]);
    for (const version of text.matchAll(/node-version:\s*['"]?([^'"\s]+)/g))
      assert.equal(version[1], '24');
  }
  assert.equal(readFileSync('.node-version', 'utf8').trim(), '24');
});

test('extension packaging uses the standalone locked Chrome declarations, not vendor installs', () => {
  const builder = readFileSync('scripts/build-extension.mjs', 'utf8');
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  assert.equal(pkg.devDependencies['@types/chrome'], '0.0.268');
  assert.equal(lock.packages['node_modules/@types/chrome'].version, '0.0.268');
  assert.equal(lock.packages['node_modules/@types/chrome'].dev, true);
  assert.match(builder, /typeRoots = join\(root, 'node_modules', '@types'\)/);
  assert.match(builder, /'--type-roots',\s+typeRoots/);
  assert.doesNotMatch(builder, /npmCli|join\(aevra, 'node_modules/);
});

test('release target validates an existing versioned tag and emits its exact commit', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aevra-release-'));
  t.after(() => {
    assert.ok(resolve(dir).startsWith(join(resolve(tmpdir()), 'aevra-release-')));
    rmSync(dir, { recursive: true, force: true });
  });
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Release fixture');
  git('add', 'package.json');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  git('tag', 'v1.0.0');
  const script = resolve('scripts/release-target.mjs');
  const output = join(dir, 'outputs');
  const run = (tag, args = [], extra = {}) =>
    spawnSync(process.execPath, [script, tag, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, RELEASE_TAG: tag, GITHUB_OUTPUT: output, ...extra },
    });
  const valid = run('v1.0.0');
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(readFileSync(output, 'utf8'), new RegExp(`release-sha=${git('rev-parse', 'HEAD')}`));
  assert.match(readFileSync(output, 'utf8'), /release-tag=v1.0.0/);
  const base = git('rev-parse', 'HEAD');
  const releaseEvent = { GITHUB_REF: 'refs/tags/v1.0.0', GITHUB_SHA: base, RELEASE_SHA: base };
  const provenance = ['--github-event'];
  assert.equal(run('v1.0.0', provenance, releaseEvent).status, 0);
  assert.match(
    run('v1.0.0', provenance, { ...releaseEvent, GITHUB_REF: 'refs/heads/main' }).stderr,
    /exact selected tag/,
  );
  assert.match(
    run('v1.0.0', provenance, { ...releaseEvent, GITHUB_SHA: 'a'.repeat(40) }).stderr,
    /exact selected tag/,
  );

  git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'other fixture commit');
  const different = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach', base);
  const origin = join(dir, 'remote.git');
  git('clone', '--bare', dir, origin);
  git('remote', 'add', 'origin', origin);
  const remoteCheck = [...provenance, '--check-remote'];
  assert.equal(run('v1.0.0', remoteCheck, releaseEvent).status, 0);
  assert.match(
    run('v1.0.0', remoteCheck, { ...releaseEvent, RELEASE_SHA: different }).stderr,
    /passed release checks/,
  );
  git('--git-dir', origin, 'update-ref', 'refs/tags/v1.0.0', different);
  assert.match(run('v1.0.0', remoteCheck, releaseEvent).stderr, /no longer points/);
  for (const tag of ['main', 'v1.0.0;echo unsafe', 'v1.0.1'])
    assert.notEqual(run(tag).status, 0, tag);
  git('tag', 'v2.0.0');
  assert.notEqual(run('v2.0.0').status, 0);
  // Desktop uses workspace metadata and permits a prerelease of the same base version.
  rmSync(join(dir, 'package.json'));
  writeFileSync(join(dir, 'Cargo.toml'), '[workspace.package]\nversion = "1.0.0"\n');
  assert.notEqual(run('v1.0.0-rc.2').status, 0, 'refuse a missing tag with matching Cargo version');
  git('tag', 'v1.0.0-rc.1');
  assert.equal(run('v1.0.0-rc.1').status, 0);
  git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'another commit');
  assert.notEqual(run('v1.0.0-rc.1').status, 0, 'refuse a checkout different from the tag SHA');
});

test('CI and release workflows ship both Chromium and Firefox extension archives', () => {
  for (const text of [ci, release]) {
    assert.match(text, /build\/aevra-browser-extension\.zip/);
    assert.match(text, /build\/aevra-browser-extension\.zip\.sha256/);
    assert.match(text, /build\/aevra-browser-extension-firefox\.zip/);
    assert.match(text, /build\/aevra-browser-extension-firefox\.zip\.sha256/);
  }
});

test('only the release graph may publish fully verified platform artifacts', () => {
  const expected = {
    'linux-x64': 'ubuntu-24.04',
    'darwin-arm64': 'macos-15',
    'win32-x64': 'windows-2025',
  };
  for (const [arch, os] of Object.entries(expected))
    assert.match(ci, new RegExp('os: ' + os + '\\s+platform: ' + arch));
  assert.match(ci, /AEVRA_RELEASE_PLATFORM:/);
  assert.match(ci, /persist-credentials: false/);
  assert.match(ci, /permissions:\s+contents: read/);
  assert.doesNotMatch(
    ci,
    /pull_request_target|id-token: write|contents: write|NPM_TOKEN|npm publish/,
  );
  assert.match(ci, /AEVRA_REQUIRE_CODE_MODE_TESTS: ['"]1['"]/);
  assert.match(ci, /test:package -- --require-code-mode/);
  assert.match(ci, /name: Upload the validated sandbox[^\n]*\s+if: inputs\.ref != ''/);
  assert.match(
    release,
    /package:[\s\S]*?needs: \[resolve, ci\][\s\S]*?permissions:\s+contents: read/,
  );
  assert.match(release, /publish:[\s\S]*?needs: \[resolve, package\]/);
  assert.match(
    release,
    /test:package -- --require-code-mode --all-code-mode-runners --release-tarball/,
  );
  assert.match(
    release,
    /github.ref == format\('refs\/tags\/\{0\}', needs.resolve.outputs.release-tag\) && github.sha == needs.resolve.outputs.release-sha/,
  );
  assert.match(release, /release-target.mjs --github-event --check-remote\s+npm publish/);
  assert.match(release, /sha256sum --strict --check build\/release-sha256sums/);
  assert.match(release, /npm publish build\/npm-release\/\*\.tgz --provenance/);
});

test('release sandbox inputs must pin a full source revision and comprise three exact artifact digests', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'browser-code-mode-release-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const revision = 'b'.repeat(40);
  const source = join(root, 'artifact-inputs');
  const pin = join(root, 'pin.json');
  writeFileSync(pin, JSON.stringify({ revision: 'refs/heads/main', rust: '1.96.0' }));
  assert.throws(() => readPin(pin), /reviewed Core commit/);
  writeFileSync(pin, JSON.stringify({ revision, rust: 'stable' }));
  assert.throws(() => readPin(pin), /exact Rust/);
  writeFileSync(pin, JSON.stringify({ revision, rust: '1.96.0' }));
  assert.equal(readPin(pin).revision, revision);
  mkdirSync(source);
  const digests = [];
  for (const platform of PLATFORMS) {
    const runner = join(root, platform);
    mkdirSync(runner);
    const name = platform.startsWith('win32') ? 'aevra-code-mode.exe' : 'aevra-code-mode';
    const binary = join(runner, name);
    const payload = 'INERT, never executable fixture data for ' + platform;
    const sha256 = createHash('sha256').update(payload).digest('hex');
    digests.push(sha256);
    writeFileSync(binary, payload);
    writeFileSync(join(runner, 'manifest.json'), JSON.stringify({ protocol: 1, sha256 }));
    const artifact = join(source, artifactName(platform));
    stageArtifactInput(artifact, platform, runner, revision);
    if (process.platform !== 'win32') chmodSync(join(artifact, platform, name), 0o644);
  }
  const destination = join(root, 'output');
  assert.throws(() => assembleRunners(source, destination, 'c'.repeat(40)), /revision mismatch/);
  assembleRunners(source, destination, revision);
  assert.deepEqual(verifyPlatformSet(destination), digests);
  const linux = join(source, artifactName('linux-x64'), 'linux-x64', 'aevra-code-mode');
  writeFileSync(linux, 'different inert bytes');
  assert.throws(
    () => assembleRunners(source, join(root, 'invalid'), revision),
    /checksum mismatch/,
  );
});
