import { existsSync } from 'node:fs';
import { installedExecutor, type Executor } from '../../src/mcp/code-mode-package.js';

// Scripted IPC callbacks for host/transport tests in source checkouts. These
// fixtures never execute strings. Real JS is exercised with the packaged helper.
const transportFixture: Executor = async ({ call, code }) => {
  const signal = new AbortController().signal;
  if (
    code ===
    'const info = await tools.server_info({}); const caps = await tools.capabilities({}); return [info, caps];'
  )
    return [await call('server_info', {}, signal), await call('capabilities', {}, signal)];
  const first = 'const first = await tools.read_tab({"tabId":"11"});';
  const second = 'const second = await tools.read_tab({"tabId":"22"});';
  const read = (tabId: string) => call('read_tab', { tabId }, signal);
  if (code === first + 'return first;') return read('11');
  if (code === second + 'return second;') return read('22');
  if (code === first + second + 'return [first, second];')
    return [await read('11'), await read('22')];
  throw new Error('No transport fixture.');
};

// Use the full production dispatch whenever staged. A corrupt staging must
// fail the test rather than silently replacing the runner with a fixture.
export function transportOptions() {
  if (installedExecutor()) return {};
  const platform = process.platform + '-' + process.arch;
  if (
    process.env.AEVRA_REQUIRE_CODE_MODE_TESTS === '1' ||
    existsSync(new URL('../../../code-mode-bin/' + platform + '/', import.meta.url))
  )
    throw new Error('The staged Code Mode runtime is invalid.');
  return { codeModeExecutor: transportFixture };
}
