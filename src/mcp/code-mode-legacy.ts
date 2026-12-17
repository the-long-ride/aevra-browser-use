import { codeModeTabId } from '../daemon/code-mode-tabs.js';

const MAX_SCRIPT_LENGTH = 4096;
const MAX_READS = 3;

const TOOL_NAMES = ['server_info', 'capabilities', 'read_tab'] as const;
type CodeTool = (typeof TOOL_NAMES)[number];
interface Call {
  tool: CodeTool;
  tabId?: string;
}

const ASSIGNMENT =
  /^const\s+([A-Za-z][A-Za-z0-9_]{0,31})\s*=\s*await\s+tools\.(server_info|capabilities|read_tab)\(\s*\{\s*(?:"tabId"\s*:\s*"([1-9][0-9]{0,9})"\s*)?\}\s*\)$/;
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const MAX_CALLS = 8;
const RESERVED = new Set(['await', 'const', 'constructor', 'prototype', 'return', 'tools']);

export function preflightLegacy(script: string, check: (id: string) => void): void {
  if (script.length === 0 || script.length > MAX_SCRIPT_LENGTH)
    throw new Error('Code Mode script must contain 1 to 4096 characters.');

  // Keep the original script alias fail-before-read contract. The sandbox executes it, not this parser.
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

  for (const call of calls.values()) if (call.tabId) check(call.tabId);
}
