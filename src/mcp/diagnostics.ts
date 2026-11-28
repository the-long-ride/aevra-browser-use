/**
 * Snapshot diffing, compact tree formatting (inspired by vercel-labs/agent-browser
 * and agent-desktop), and structured console/network diagnostics summaries
 * (inspired by ChromeDevTools/chrome-devtools-mcp).
 */

export interface SnapshotNodeLite {
  ref?: string;
  role?: string;
  name?: string;
  value?: string;
  disabled?: boolean;
  credentialField?: boolean;
}

export interface SnapshotDelta {
  unchanged: boolean;
  addedCount: number;
  removedCount: number;
  changedCount: number;
  added: SnapshotNodeLite[];
  removed: SnapshotNodeLite[];
  changed: Array<{ ref?: string; role?: string; name?: string; before?: string; after?: string }>;
}

export interface LogSummary {
  kind: 'console' | 'network';
  total: number;
  errors: number;
  warnings: number;
  byLevel?: Record<string, number>;
  byStatusClass?: Record<string, number>;
}

const MAX_DELTA_ITEMS = 40;
const MAX_SNAPSHOT_ENTRIES = 32;

const lastSnapshots = new WeakMap<
  object,
  Map<string, { url: string; nodes: SnapshotNodeLite[] }>
>();

export function clearSnapshotHistory(runtime: object): void {
  lastSnapshots.delete(runtime);
}

export function attachDiagnostics(
  runtime: object,
  op: { kind: string; logKind?: 'console' | 'network'; mode?: string; tabId?: string },
  value: unknown,
  sessionKey = 'default',
): unknown {
  if (op.kind === 'browser.logs' && Array.isArray(value)) {
    return { result: value, summary: summarizeLogs(value, op.logKind ?? 'console') };
  }
  if (
    op.kind === 'browser.snapshot' &&
    op.mode === 'a11y' &&
    op.tabId &&
    value &&
    typeof value === 'object' &&
    Array.isArray((value as { nodes?: unknown }).nodes)
  ) {
    const snap = value as { url?: string; nodes: SnapshotNodeLite[]; [k: string]: unknown };
    const key = `${sessionKey}\0${op.tabId}`;
    const url = String(snap.url ?? '');
    let perRuntime = lastSnapshots.get(runtime);
    if (!perRuntime) {
      perRuntime = new Map();
      lastSnapshots.set(runtime, perRuntime);
    }
    const prev = perRuntime.get(key);
    perRuntime.delete(key);
    perRuntime.set(key, { url, nodes: snap.nodes });
    while (perRuntime.size > MAX_SNAPSHOT_ENTRIES) {
      const oldest = perRuntime.keys().next().value;
      if (oldest === undefined) break;
      perRuntime.delete(oldest);
    }
    if (prev && prev.url === url) {
      return { ...snap, delta: diffSnapshots(prev.nodes, snap.nodes) };
    }
  }
  return value;
}

function nodeKey(node: SnapshotNodeLite, occurrence: number): string {
  return `${node.role ?? ''}\0${node.name ?? ''}\0${occurrence}`;
}

function indexNodes(nodes: readonly SnapshotNodeLite[]): Map<string, SnapshotNodeLite> {
  const counts = new Map<string, number>();
  const map = new Map<string, SnapshotNodeLite>();
  for (const node of nodes) {
    const base = `${node.role ?? ''}\0${node.name ?? ''}`;
    const occ = counts.get(base) ?? 0;
    counts.set(base, occ + 1);
    map.set(nodeKey(node, occ), node);
  }
  return map;
}

export function diffSnapshots(
  previous: readonly SnapshotNodeLite[],
  current: readonly SnapshotNodeLite[],
): SnapshotDelta {
  const prevMap = indexNodes(previous);
  const currMap = indexNodes(current);
  const added: SnapshotNodeLite[] = [];
  const removed: SnapshotNodeLite[] = [];
  const changed: SnapshotDelta['changed'] = [];

  for (const [key, node] of currMap) {
    const old = prevMap.get(key);
    if (!old) {
      added.push(node);
    } else if (old.value !== node.value || Boolean(old.disabled) !== Boolean(node.disabled)) {
      changed.push({
        ...(node.ref ? { ref: node.ref } : {}),
        ...(node.role ? { role: node.role } : {}),
        ...(node.name ? { name: node.name } : {}),
        ...(old.value !== undefined ? { before: old.value } : {}),
        ...(node.value !== undefined ? { after: node.value } : {}),
      });
    }
  }
  for (const [key, node] of prevMap) {
    if (!currMap.has(key)) removed.push(node);
  }

  return {
    unchanged: added.length === 0 && removed.length === 0 && changed.length === 0,
    addedCount: added.length,
    removedCount: removed.length,
    changedCount: changed.length,
    added: added.slice(0, MAX_DELTA_ITEMS),
    removed: removed.slice(0, MAX_DELTA_ITEMS),
    changed: changed.slice(0, MAX_DELTA_ITEMS),
  };
}

/** Formats accessibility snapshot nodes as a compact one-line-per-node list for CLI/LLM use. */
export function formatCompactTree(nodes: readonly SnapshotNodeLite[]): string {
  return nodes
    .map((node) => {
      const parts = [node.ref ? `[${node.ref}]` : '[-]', node.role ?? 'node'];
      if (node.name) parts.push(JSON.stringify(node.name));
      if (node.value !== undefined && node.value !== '')
        parts.push(`=${JSON.stringify(node.value)}`);
      if (node.disabled) parts.push('(disabled)');
      if (node.credentialField) parts.push('(credential)');
      return parts.join(' ');
    })
    .join('\n');
}

export function summarizeLogs(
  entries: ReadonlyArray<{ level?: string; status?: number; text?: string }>,
  kind: 'console' | 'network',
): LogSummary {
  if (kind === 'network') {
    const byStatusClass: Record<string, number> = {};
    let errors = 0;
    for (const entry of entries) {
      const status =
        typeof entry.status === 'number' ? entry.status : parseStatusFromText(entry.text);
      if (status !== null) {
        const cls = `${Math.floor(status / 100)}xx`;
        byStatusClass[cls] = (byStatusClass[cls] ?? 0) + 1;
        if (status >= 400) errors += 1;
      }
    }
    return { kind, total: entries.length, errors, warnings: 0, byStatusClass };
  }
  const byLevel: Record<string, number> = {};
  let errors = 0;
  let warnings = 0;
  for (const entry of entries) {
    const level = String(entry.level ?? 'log').toLowerCase();
    byLevel[level] = (byLevel[level] ?? 0) + 1;
    if (level === 'error') errors += 1;
    else if (level === 'warn' || level === 'warning') warnings += 1;
  }
  return { kind, total: entries.length, errors, warnings, byLevel };
}

function parseStatusFromText(text?: string): number | null {
  if (!text) return null;
  const match = /\b([1-5]\d{2})\b/.exec(text);
  return match ? Number(match[1]) : null;
}
