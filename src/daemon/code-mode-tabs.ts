import {
  classifyOrigin,
  markUntrusted,
  redactText,
  scanNavigateUrl,
  stripAnsiSequences,
  stripControlCharacters,
} from '../vendor.js';
import type { ExtensionServer, OriginPolicyConfig } from '../vendor.js';

const MAX_GRANTS = 8;
const MAX_CHARS = 2_000;
const MAX_RPC_MS = 1_500;
const GRANT_MS = 15 * 60_000;
const SENSITIVE_ROUTE =
  /(?:^|[./_-])(?:login|log-in|signin|sign-in|oauth|sso|password|checkout|secrets|credentials|settings|billing)(?:$|[./_-])/i;

interface Connection {
  server: ExtensionServer;
  peerId: string;
  /** The identity of one attachment, including manual reconnects to the same socket. */
  generation: number;
}

interface Grant extends Connection {
  tabId: string;
  url: string;
  documentId: string;
  expiresAt: number;
}

export function codeModeTabId(id: unknown): id is string {
  return typeof id === 'string' && /^[1-9][0-9]{0,9}$/.test(id) && Number(id) <= 2147483647;
}

function sameConnection(first: Connection | null, other: Connection): boolean {
  return (
    first !== null &&
    first.peerId === other.peerId &&
    first.server === other.server &&
    first.generation === other.generation
  );
}

export class CodeModeTabs {
  private readonly grants = new Map<string, Grant>();
  private readonly pending = new Map<string, symbol>();

  constructor(
    private readonly connection: () => Connection | null,
    private readonly originPolicy: () => Partial<OriginPolicyConfig>,
  ) {}

  clear(): void {
    this.grants.clear();
    this.pending.clear();
  }

  revoke(tabId: string): void {
    this.grants.delete(tabId);
    this.pending.delete(tabId);
  }

  list(): { tabId: string; url: string }[] {
    return Array.from(this.grants.values(), (grant) => {
      if (this.current(grant)) return { tabId: grant.tabId, url: grant.url };
      this.grants.delete(grant.tabId);
      return null;
    }).filter((grant) => grant !== null);
  }

  private allowed(url: string): boolean {
    try {
      const parsed = new URL(url);
      return (
        parsed.protocol === 'https:' &&
        !parsed.username &&
        !parsed.password &&
        !SENSITIVE_ROUTE.test(parsed.hostname + decodeURIComponent(parsed.pathname)) &&
        classifyOrigin(url, this.originPolicy()) === 'NORMAL' &&
        !scanNavigateUrl(url).blocked
      );
    } catch {
      return false;
    }
  }

  private current(grant: Grant): boolean {
    return (
      this.grants.get(grant.tabId) === grant &&
      performance.now() < grant.expiresAt &&
      sameConnection(this.connection(), grant) &&
      this.allowed(grant.url)
    );
  }

  async approve(tabId: string, url: string): Promise<void> {
    if (!codeModeTabId(tabId) || url.length > 2048 || !this.allowed(url))
      throw new Error('Only ordinary HTTPS tabs can be approved for Code Mode.');
    const connection = this.connection();
    if (!connection)
      throw new Error('Attach the current Aevra Chromium extension before approving a tab.');
    if (this.list().length >= MAX_GRANTS && !this.grants.has(tabId))
      throw new Error('Remove another Code Mode tab approval first.');
    const ownerAction = Symbol();
    this.pending.set(tabId, ownerAction);
    try {
      const reply = (await connection.server
        .call('code_mode_document', { tabId, url }, MAX_RPC_MS, connection.peerId)
        .catch(() => null)) as { documentId?: unknown } | null;
      if (
        this.pending.get(tabId) !== ownerAction ||
        !sameConnection(this.connection(), connection) ||
        typeof reply?.documentId !== 'string' ||
        !/^[a-zA-Z0-9-]{1,128}$/.test(reply.documentId)
      )
        throw new Error(
          'Unable to pin that document. Use the current Chromium extension and refresh.',
        );
      if (this.list().length >= MAX_GRANTS && !this.grants.has(tabId))
        throw new Error('Remove another Code Mode tab approval first.');
      this.grants.set(tabId, {
        ...connection,
        tabId,
        url,
        documentId: reply.documentId,
        expiresAt: performance.now() + GRANT_MS,
      });
    } finally {
      if (this.pending.get(tabId) === ownerAction) this.pending.delete(tabId);
    }
  }

  canRead(tabId: string): boolean {
    const grant = this.grants.get(tabId);
    return grant !== undefined && this.current(grant);
  }

  async read(tabId: string, remainingMs: number): Promise<unknown> {
    const grant = this.grants.get(tabId);
    if (!grant || !this.current(grant))
      throw new Error('Tab is not approved for Code Mode in this browser session.');
    const timeout = Math.min(MAX_RPC_MS, Math.floor(remainingMs));
    if (timeout < 1) throw new Error('Code Mode time limit reached.');
    const began = performance.now();
    const reply = (await grant.server
      .call(
        'code_mode_read',
        { tabId, url: grant.url, documentId: grant.documentId },
        timeout,
        grant.peerId,
      )
      .catch(() => null)) as { documentId?: unknown; text?: unknown } | null;
    if (
      !this.current(grant) ||
      performance.now() - began > timeout ||
      reply?.documentId !== grant.documentId ||
      typeof reply.text !== 'string' ||
      reply.text.length > MAX_CHARS
    )
      throw new Error('The approved document is no longer available for a bounded read.');
    const normalized = stripControlCharacters(stripAnsiSequences(reply.text));
    return markUntrusted({ tabId, text: redactText(normalized).text.slice(0, MAX_CHARS) });
  }
}
