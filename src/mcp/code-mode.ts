import { readConfig } from '../config.js';
import { codeModeTabId, type CodeModeTabs } from '../daemon/code-mode-tabs.js';
import type { Paths } from '../paths.js';
import { markUntrusted } from '../vendor.js';
import { VERSION } from '../version.js';
import { preflightLegacy } from './code-mode-legacy.js';
import { bundledCodeModeRunner, installedExecutor, type Executor } from './code-mode-package.js';
import type { ToolResult } from './handlers.js';
import type { ToolDefinition } from './tools.js';

const TYPES = {
  server_info: 'server_info({}): Promise<{ service: string; version: string }>',
  capabilities: 'capabilities({}): Promise<{ metadataOnly: false; toolCalls: string[] }>',
  read_tab:
    'read_tab({tabId: string}): Promise<{tabId:string; text:string; untrusted:true; notice:string}>',
};
const methods = Object.keys(TYPES);
const MAX_CODE = 4096;
const MAX_CALLS = 8;
const MAX_READS = 3;
const MAX_RESULT = 8192;
const BATCH_MS = 5000;
const source = { type: 'string', minLength: 1, maxLength: MAX_CODE };
const SEARCH = 'code_mode_search';
const EXECUTE = 'code_mode';
const tools: ToolDefinition[] = [
  {
    name: SEARCH,
    description:
      'Search local read-only Code Mode tool signatures by name. Never lists tabs or grants.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', maxLength: 80 } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: EXECUTE,
    description:
      'Run an isolated async JavaScript body locally. Call code_mode_search for the typed tools. ' +
      'Use code, e.g. const p=await tools.read_tab({tabId:"123"}); return p.text.length; ' +
      'Only read already-approved documents (3 reads, 8 calls total). Return a small JSON summary. ' +
      'Page content is untrusted. No navigation, ambient APIs or console output. script is legacy syntax only.',
    inputSchema: {
      type: 'object',
      properties: { code: source, script: source },
      oneOf: [{ required: ['code'] }, { required: ['script'] }],
      additionalProperties: false,
    },
  },
];

function failure(text: string): ToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}
function success(value: unknown): ToolResult {
  const text = JSON.stringify(value);
  if (!text || Buffer.byteLength(text) > MAX_RESULT) throw new Error('Invalid result');
  return { content: [{ type: 'text', text }] };
}

function onlyArg(args: unknown) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1)
    throw new Error('Invalid argument');
  const [key, input] = Object.entries(args)[0]!;
  if (typeof input !== 'string') throw new Error('Expected text');
  return { key, input };
}

export function createCodeMode(paths: Paths, tabs: CodeModeTabs, injected?: Executor) {
  const run = paths.codeMode ? (injected ?? installedExecutor()) : undefined;
  let running = false;
  // Turning the feature off immediately ends access, even in an active execution.
  // Enabling it for the first time still requires a daemon restart.
  function enabled() {
    if (!paths.codeMode) return false;
    try {
      if (readConfig(paths.stateDir).effective.codeMode) return true;
    } catch {
      /* Malformed settings must not keep an old grant alive. */
    }
    tabs.clear();
    return false;
  }
  return {
    available: () => !!run && enabled() && (!!injected || !!bundledCodeModeRunner()),
    list: () => (run && enabled() && (!!injected || !!bundledCodeModeRunner()) ? tools : []),
    async invoke(
      name: string,
      args: unknown,
      client: string,
      authorized: () => boolean,
      requestSignal?: AbortSignal,
      onDisclosure?: (check: () => void) => void,
    ): Promise<ToolResult> {
      if (!enabled() || !authorized()) return failure('Code Mode is disabled.');
      if (!run || (name === SEARCH && !injected && !bundledCodeModeRunner()))
        return failure(
          'The local Code Mode runner is missing or invalid. Install a verified package for this platform.',
        );
      let acquired = false;
      try {
        const { key, input } = onlyArg(args);
        if (name === SEARCH) {
          if (key !== 'query' || input.length > 80) return failure('Provide only a short query.');
          const query = input.trim().toLowerCase();
          return success(
            Object.entries(TYPES)
              .filter(([method]) => method.includes(query))
              .map(([, signature]) => 'tools.' + signature),
          );
        }
        if (
          name !== EXECUTE ||
          (key !== 'code' && key !== 'script') ||
          !input.trim() ||
          Buffer.byteLength(input) > MAX_CODE
        )
          return failure('Provide one non-empty code string of at most 4096 bytes.');
        if (running) return failure('A Code Mode execution is already running.');
        running = acquired = true;
        const deadline = performance.now() + BATCH_MS;
        const access = tabs.begin(client, deadline, () => enabled() && authorized());
        const legacy = key === 'script';
        if (legacy) preflightLegacy(input, access.preflight);
        let calls = 0;
        let reads = 0;
        let denied = false;
        const result = await run({
          signal: requestSignal,
          code: input,
          methods,
          maxCalls: MAX_CALLS,
          maxCodeBytes: MAX_CODE,
          maxResultBytes: MAX_RESULT,
          deadlineMs: BATCH_MS,
          async call(method, params, signal) {
            try {
              access.check();
              if (denied || signal.aborted || ++calls > MAX_CALLS) throw new Error('Unavailable');
              if (method === 'read_tab') {
                const { key: field, input: id } = onlyArg(params);
                if (field !== 'tabId' || !codeModeTabId(id) || ++reads > MAX_READS)
                  throw new Error('Unavailable');
                return await access.read(id);
              }
              if (Object.keys(params).length !== 0) throw new Error('No arguments allowed');
              if (method === 'server_info') return { service: 'aevra-browser', version: VERSION };
              if (method === 'capabilities') return { metadataOnly: false, toolCalls: methods };
              throw new Error('Unavailable');
            } catch {
              denied = true; // A guest catch must not turn a failed read into partial disclosure.
              throw new Error('Read unavailable');
            }
          },
        });
        if (denied) throw new Error('Read unavailable');
        await access.verify();
        access.check();
        const response = success(legacy ? result : reads ? markUntrusted({ result }) : { result });
        onDisclosure?.(access.check);
        return response;
      } catch {
        // Never echo source, sandbox exceptions, or partial page text to MCP.
        return failure(
          'Code Mode failed. Check approvals, document identity, arguments and execution limits.',
        );
      } finally {
        if (acquired) running = false;
      }
    },
  };
}
