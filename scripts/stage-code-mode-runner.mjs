// Deliberately offline: the release operator provides the trusted artifact and
// its independently verified SHA-256. No downloads, PATH lookup, or subprocess.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [path, sha256] = process.argv.slice(2);
assert.ok(
  path && isAbsolute(path) && /^[a-f0-9]{64}$/.test(sha256 ?? ''),
  'Usage: npm run code-mode:stage -- <absolute-runner-file> <trusted-lowercase-sha256>',
);
const input = lstatSync(path);
assert.ok(
  input.isFile() && input.size > 0 && input.size <= 96 * 1024 * 1024,
  'Expected a bounded regular file',
);
const contents = readFileSync(path);
assert.equal(
  createHash('sha256').update(contents).digest('hex'),
  sha256,
  'Incorrect runner digest',
);
const base = fileURLToPath(new URL('../code-mode-bin', import.meta.url));
mkdirSync(base, { recursive: true });
assert.ok(lstatSync(base).isDirectory(), 'Refusing a linked runner directory');
const target = join(base, process.platform + '-' + process.arch);
mkdirSync(target);
const file = process.platform === 'win32' ? 'aevra-code-mode.exe' : 'aevra-code-mode';
writeFileSync(join(target, file), contents, { mode: 0o755, flag: 'wx' });
writeFileSync(join(target, 'manifest.json'), JSON.stringify({ protocol: 1, sha256 }) + '\n', {
  flag: 'wx',
});
console.log(
  'Staged local Code Mode v1 for ' +
    process.platform +
    '-' +
    process.arch +
    '. Verify with npm run test:package -- --require-code-mode.',
);
