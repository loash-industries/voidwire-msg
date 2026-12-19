// The sender's outbox (spec 4.1, 8.1). A message stays here from the moment
// the user sends it until its quilt is sealed. It keeps the encoded content,
// not only the signed envelope: the gateway rejects an envelope created more
// than 5 minutes ago, so a late retry has to re-encrypt and re-sign it with a
// new created_at_ms, under the same msg_id.
//
// The content and attachments are stored unencrypted, the same as the user's
// own draft. Use a store the app trusts (the default is memory).

import type { KeyValueStore } from './threads/dev.ts';

export type OutboxState = 'queued' | 'accepted' | 'sealed' | 'failed';

export type OutboxEntry = {
  msgId: string;
  threadId: string;
  state: OutboxState;
  createdAtMs: number;
  attempts: number;
  position?: string;
  receivedAtMs?: string;
  acceptedAtMs?: number;
  /** The pack's QuiltPatchId and the message's slot in it, once sealed (5.6). */
  quiltPatchId?: string;
  slot?: { pack: number; index: number };
  error?: { code: string; message: string; retryAfterMs?: number };
  /** Not before this time: the gateway answered 429 with Retry-After (7.7). */
  retryAt?: number;
  /** Everything needed to re-sign. base64url. */
  draft: {
    content: string;
    replyTo?: string;
    chunkRecords: string[];
    /**
     * What the user sent, so the message can be rebuilt under a new msg_id if
     * the gateway answers `msg_id_taken` (7.2). Chunks are bound to their
     * msg_id, so they have to be encrypted again.
     */
    source?: OutboxSource;
  };
  /** The last signed envelope and when it was created. */
  envelope?: string;
  envelopeCreatedAtMs?: number;
};

export type OutboxSource = {
  text: string;
  format: string;
  /** Principals, with `id` base64url. */
  mentions: { type: string; id: string }[];
  /** File bytes are base64url. */
  files: { name: string; mime: string; bytes: string }[];
};

export type OutboxEvent = 'change' | 'accepted' | 'sealed' | 'failed';
type Listener = (e: OutboxEntry) => void;

export class Outbox {
  #entries = new Map<string, OutboxEntry>();
  #listeners = new Map<OutboxEvent, Set<Listener>>();
  #store?: KeyValueStore;
  #key: string;

  constructor(opts: { store?: KeyValueStore; key?: string } = {}) {
    this.#store = opts.store;
    this.#key = opts.key ?? 'voidwire-msg/outbox';
    const raw = this.#store?.getItem(this.#key);
    if (raw) for (const e of JSON.parse(raw) as OutboxEntry[]) this.#entries.set(e.msgId, e);
  }

  on(event: OutboxEvent, fn: Listener): () => void {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event)!.add(fn);
    return () => this.#listeners.get(event)?.delete(fn);
  }

  #emit(event: OutboxEvent, e: OutboxEntry) {
    for (const fn of this.#listeners.get(event) ?? []) fn(e);
    if (event !== 'change') for (const fn of this.#listeners.get('change') ?? []) fn(e);
  }

  #persist() {
    // Sealed entries are done: drop them from storage.
    this.#store?.setItem(this.#key, JSON.stringify([...this.#entries.values()].filter((e) => e.state !== 'sealed')));
  }

  get(msgId: string) {
    return this.#entries.get(msgId);
  }

  list(threadId?: string): OutboxEntry[] {
    return [...this.#entries.values()].filter((e) => !threadId || e.threadId === threadId);
  }

  /** Messages still waiting on the gateway: queued, or failed with a retryable error. */
  pending(): OutboxEntry[] {
    return this.list().filter((e) => e.state === 'queued');
  }

  put(e: OutboxEntry) {
    this.#entries.set(e.msgId, e);
    this.#persist();
    this.#emit('change', e);
  }

  remove(msgId: string) {
    if (this.#entries.delete(msgId)) this.#persist();
  }

  update(msgId: string, patch: Partial<OutboxEntry>) {
    const e = this.#entries.get(msgId);
    if (!e) return;
    const prev = e.state;
    Object.assign(e, patch);
    this.#persist();
    if (e.state !== prev && (e.state === 'accepted' || e.state === 'sealed' || e.state === 'failed')) this.#emit(e.state, e);
    else this.#emit('change', e);
  }

  /** Messages accepted longer ago than max_wait plus grace: the gateway may have dropped them (5.5, 8.1). */
  overdue(maxWaitMs: number, graceMs = 3600_000, now = Date.now()): OutboxEntry[] {
    return this.list().filter((e) => e.state === 'accepted' && e.acceptedAtMs !== undefined && now - e.acceptedAtMs > maxWaitMs + graceMs);
  }
}
