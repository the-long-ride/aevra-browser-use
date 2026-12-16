import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installedExecutor } from '../src/mcp/code-mode-package.js';

test('only a packaged executable with protocol 1 and a matching digest is selectable', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aevra-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(installedExecutor(root), undefined);
  const folder = join(root, 'code-mode-bin', process.platform + '-' + process.arch);
  mkdirSync(folder, { recursive: true });
  const command = join(
    folder,
    process.platform === 'win32' ? 'aevra-code-mode.exe' : 'aevra-code-mode',
  );
  const manifest = join(folder, 'manifest.json');
  const payload = 'test fixture, never executed';
  const sha256 = createHash('sha256').update(payload).digest('hex');
  writeFileSync(command, payload, { mode: 0o755 });
  for (const entry of [
    '{',
    JSON.stringify({ protocol: 2, sha256 }),
    JSON.stringify({ protocol: 1, sha256: '0'.repeat(64) }),
  ]) {
    writeFileSync(manifest, entry);
    assert.equal(installedExecutor(root), undefined);
  }
  writeFileSync(manifest, JSON.stringify({ protocol: 1, sha256 }));
  const launch = installedExecutor(root)!;
  assert.equal(typeof launch, 'function');
  writeFileSync(command, 'different bytes');
  await assert.rejects(
    launch({ code: 'return 1;', methods: ['read_tab'], call: async () => null }),
    /runner changed/,
  );
  assert.equal(installedExecutor(root), undefined);
  const replacement = createHash('sha256').update('different bytes').digest('hex');
  writeFileSync(manifest, JSON.stringify({ protocol: 1, sha256: replacement }));
  await assert.rejects(
    launch({ code: 'return 1;', methods: ['read_tab'], call: async () => null }),
    /runner changed/,
  );
});
