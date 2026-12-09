import { codeModeTabId } from '../daemon/code-mode-tabs.js';
import { VERSION } from '../version.js';
import type { ToolResult } from './handlers.js';
import type { ToolDefinition } from './tools.js';

const MAX_SCRIPT_LENGTH = 4096;
const MAX_READS = 3;
const BATCH_MS = 5_000;
const TOOL_NAMES = ['server_info', 'capabilities', 'read_tab'] as const;
type CodeTool = (typeof TOOL_NAMES)[number];
interface Call {
  tool: CodeTool;
  tabId?: string;
}

interface LiveReads {
  canRead(tabId: string): boolean;
  read(tabId: string, remainingMs: number): Promise<unknown>;
}

const ASSIGNMENT =
  /^const\s+([A-Za-z][A-Za-z0-9_]{0,31})\s*=\s*await\s+tools\.(server_info|capabilities|read_tab)\(\s*\{\s*(?:"tabId"\s*:\s*"([1-9][0-9]{0,9})"\s*)?\}\s*\)$/;
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const MAX_CALLS = 8;
const RESERVED = new Set(['await', 'const', 'constructor', 'prototype', 'return', 'tools']);

async function runCodeMode(script: string, tabs: LiveReads): Promise<unknown> {
  if (script.length === 0 || script.length > MAX_SCRIPT_LENGTH)
    throw new Error('Code Mode script must contain 1 to 4096 characters.');

  // This parses a tiny data grammar, not JavaScript. No user-supplied code is executed.
  const statements = script.split(';').map((part) => part.trim());
  if (statements.at(-1) === '') statements.pop();
  const last = statements.pop();
  if (!last?.startsWith('return ') || statements.length < 1 || statements.length > MAX_CALLS)
    throw new Error('Use one to eight tool calls followed by a return statement.');

  const calls = new Map<string, Call>();
  let reads = 0;
  for (const statement of statements) {
    const match = ASSIGNMENT.exec(statement);
    if (!match || RESERVED.has(match[1]!) || calls.has(match[1]!))
      throw new Error('Only unique assignments to allowlisted read-only calls are supported.');
    const tool = match[2] as CodeTool;
    const tabId = match[3];
    if (tool === 'read_tab' ? !codeModeTabId(tabId) : tabId !== undefined)
      throw new Error('read_tab requires only an explicit tabId; metadata takes empty arguments.');
    if (tool === 'read_tab' && ++reads > MAX_READS)
      throw new Error('A batch can read at most three tabs.');
    calls.set(match[1]!, { tool, tabId });
  }

  const expression = last.slice('return '.length).trim();
  const list = expression.startsWith('[') && expression.endsWith(']');
  const names = list
    ? expression
        .slice(1, -1)
        .split(',')
        .map((part) => part.trim())
    : [expression];
  if (
    names.length > MAX_CALLS ||
    new Set(names).size !== names.length ||
    names.some((name) => !IDENTIFIER.test(name) || !calls.has(name))
  )
    throw new Error('Return one assigned name or a list of up to eight assigned names.');

  // Parse the entire program before running it, and never return a partial result.
  if ([...calls.values()].some((call) => call.tabId && !tabs.canRead(call.tabId)))
    throw new Error('A tab is not approved for Code Mode in this browser session.');
  const deadline = performance.now() + BATCH_MS;
  const results = new Map<string, unknown>();
  for (const [name, call] of calls) {
    switch (call.tool) {
      case 'server_info':
        results.set(name, { service: 'aevra-browser', version: VERSION });
        break;
      case 'capabilities':
        results.set(name, { metadataOnly: false, toolCalls: TOOL_NAMES });
        break;
      case 'read_tab':
        results.set(name, await tabs.read(call.tabId!, deadline - performance.now()));
        break;
    }
  }
  if (performance.now() > deadline) throw new Error('Code Mode time limit reached.');
  return list ? names.map((name) => results.get(name)) : results.get(names[0]!);
}

export const CODE_MODE_TOOL: ToolDefinition = {
  name: 'code_mode',
  description:
    'Compose up to three visible-text reads of specifically approved tabs: ' +
    'const page = await tools.read_tab({"tabId":"123"}); return page; ' +
    'Approvals are granted in the local settings UI, never by this tool.',
  inputSchema: {
    type: 'object',
    properties: { script: { type: 'string', minLength: 1, maxLength: MAX_SCRIPT_LENGTH } },
    required: ['script'],
    additionalProperties: false,
  },
};

export async function callCodeMode(args: unknown, tabs: LiveReads): Promise<ToolResult> {
  try {
    if (
      !args ||
      typeof args !== 'object' ||
      !Object.hasOwn(args, 'script') ||
      Object.keys(args).length !== 1
    )
      throw new Error('Provide only a script argument.');
    const { script } = args as { script: unknown };
    if (typeof script !== 'string') throw new Error('Provide a script string.');
    const result = await runCodeMode(script, tabs);
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text', text: (error as Error).message }],
    };
  }
}
