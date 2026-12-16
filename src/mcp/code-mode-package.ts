import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, sep } from 'node:path';
import { runCodeMode, type RunnerOptions, type CodeModeLaunch } from './code-mode-runner.js';

const installation = new URL('../../../code-mode-bin/', import.meta.url);
const MAX_BINARY = 96 * 1024 * 1024;

/** The caller supplies the application distribution directory, never a client/workspace path. */
export function createCodeModeLocator(root: URL): () => CodeModeLaunch | undefined {
  const dir = new URL(process.platform + '-' + process.arch + '/', root);
  const executable = process.platform === 'win32' ? 'aevra-code-mode.exe' : 'aevra-code-mode';
  const command = fileURLToPath(new URL(executable, dir));
  const manifest = fileURLToPath(new URL('manifest.json', dir));
  let initialDigest: string | undefined;
  return () => {
    try {
      for (const folder of [dir, new URL('../', dir)]) {
        if (!lstatSync(folder).isDirectory()) return;
      }
      const settings = lstatSync(manifest);
      const binary = lstatSync(command);
      if (
        !settings.isFile() ||
        settings.size > 1024 ||
        !binary.isFile() ||
        binary.size === 0 ||
        binary.size > MAX_BINARY
      )
        return;
      if (process.platform !== 'win32' && (binary.mode & 0o111) === 0) return;
      // Check the actual bytes for each use, including on platforms where
      // stat timestamps can be coarse. A new version requires a daemon restart.
      const value: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
      if (
        value === null ||
        typeof value !== 'object' ||
        !('protocol' in value) ||
        value.protocol !== 1 ||
        !('sha256' in value) ||
        typeof value.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(value.sha256) ||
        (initialDigest !== undefined && initialDigest !== value.sha256) ||
        createHash('sha256').update(readFileSync(command)).digest('hex') !== value.sha256
      )
        return;
      initialDigest = value.sha256;
      return { command };
    } catch {
      return;
    }
  };
}

/** Resolve only the runner bundled with the installed application, never PATH. */
export const bundledCodeModeRunner = createCodeModeLocator(installation);

export type Executor = (options: Omit<RunnerOptions, 'launch'>) => Promise<unknown>;
export function installedExecutor(root?: string): Executor | undefined {
  const locate =
    root === undefined
      ? bundledCodeModeRunner
      : createCodeModeLocator(pathToFileURL(join(root, 'code-mode-bin') + sep));
  if (!locate()) return;
  return async (options) => {
    const launch = locate();
    if (!launch) throw new Error('The installed Code Mode runner changed.');
    return runCodeMode({ ...options, launch });
  };
}
