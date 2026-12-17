import { randomUUID } from 'node:crypto';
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
const CONFIRM_MS = 60_000;
const MAX_CHARS = 2_000;
const MAX_RPC_MS = 1_500;
const GRANT_MS = 15 * 60_000;
const SENSITIVE_ROUTE =
  /(?:^|[./_-])(?:login|log-in|signin|sign-in|oauth|sso|password|checkout|secrets|credentials|settings|billing)(?:$|[./_-])/i;

interface Connection {
  server: ExtensionServer;
  peerId: string;
  client: string;
  /** The identity of one attachment, including manual reconnects to the same socket. */
  generation: number;
}

interface Grant extends Connection {
  tabId: string;
  url: string;
  documentId: string;
  expiresAt: number;
}

interface Confirmation {
  expiresAt: number;
  proof?: { challenge: string; grant: Grant };
}

export function codeModeTabId(id: unknown): id is string {
  return typeof id === 'string' && /^[1-9][0-9]{0,9}$/.test(id) && Number(id) <= 2147483647;
}

function sameConnection(first: Connection | null, other: Connection): boolean {
  return (
    first !== null &&
    first.peerId === other.peerId &&
    first.client === other.client &&
    first.server === other.server &&
    first.generation === other.generation
  );
}

export class CodeModeTabs {
  private recipientPin?: { connection: Connection; id: string };
  private readonly grants = new Map<string, Grant>();
  private readonly pending = new Map<string, Confirmation>();

  constructor(
    private readonly connection: () => Connection | null,
    private readonly originPolicy: () => Partial<OriginPolicyConfig>,
  ) {}

  recipient() {
    const connection = this.connection();
    if (!connection) return null;
    if (!this.recipientPin || !sameConnection(connection, this.recipientPin.connection))
      this.recipientPin = { connection, id: randomUUID() };
    return { id: this.recipientPin.id, label: connection.client.slice(0, 8) };
  }

  clear(): void {
    this.recipientPin = undefined;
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

  // Prepare only after an owner click. Pin the document, never its text. The
  // UI must confirm this exact attachment and document before any reads.
  async prepare(tabId: string, url: string, recipient: string): Promise<string> {
    if (!codeModeTabId(tabId) || url.length > 2048 || !this.allowed(url))
      throw new Error('Only ordinary HTTPS tabs can be approved for Code Mode.');
    const connection = this.connection();
    if (!connection || this.recipient()?.id !== recipient)
      throw new Error('Attach the current Aevra Chromium extension before approving a tab.');
    if (this.list().length >= MAX_GRANTS && !this.grants.has(tabId))
      throw new Error('Remove another Code Mode tab approval first.');
    const start = performance.now();
    for (const [id, entry] of this.pending) if (entry.expiresAt <= start) this.pending.delete(id);
    if (this.pending.size >= MAX_GRANTS && !this.pending.has(tabId))
      throw new Error('Finish another document confirmation first.');
    const ownerAction: Confirmation = { expiresAt: start + CONFIRM_MS };
    this.revoke(tabId);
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
      const challenge = randomUUID();
      ownerAction.proof = {
        challenge,
        grant: {
          ...connection,
          tabId,
          url,
          documentId: reply.documentId,
          expiresAt: start + GRANT_MS,
        },
      };
      return challenge;
    } finally {
      if (!ownerAction.proof && this.pending.get(tabId) === ownerAction) this.pending.delete(tabId);
    }
  }

  async approve(tabId: string, url: string, recipient: string, challenge: string): Promise<void> {
    const pending = this.pending.get(tabId);
    const proof = pending?.proof;
    if (
      !proof ||
      !pending ||
      proof.challenge !== challenge ||
      proof.grant.url !== url ||
      this.recipient()?.id !== recipient
    )
      throw new Error('Refresh and confirm the current document.');
    delete pending.proof; // Consume before the RPC so simultaneous confirmations cannot race.
    const grant = proof.grant;
    const valid = () =>
      this.pending.get(tabId) === pending &&
      this.recipient()?.id === recipient &&
      sameConnection(this.connection(), grant) &&
      this.allowed(url) &&
      performance.now() < pending.expiresAt;
    try {
      await this.request(grant, pending.expiresAt, 'code_mode_verify', valid);
      if (!valid() || this.list().length >= MAX_GRANTS)
        throw new Error('The confirmation expired or the approval limit was reached.');
      this.grants.set(tabId, grant);
    } finally {
      if (this.pending.get(tabId) === pending) this.pending.delete(tabId);
    }
  }

  /** Freeze grant identity at invocation. A revoke followed by re-grant is not continuity. */
  begin(client: string, deadline: number, authorized: () => boolean) {
    const initial = new Map(this.grants);
    const used = new Set<Grant>();
    const check = () => {
      if (
        !authorized() ||
        performance.now() >= deadline ||
        [...used].some((grant) => !this.current(grant))
      )
        throw new Error('Code Mode access changed.');
    };
    const lookup = (id: string) => {
      const grant = initial.get(id);
      if (!grant || grant.client !== client || !this.current(grant))
        throw new Error('Tab is not approved for Code Mode in this browser session.');
      return grant;
    };
    return {
      check,
      preflight: (id: string) => {
        check();
        lookup(id);
      },
      read: async (id: string) => {
        check();
        const grant = lookup(id);
        used.add(grant);
        const value = await this.request(grant, deadline, 'code_mode_read');
        check();
        return value;
      },
      verify: async () => {
        check();
        // Verify only identity and document safety; don't extend a pin or read text again.
        await Promise.all(
          [...used].map((grant) => this.request(grant, deadline, 'code_mode_verify')),
        );
        check();
      },
    };
  }

  private async request(
    grant: Grant,
    deadline: number,
    op: 'code_mode_read' | 'code_mode_verify',
    valid: () => boolean = () => this.current(grant),
  ): Promise<unknown> {
    const { tabId } = grant;
    const timeout = Math.min(MAX_RPC_MS, Math.floor(deadline - performance.now()));
    if (timeout < 1 || !valid()) throw new Error('Code Mode time limit reached.');
    const began = performance.now();
    const reply = (await grant.server
      .call(op, { tabId, url: grant.url, documentId: grant.documentId }, timeout, grant.peerId)
      .catch(() => null)) as { documentId?: unknown; text?: unknown } | null;
    if (!valid() || performance.now() - began > timeout || reply?.documentId !== grant.documentId)
      throw new Error('The approved document is no longer available.');
    if (op === 'code_mode_verify') return;
    if (typeof reply.text !== 'string' || reply.text.length > MAX_CHARS)
      throw new Error('The approved document is unavailable for a bounded read.');
    const normalized = stripControlCharacters(stripAnsiSequences(reply.text));
    return markUntrusted({ tabId, text: redactText(normalized).text.slice(0, MAX_CHARS) });
  }
}
