import type { Command } from './cli-args.js';
import type { CliContext } from './cli-commands.js';
import type { LockInfo } from './daemon/lock.js';
import { formatCompactTree, type SnapshotNodeLite } from './mcp/diagnostics.js';

export type ToolCaller = (
  ctx: CliContext,
  info: LockInfo,
  name: string,
  args: unknown,
) => Promise<{ isError: boolean; body: unknown; failure?: string }>;

function resolveToolRequest(
  command: Extract<Command, { command: 'call' | 'tabs' | 'snapshot' | 'logs' }>,
): { tool: string; args: unknown } {
  if (command.command === 'call') {
    const args = command.argsJson !== undefined ? JSON.parse(command.argsJson) : {};
    return { tool: command.tool, args };
  }
  if (command.command === 'tabs') {
    return { tool: 'browser_tabs', args: { action: 'list' } };
  }
  if (command.command === 'logs') {
    return {
      tool: 'browser_logs',
      args: {
        kind: command.kind,
        limit: command.limit,
        ...(command.tabId ? { tabId: command.tabId } : {}),
      },
    };
  }
  return {
    tool: 'browser_snapshot',
    args: {
      mode: command.mode,
      ...(command.tabId ? { tabId: command.tabId } : {}),
    },
  };
}

export async function runDirectTool(
  ctx: CliContext,
  info: LockInfo,
  command: Extract<Command, { command: 'call' | 'tabs' | 'snapshot' | 'logs' }>,
  callTool: ToolCaller,
): Promise<number> {
  let req: { tool: string; args: unknown };
  try {
    req = resolveToolRequest(command);
  } catch (error) {
    ctx.err(`invalid --args JSON: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const res = await callTool(ctx, info, req.tool, req.args);
  if (res.failure) {
    // The daemon did not answer with a tool result: say why instead of printing `null`.
    ctx.err(res.failure);
    return 1;
  }
  const record =
    res.body && typeof res.body === 'object' ? (res.body as Record<string, unknown>) : null;
  if (
    !res.isError &&
    command.command === 'snapshot' &&
    command.compact &&
    Array.isArray(record?.nodes)
  ) {
    if (record.untrusted && typeof record.notice === 'string') {
      ctx.out(`[UNTRUSTED] ${record.notice}`);
    }
    ctx.out(formatCompactTree(record.nodes as SnapshotNodeLite[]));
    return 0;
  }
  ctx.out(JSON.stringify(res.body, null, 2));
  return res.isError ? 1 : 0;
}
