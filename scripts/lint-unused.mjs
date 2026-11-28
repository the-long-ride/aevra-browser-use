import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const ENTRY_FILES = new Set(['src/cli.ts', 'src/index.ts']);

function walk(dir, ext) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, ext));
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

// 1. Strict TypeScript unused locals/parameters across src and test.
execFileSync(
  process.execPath,
  [resolve('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.typecheck.json'],
  { stdio: 'inherit' },
);

// 2. Verify every .mjs script in scripts/ parses cleanly.
for (const file of walk('scripts', '.mjs')) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

// 3. Ensure every non-entry file in src/ is imported by at least one file in src/, test/, or scripts/.
const srcFiles = walk('src', '.ts').map((f) => relative(process.cwd(), f).replaceAll('\\', '/'));
const consumers = [...walk('src', '.ts'), ...walk('test', '.ts'), ...walk('scripts', '.mjs')];
const referenced = new Set();
for (const file of consumers) {
  const dir = dirname(file);
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(/['"](\.[^'"]+)['"]/g)) {
    const raw = match[1].replace(/\.js$/, '.ts');
    const resolved = relative(process.cwd(), resolve(dir, raw)).replaceAll('\\', '/');
    referenced.add(resolved);
    referenced.add(
      relative(process.cwd(), resolve(dir, raw.replace(/^dist\//, ''))).replaceAll('\\', '/'),
    );
  }
}

const orphans = srcFiles.filter((file) => !ENTRY_FILES.has(file) && !referenced.has(file));
if (orphans.length > 0) {
  console.error(`Unreferenced src files:\n${orphans.join('\n')}`);
  process.exit(1);
}
console.log('lint:unused ok');
