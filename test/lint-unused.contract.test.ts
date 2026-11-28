import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('tsconfig.typecheck.json and npm lint enforce zero unused locals/parameters', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.equal(typeof pkg.scripts['lint:unused'], 'string');
  assert.match(pkg.scripts['lint:unused'] ?? '', /scripts\/lint-unused\.mjs/);
  assert.match(pkg.scripts.lint ?? '', /lint:unused/);
  assert.ok(readFileSync('scripts/lint-unused.mjs', 'utf8').includes('Unreferenced src files'));

  const typecheck = JSON.parse(readFileSync('tsconfig.typecheck.json', 'utf8')) as {
    compilerOptions: Record<string, unknown>;
  };
  assert.equal(typecheck.compilerOptions.noUnusedLocals, true);
  assert.equal(typecheck.compilerOptions.noUnusedParameters, true);
});

test('strict unused compiler flags reject unused locals/parameters and accept clean code', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aevra-browser-unused-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tsc = path.resolve('node_modules/typescript/bin/tsc');

  writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        noEmit: true,
        strict: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        types: [],
        skipLibCheck: true,
      },
      include: ['*.ts'],
    }),
  );

  writeFileSync(
    path.join(dir, 'sample.ts'),
    'export function greet(name: string, unusedParam: number): string {\n' +
      '  const unusedLocal = 42;\n' +
      '  return `hi ${name}`;\n' +
      '}\n',
  );

  let failed = false;
  try {
    execFileSync(process.execPath, [tsc, '-p', dir], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    failed = true;
    const stdout = String((error as { stdout?: string }).stdout ?? '');
    assert.match(stdout, /TS6133/);
  }
  assert.equal(failed, true, 'tsc must reject unused locals and parameters');

  writeFileSync(
    path.join(dir, 'sample.ts'),
    'export function greet(name: string): string {\n  return `hi ${name}`;\n}\n',
  );
  execFileSync(process.execPath, [tsc, '-p', dir], { encoding: 'utf8', stdio: 'pipe' });
});
