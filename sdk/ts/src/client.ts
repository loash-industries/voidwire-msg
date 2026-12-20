// VoidwireMsgClient: the SDK's entry point (spec 8).

import {
  assertSendableSession,
  buildRequestAuth,
  createSealSessionDelegation,
  createSessionDelegation,
  type SessionAuthority,
  sessionWalletSignature,
  UnsupportedWalletError,
  type WalletSigner,
} from './auth.ts';
import { chunkDigest, decryptAttachment, type FileInput, prepareAttachments } from './attachments.ts';
import { type Bytes, fromB64url, normalizeId, toB64url } from './bytes.ts';
import { encodeTextContent, type Principal } from './content.ts';
import { ContentTooLargeError, MAX_CONTENT_BYTES, newMsgId, sealEnvelope } from './envelope.ts';
import { GatewayError, GatewayHttp, type GatewayInfo, GatewayUnreachableError, type HistoryQuery, type SlotJson } from './gateway/http.ts';
import { isUnanchored, verifyUrlProof } from './gateway/proof.ts';
import { type Announcement, readAnnouncements } from './announcements.ts';
import { GatewayStream, type MessageFrame, type SealedFrame, type StreamState, type ThreadFrame } from './gateway/stream.ts';
import { AuthType, Limits, type SessionAuthTypeName, TextFormat } from './names.ts';
import { Outbox, type OutboxEntry, type OutboxSource } from './outbox.ts';
import { comparePositions, findGaps, parsePosition } from './position.ts';
import { type QuiltMessage, readMessageRecord, type SealMeta } from './read.ts';
import { chunkName, messageAt } from './record.ts';
import { type CreateThreadInput, homeGateway, type Membership, type SendPlan, type ThreadBackend, type ThreadInfo } from './threads/types.ts';
import { holdsZkLogin, SUI_GRAPHQL_URLS, type SuiHistory, suiGraphQLHistory, zkLoginSessionEndMs } from './zklogin.ts';
import { nodeZstdCodec, type ZstdCodec } from './zstd.ts';

export interface VoidwireMsgClientOptions {
  wallet: WalletSigner;
  /** Where new threads are homed, and the default for reads. */
  gatewayUrl: string;
  /** URLs the app already knows for other gateway IDs. */
  gateways?: Record<string, string>;
  /** Read through this gateway instead of each thread's home gateway. */
  readGatewayUrl?: string;
  /** Thread objects and keys: `suiThreads(...)` for the real protocol, or a dev registry. */
  threads: ThreadBackend | ((client: VoidwireMsgClient) => ThreadBackend);
  /** Default `seal-session` when the backend is Sui, `session` otherwise (5.2, 8.3). */
  auth?: { type?: SessionAuthTypeName; ttlMs?: number; packageId?: string; suiClient?: any };
  zstd?: ZstdCodec;
  outbox?: Outbox;
  /**
   * For checking delegations, zkLogin wallet signatures and gateway URL proofs.
   * `allowUnprovenGateway` publishes to an anchored gateway without checking its
   * URL proof (7.2). Only for tests.
   *
   * `history` checks zkLogin senders as Sui saw them in their messages' epochs
   * (ADR 0002): a source, or a Sui GraphQL URL that keeps history. Default:
   * Mysten's public GraphQL service for `suiClient.network`, if that's testnet or
   * mainnet. `false`: none, and zkLogin senders show as unverified.
   */
  verify?: { packageId?: string; suiClient?: any; history?: SuiHistory | string | false; allowUnprovenGateway?: boolean };
  aggregatorUrl?: string;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
}

export type SendInput = {
  text: string;
  format?: 'plain' | 'markdown';
  /** msg_id (base64url) of a message in the same thread. */
  replyTo?: string;
  attachments?: FileInput[];
  mentions?: Principal[];
};

export type SendResult = { msgId: string; position?: string; state: OutboxEntry['state']; error?: OutboxEntry['error'] };

/** A sealed message's place on Walrus: from a `sealed` frame, a sealed history item, or an indexer (7.2). */
export type WalrusItem = { quilt_patch_id: string; slot: SlotJson; tx_digest?: string; blob_id?: string; msg_id?: string; position?: string };

/** The WalrusItems of a `sealed` frame: its blob and announcement apply to every message in it. */
export const walrusItems = (f: SealedFrame): WalrusItem[] =>
  f.messages.filter((m) => m.slot).map((m) => ({ ...m, slot: m.slot!, tx_digest: f.tx_digest, blob_id: f.blob_id }));

export type SubscribeHandlers = {
  onMessage: (m: QuiltMessage) => void;
  onSealed?: (f: SealedFrame) => void;
  onThread?: (f: ThreadFrame) => void;
  onState?: (s: StreamState, detail?: string) => void;
  onError?: (e: { code: string; message: string; thread_id?: string }) => void;
  /** The gateway ended this thread's subscription, e.g. `not_member` after the user left (7.2). Subscribe again to resume. */
  onEnded?: (threadId: string, e: { code: string; message: string }) => void;
};

/** The thread's home gateway has no URL the client knows. The app should ask the user for one (8). */
export class NoGatewayUrlError extends Error {
  constructor(readonly gatewayId: string) {
    super(`no URL known for gateway ${gatewayId}`);
  }
}

/** /v1/info at a URL didn't prove the URL belongs to the gateway it names (7.2). */
export class GatewayProofError extends Error {
  readonly code = 'bad_gateway_proof';
  constructor(readonly url: string, reason: string) {
    super(`not publishing to ${url}: ${reason}`);
  }
}

export class SessionExpiredError extends Error {
  readonly code = 'session_expired';
  constructor() {
    super('Not signed in, or the session expired. Call connect() again.');
  }
}

export class BundleTooLargeError extends Error {
  constructor(readonly size: number, readonly max: number) {
    super(`attachments are ${size} bytes, the gateway allows ${max} per message`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RESIGN_AFTER_MS = 4 * 60_000; // the gateway allows 5 minutes of clock skew (5.2)
/** How long to wait for a just-announced transaction to be readable on the node. */
const ANNOUNCEMENT_WAIT_MS = 5_000;
/**
 * A gateway can refuse a thread a moment after `create` because its chain reader
 * hasn't seen the Thread yet. Sends and subscribes refused with `not_member`
 * try once more after this long.
 */
const NOT_MEMBER_RETRY_MS = 2_000;

type StreamEntry = { stream: GatewayStream; handlers: Set<SubscribeHandlers>; threads: Map<string, number> };

export class VoidwireMsgClient {
  readonly wallet: WalletSigner;
  readonly outbox: Outbox;
  readonly backend: ThreadBackend;
  session?: SessionAuthority;
  #opts: VoidwireMsgClientOptions;
  #http = new Map<string, GatewayHttp>();
  #urls = new Map<string, string>(); // gateway ID -> URL, added only after /v1/info confirms the ID
  #members = new Map<string, { at: number; m: Promise<Membership> }>();
  #streams = new Map<string, StreamEntry>();
  #zstd?: ZstdCodec;
  #zstdReady: Promise<void>;
  #sending = new Map<string, Promise<SendResult>>();

  constructor(opts: VoidwireMsgClientOptions) {
    this.#opts = opts;
    this.wallet = opts.wallet;
    this.outbox = opts.outbox ?? new Outbox();
    this.backend = typeof opts.threads === 'function' ? opts.threads(this) : opts.threads;
    this.#zstd = opts.zstd;
    this.#zstdReady = opts.zstd?.compress
      ? Promise.resolve()
      : nodeZstdCodec().then((c) => {
          if (c) this.#zstd = { ...c, ...(opts.zstd ?? {}) };
        });
  }

  get address() {
    return normalizeId(this.wallet.address);
  }

  // ---------- login (5.2, 8.3) ----------

  /** One wallet prompt: a session key that signs every message and request until it expires. */
  async connect(): Promise<SessionAuthority> {
    const type = this.#opts.auth?.type ?? (this.backend.kind === 'sui' ? AuthType.SealSession : AuthType.Session);
    if (type === AuthType.SealSession) {
      const packageId = this.#opts.auth?.packageId ?? this.#opts.verify?.packageId;
      const suiClient = this.#opts.auth?.suiClient ?? this.#opts.verify?.suiClient;
      if (!packageId || !suiClient) throw new Error('seal-session login needs auth.packageId and auth.suiClient');
      this.session = await createSealSessionDelegation(this.wallet, { packageId, suiClient });
    } else {
      // The delegation names the package so it can't be replayed on another network (5.2).
      // Configured, or else the package the default gateway serves.
      const packageId = this.#opts.auth?.packageId ?? this.#opts.verify?.packageId ?? (await this.#httpFor(this.#opts.gatewayUrl).info()).package?.original_id;
      if (!packageId) throw new Error('session login needs auth.packageId, or a gateway whose /v1/info names its package');
      this.session = await createSessionDelegation(this.wallet, { packageId, ttlMs: this.#opts.auth?.ttlMs });
    }
    // A wallet scheme v1 doesn't know is refused here, before any gateway sees it (5.2).
    try {
      assertSendableSession(this.session);
    } catch (e) {
      this.session = undefined;
      throw e;
    }
    // A zkLogin session ends when its max_epoch does, if that comes first (ADR 0002).
    const sig = sessionWalletSignature(this.session);
    const suiClient = this.#opts.auth?.suiClient ?? this.#opts.verify?.suiClient;
    if (holdsZkLogin(sig) && suiClient) {
      const end = await zkLoginSessionEndMs(sig, suiClient);
      if (end !== undefined && end < this.session.expiresAtMs) this.session = { ...this.session, expiresAtMs: end };
    }
    return this.session;
  }

  /** Reuses a session the app kept, if it hasn't expired. */
  useSession(s: SessionAuthority) {
    if (normalizeId(s.sender) !== this.address) throw new Error('session belongs to another address');
    this.session = assertSendableSession(s);
  }

  get sessionValid() {
    return !!this.session && this.session.expiresAtMs > Date.now() + 30_000;
  }

  #historySource?: SuiHistory | null;

  /** Where zkLogin senders are checked (ADR 0002). */
  #suiHistory(): SuiHistory | undefined {
    if (this.#historySource === undefined) {
      const h = this.#opts.verify?.history;
      const network = this.#opts.verify?.suiClient?.network as string | undefined;
      const url = typeof h === 'string' ? h : h === undefined && network && network in SUI_GRAPHQL_URLS ? SUI_GRAPHQL_URLS[network as keyof typeof SUI_GRAPHQL_URLS] : undefined;
      this.#historySource = url ? suiGraphQLHistory(url, { fetch: this.#opts.fetch }) : typeof h === 'object' ? h : null;
    }
    return this.#historySource ?? undefined;
  }

  /**
   * A zkLogin session goes only to gateways that list `zklogin` (7.2, ADR 0002).
   * Otherwise the gateway would refuse it: say which one, so the app can.
   */
  async #checkWalletAccepted(http: GatewayHttp, url: string) {
    if (!this.session || !holdsZkLogin(sessionWalletSignature(this.session))) return;
    const info = await http.info();
    if (!info.accepts?.wallet_schemes?.includes('zklogin')) {
      throw new UnsupportedWalletError('zklogin', `gateway ${info.gateway} at ${url} doesn't accept zkLogin wallets yet. Its thread admins can move the thread to a gateway that does.`);
    }
  }

  /**
   * Under a zkLogin session, a gateway's `expired` or `bad_signature` on the
   * session means its login has lapsed: past max_epoch, or Sui dropped the
   * provider key (ADR 0002, Decision 3). Drops the session, so the app signs in again.
   */
  #zkLoginLapsed(code: string | undefined): boolean {
    if (code !== 'expired' && code !== 'bad_signature') return false;
    if (!this.session || !holdsZkLogin(sessionWalletSignature(this.session))) return false;
    this.session = undefined;
    return true;
  }

  #requireSession(): SessionAuthority {
    if (!this.sessionValid) throw new SessionExpiredError();
    return this.session!;
  }

  // ---------- gateways (8) ----------

  gateways = {
    /** /v1/info at a URL: its gateway ID, formats and limits. */
    info: (url: string): Promise<GatewayInfo> => this.#httpFor(url).info(),
    /** Adds a URL for a gateway ID, once /v1/info at that URL reports the ID. */
    remember: async (gatewayId: string, url: string) => {
      const info = await this.#httpFor(url).info();
      if (normalizeId(info.gateway) !== normalizeId(gatewayId)) throw new Error(`${url} reports gateway ${info.gateway}, not ${gatewayId}`);
      await this.#checkGatewayProof(url, info);
      this.#urls.set(normalizeId(gatewayId), url);
    },
    /** The URL for a gateway ID, or undefined if the app has to ask the user. */
    urlFor: async (gatewayId: string): Promise<string | undefined> => {
      const id = normalizeId(gatewayId);
      if (this.#urls.has(id)) return this.#urls.get(id);
      const known = Object.entries(this.#opts.gateways ?? {}).filter(([k]) => normalizeId(k) === id).map(([, url]) => url);
      for (const url of [this.#opts.gatewayUrl, ...known]) {
        const info = await this.#httpFor(url).info().catch(() => undefined);
        if (info && normalizeId(info.gateway) === id) {
          this.#urls.set(id, url);
          return url;
        }
      }
      return undefined;
    },
    /** The gateway ID at the configured gateway URL: where new threads are homed. */
    defaultId: async () => normalizeId((await this.#httpFor(this.#opts.gatewayUrl).info()).gateway),
  };

  #proofs = new Map<string, { at: number; check: Promise<void> }>();

  /**
   * Before publishing to a URL: the gateway's /v1/info proof, signed by its
   * GatewayCap's owner, names this URL (7.2). Rechecked hourly. A gateway in
   * unanchored dev mode has no cap on chain, so there's nothing to check.
   */
  #checkGatewayProof(url: string, info: GatewayInfo): Promise<void> {
    if (isUnanchored(info)) return Promise.resolve();
    const suiClient = this.#opts.verify?.suiClient ?? this.#opts.auth?.suiClient;
    if (!suiClient) {
      if (this.#opts.verify?.allowUnprovenGateway) return Promise.resolve();
      return Promise.reject(new GatewayProofError(url, 'no Sui client to read the GatewayCap owner with'));
    }
    const hit = this.#proofs.get(url);
    if (hit && Date.now() - hit.at < 3600_000) return hit.check;
    const originalPackageId = this.#opts.verify?.packageId ?? this.#opts.auth?.packageId;
    const check = verifyUrlProof(info, url, { suiClient, originalPackageId }).then((r) => {
      if (!r.ok) throw new GatewayProofError(url, r.reason);
    });
    check.catch(() => this.#proofs.delete(url));
    this.#proofs.set(url, { at: Date.now(), check });
    return check;
  }

  #httpFor(url: string): GatewayHttp {
    let h = this.#http.get(url);
    if (!h) {
      h = new GatewayHttp(url, { fetch: this.#opts.fetch });
      this.#http.set(url, h);
    }
    return h;
  }

  async #homeHttp(thread: ThreadInfo) {
    const home = homeGateway(thread);
    const url = await this.gateways.urlFor(home.gateway);
    if (!url) throw new NoGatewayUrlError(home.gateway);
    const http = this.#httpFor(url);
    await this.#checkWalletAccepted(http, url);
    return { http, home, url };
  }

  async #readHttp(thread: ThreadInfo) {
    if (this.#opts.readGatewayUrl) {
      const http = this.#httpFor(this.#opts.readGatewayUrl);
      await this.#checkWalletAccepted(http, this.#opts.readGatewayUrl);
      return { http, gatewayId: normalizeId((await http.info()).gateway) };
    }
    const { http, home } = await this.#homeHttp(thread);
    return { http, gatewayId: home.gateway };
  }

  #authorizer(gatewayId: string) {
    return (req: { method: string; path: string; body?: Uint8Array }) => buildRequestAuth(this.#requireSession(), { gateway: gatewayId, ...req });
  }

  // ---------- threads (6.1) ----------

  threads = {
    get: (threadId: string, opts?: { refresh?: boolean }) => this.backend.source.getThread(threadId, opts),
    list: async (): Promise<ThreadInfo[]> => (this.backend.listThreads ? this.backend.listThreads() : []),
    /** Creates a thread homed on the configured gateway, unless `gateway` names another. */
    create: async (input: Omit<CreateThreadInput, 'gateway'> & { gateway?: string }) => {
      if (!this.backend.admin) throw new Error('this backend cannot create threads');
      const gateway = input.gateway ?? (await this.gateways.defaultId());
      return this.backend.admin.create({ ...input, gateway });
    },
    addMembers: (threadId: string, addresses: string[]) => this.#admin().addMembers(threadId, addresses),
    removeMembers: (threadId: string, addresses: string[]) => this.#admin().removeMembers(threadId, addresses),
    /** `members-ou` threads: attach Armature OUs, whose boards become members (6.1). */
    addOus: (threadId: string, ous: string[]) => {
      const a = this.#admin();
      if (!a.addOus) throw new Error('this backend has no OU members');
      return a.addOus(threadId, ous);
    },
    /**
     * An OU's `ou` threads made with `nonce` by any of `creators`, oldest first. Pass
     * the OU's board, past members included, and `ouThreadNonce(ou, name)` (6.1).
     */
    findOu: (ou: string, creators: string[], nonce: bigint) => {
      if (!this.backend.findOuThreads) throw new Error('this backend has no OU threads');
      return this.backend.findOuThreads(ou, creators, nonce);
    },
    /**
     * A stake-voting OU's `ou-stake` thread `name` at `minPower` (default 0: the
     * OU's `min_vote_power` alone), or undefined if nobody has created it. One
     * read: the ID is derived from the three (ADR 0001).
     */
    findOuStake: (ou: string, name: string, minPower?: bigint) => {
      if (!this.backend.findOuStakeThread) throw new Error('this backend has no ou-stake threads');
      return this.backend.findOuStakeThread(ou, name, minPower);
    },
    /** Checks IDs offered as OUs: the deployment's `ou::OU` exactly, its epoch, and whether `address` is on its board. */
    describeOus: (ous: string[], address?: string) => {
      if (!this.backend.describeOus) throw new Error('this backend has no OU members');
      return this.backend.describeOus(ous, address);
    },
    /** `members-ou` threads: detach OUs and rotate the key in the same step (6.1). */
    removeOus: (threadId: string, ous: string[]) => {
      const a = this.#admin();
      if (!a.removeOus) throw new Error('this backend has no OU members');
      return a.removeOus(threadId, ous);
    },
    /** The listed addresses that are members now (OU boards are checked live, so they aren't listed). */
    listMembers: async (threadId: string) => {
      const t = await this.backend.source.getThread(threadId);
      return this.backend.source.listMembers ? this.backend.source.listMembers(t) : [];
    },
    /** Membership now, cached for a minute. */
    membership: (thread: ThreadInfo, address: string) => this.#membership(thread, address),
    /** Can this user get the thread's latest key? */
    canRead: async (threadId: string): Promise<{ ok: true } | { ok: false; reason: string }> => {
      try {
        const t = await this.backend.source.getThread(threadId);
        await this.backend.keys.getKey(t, t.keyCount - 1);
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }
    },
  };

  #admin() {
    if (!this.backend.admin) throw new Error('this backend cannot change threads');
    return this.backend.admin;
  }

  #membership(thread: ThreadInfo, address: string): Promise<Membership> {
    const k = `${thread.threadId}:${normalizeId(address)}`;
    const hit = this.#members.get(k);
    if (hit && Date.now() - hit.at < 60_000) return hit.m;
    const m = this.backend.source.membership(thread, address);
    this.#members.set(k, { at: Date.now(), m });
    return m;
  }

  // ---------- messages (8.1, 8.2) ----------

  messages = {
    /**
     * Encrypts, signs and sends one message, with any attachments in the same
     * bundle. The position is provisional until the quilt is sealed.
     */
    send: (threadId: string, input: SendInput) => this.#send(threadId, input),
    /** Recent history from the read gateway, oldest first, verified and decrypted. */
    history: (threadId: string, q: HistoryQuery = {}) => this.#history(threadId, q),
    /** One reply chain, oldest first. */
    replies: (threadId: string, msgId: string, q: Omit<HistoryQuery, 'replyTo'> = {}) => this.#history(threadId, { ...q, replyTo: msgId }),
    /** Live messages over WebSocket, verified and decrypted. Returns an unsubscribe function. */
    subscribe: (threadIds: string[], handlers: SubscribeHandlers, opts: { after?: Record<string, string> } = {}) => this.#subscribe(threadIds, handlers, opts),
    /** Opens one stored message record, as the stream and history do. */
    open: async (threadId: string, record: string | Uint8Array, meta: SealMeta = { status: 'accepted' }) => readMessageRecord(record, meta, await this.#readCtx(threadId)),
    /**
     * Reads sealed messages straight from Walrus, without trusting a gateway for
     * content (8.2): fetches each pack once by its QuiltPatchId from the
     * aggregator, takes each message from its slot, and verifies and decrypts it.
     * Items come from the feed's or the stream's `sealed` frames (see
     * `walrusItems`), a sealed history item, or an indexer. With a position, the
     * record must be at it.
     */
    fromWalrus: (threadId: string, items: WalrusItem[]) => this.#fromWalrus(threadId, items),
    /** Sends every queued outbox message again, except ones a gateway asked to wait. Safe: resends reuse their msg_id. */
    retryPending: () => Promise.all(this.outbox.pending().filter((e) => !e.retryAt || e.retryAt <= Date.now()).map((e) => this.#deliver(e.msgId))),
  };

  async #send(threadId: string, input: SendInput): Promise<SendResult> {
    const thread = await this.backend.source.getThread(threadId);
    const { http, home } = await this.#homeHttp(thread);
    const info = await http.info();
    if (normalizeId(info.gateway) !== home.gateway) throw new Error(`gateway at ${http.baseUrl} is ${info.gateway}, but the thread's home gateway is ${home.gateway}`);
    await this.#checkGatewayProof(http.baseUrl, info);
    this.#requireSession();

    const source: OutboxSource = {
      text: input.text,
      format: input.format ?? TextFormat.Markdown,
      mentions: (input.mentions ?? []).map((p) => ({ type: p.type, id: toB64url(p.id) })),
      files: (input.attachments ?? []).map((f) => ({ name: f.name, mime: f.mime, bytes: toB64url(f.bytes) })),
    };
    const msgId = toB64url(newMsgId());
    this.outbox.put({ msgId, threadId: thread.threadId, state: 'queued', createdAtMs: Date.now(), attempts: 0, draft: await this.#compose(msgId, source, info, input.replyTo) });
    return this.#deliver(msgId);
  }

  /** Encodes the content and encrypts the chunks for one msg_id. */
  async #compose(msgId: string, source: OutboxSource, info: GatewayInfo, replyTo?: string): Promise<OutboxEntry['draft']> {
    const files = source.files.map((f) => ({ name: f.name, mime: f.mime, bytes: fromB64url(f.bytes) }));
    const prepared = await prepareAttachments(fromB64url(msgId), files, info.limits?.chunk_bytes ?? Limits.chunkBytes);
    const maxBundle = Number(info.limits?.max_bundle_bytes ?? Limits.maxBundleBytes);
    const chunkTotal = prepared.records.reduce((n, r) => n + r.length, 0);
    if (chunkTotal > maxBundle) throw new BundleTooLargeError(chunkTotal, maxBundle);
    const content = encodeTextContent({ format: source.format, text: source.text, attachments: prepared.refs, mentions: source.mentions.map((p): Principal => ({ type: p.type, id: fromB64url(p.id) })) });
    if (content.length > MAX_CONTENT_BYTES) throw new ContentTooLargeError(content.length);
    return { content: toB64url(content), replyTo, chunkRecords: prepared.records.map(toB64url), source };
  }

  #deliver(msgId: string): Promise<SendResult> {
    const running = this.#sending.get(msgId);
    if (running) return running;
    const p = this.#deliverOnce(msgId).finally(() => this.#sending.delete(msgId));
    this.#sending.set(msgId, p);
    return p;
  }

  async #deliverOnce(msgId: string, retry = false, refused?: string): Promise<SendResult> {
    const e = this.outbox.get(msgId);
    if (!e) throw new Error(`not in the outbox: ${msgId}`);
    if (e.state !== 'queued') return { msgId, position: e.position, state: e.state, error: e.error };
    let thread = await this.backend.source.getThread(e.threadId, { refresh: retry });
    const { http, home } = await this.#homeHttp(thread);
    const chunks = e.draft.chunkRecords.map(fromB64url);

    // Re-sign when the envelope is near the gateway's clock window, or the thread changed under it.
    if (retry || !e.envelope || !e.envelopeCreatedAtMs || Date.now() - e.envelopeCreatedAtMs > RESIGN_AFTER_MS) {
      // The key version and envelope extensions the thread's scope asks for: on an `ou-stake` thread,
      // the newest key the sender can open and, through an OU delegate, `via` (ADR 0001).
      let ext: SendPlan['ext'] = [];
      let keyVersion: number;
      if (this.backend.prepareSend) {
        ({ thread, keyVersion, ext } = await this.backend.prepareSend(thread, { refused }));
      } else {
        thread = (await this.backend.prepareToSend?.(thread)) ?? thread;
        keyVersion = thread.keyCount - 1;
      }
      if (keyVersion < 0) throw new Error('thread has no key yet');
      const key = await this.backend.keys.getKey(thread, keyVersion);
      await this.#zstdReady;
      const info = await http.info();
      const createdAtMs = Date.now();
      const { bytes } = await sealEnvelope(
        {
          gateway: home.gateway,
          threadId: thread.threadId,
          msgId: fromB64url(e.msgId),
          createdAtMs,
          replyTo: e.draft.replyTo ? fromB64url(e.draft.replyTo) : null,
          keyVersion,
          key,
          content: fromB64url(e.draft.content),
          chunks: chunks.map((r) => ({ size: r.length, digest: chunkDigest(r) })),
          ext,
          zstd: this.#zstd,
          maxEnvelopeBytes: info.limits?.max_envelope_bytes,
        },
        this.#requireSession(),
      );
      this.outbox.update(msgId, { envelope: toB64url(bytes), envelopeCreatedAtMs: createdAtMs });
    }

    const entry = this.outbox.get(msgId)!;
    this.outbox.update(msgId, { attempts: entry.attempts + 1 });
    try {
      const r = await http.submit(fromB64url(entry.envelope!), chunks);
      this.outbox.update(msgId, { state: 'accepted', position: r.position, receivedAtMs: r.receivedAtMs, acceptedAtMs: Date.now(), error: undefined, retryAt: undefined });
      return { msgId, position: r.position, state: 'accepted' };
    } catch (err) {
      if (err instanceof GatewayUnreachableError) {
        const error = { code: 'unreachable', message: err.message };
        this.outbox.update(msgId, { error });
        return { msgId, state: 'queued', error };
      }
      if (err instanceof GatewayError) {
        // Another sender already used this msg_id on this gateway (7.2): start over under a new one.
        if (err.code === 'msg_id_taken' && !retry && entry.draft.source) {
          const fresh = toB64url(newMsgId());
          const draft = await this.#compose(fresh, entry.draft.source, await http.info(), entry.draft.replyTo);
          this.outbox.remove(msgId);
          this.outbox.put({ ...entry, msgId: fresh, draft, envelope: undefined, envelopeCreatedAtMs: undefined, attempts: 0, error: undefined });
          return this.#deliverOnce(fresh, true);
        }
        // Errors a fresh envelope or a fresh read of the thread can fix: re-sign and retry once (5.12, 8.1).
        if (!retry && ['expired', 'stale_key', 'wrong_gateway'].includes(err.code)) {
          if (err.code === 'wrong_gateway' && err.homeGateway && err.homeGatewayUrl) {
            await this.gateways.remember(err.homeGateway, err.homeGatewayUrl).catch(() => undefined);
          }
          return this.#deliverOnce(msgId, true, err.code);
        }
        // The zkLogin login behind the session lapsed. The message waits for the next sign-in.
        if (this.#zkLoginLapsed(err.code)) {
          const error = { code: 'session_expired', message: `${err.message}. Sign in again.` };
          this.outbox.update(msgId, { error });
          return { msgId, state: 'queued', error };
        }
        // Just after create, the gateway may not have the Thread yet (7.2). Ask once more.
        if (!retry && err.code === 'not_member') {
          await sleep(NOT_MEMBER_RETRY_MS);
          await this.backend.source.getThread(entry.threadId, { refresh: true }).catch(() => undefined);
          return this.#deliverOnce(msgId, true);
        }
        // 429 covers a burst, a day's quota and the gateway's daily budget (7.7). Retry-After says when to try again.
        const retryable = ['rate_limited', 'paused'].includes(err.code) || err.status >= 500;
        const error = { code: err.code, message: err.message, retryAfterMs: err.retryAfterMs };
        const retryAt = err.retryAfterMs !== undefined ? Date.now() + err.retryAfterMs : undefined;
        this.outbox.update(msgId, retryable ? { error, retryAt } : { state: 'failed', error, retryAt: undefined });
        return { msgId, state: retryable ? 'queued' : 'failed', error };
      }
      throw err;
    }
  }

  async #readCtx(threadId: string) {
    const thread = await this.backend.source.getThread(threadId);
    return {
      thread,
      keys: this.backend.keys,
      source: this.backend.source,
      membership: (t: ThreadInfo, a: string) => this.#membership(t, a),
      packageId: this.#opts.verify?.packageId,
      suiClient: this.#opts.verify?.suiClient,
      history: this.#suiHistory(),
      zstd: this.#zstd,
    };
  }

  async #history(threadId: string, q: HistoryQuery) {
    const ctx = await this.#readCtx(threadId);
    const { http, gatewayId } = await this.#readHttp(ctx.thread);
    const page = await http.threadMessages(ctx.thread.threadId, { limit: 50, ...q }, this.#authorizer(gatewayId)).catch((e) => {
      if (e instanceof GatewayError && this.#zkLoginLapsed(e.code)) throw new SessionExpiredError();
      throw e;
    });
    const opened = await Promise.all(page.messages.map(async (m) => readMessageRecord(m.record, await this.#sealMeta(m), ctx)));
    // The same (sender, msg_id) can sit in two terms after a move. Keep the earliest (5.5).
    const seen = new Set<string>();
    const messages = opened
      .filter((m): m is QuiltMessage => !!m)
      .sort((a, b) => comparePositions(a, b))
      .filter((m) => m.msgId === '?' || (!seen.has(`${m.sender}:${m.msgId}`) && !!seen.add(`${m.sender}:${m.msgId}`)));
    return { messages, next: page.next, includesUnsealed: page.includes_unsealed, gaps: findGaps(messages.map((m) => ({ term: m.term, seq: m.seq }))) };
  }

  #announcements = new Map<string, Promise<Announcement[]>>();
  #firstSeen = new Map<string, string>();

  /**
   * Status, and for a sealed message the announcement it came with: read from
   * the QuiltSealed event of `tx_digest` on Sui, never from the gateway (5.5, 8.2).
   * Without a Sui client or package (dev mode), the effective time stays received_at_ms.
   */
  async #sealMeta(item: { status: string; quilt_patch_id?: string; slot?: SlotJson; blob_id?: string; tx_digest?: string }): Promise<SealMeta> {
    const meta: SealMeta = { status: item.status, quiltPatchId: item.quilt_patch_id, slot: item.slot ? { pack: Number(item.slot.pack), index: Number(item.slot.index) } : undefined };
    const suiClient = this.#opts.verify?.suiClient;
    const pkg = this.#opts.verify?.packageId;
    if (item.status !== 'sealed' || !suiClient || !pkg) return meta;
    // With a chain to check against, a seal without its announcement's digest isn't confirmed (8.2).
    if (!item.tx_digest) return { ...meta, status: 'accepted' };
    const digest = item.tx_digest;
    let p = this.#announcements.get(digest);
    if (!p) {
      p = readAnnouncements(suiClient, digest, pkg, { waitMs: ANNOUNCEMENT_WAIT_MS });
      this.#announcements.set(digest, p);
      // Keep only answers that found an announcement, so a later read can try again.
      p.then(
        (a) => a.length || this.#announcements.delete(digest),
        () => this.#announcements.delete(digest),
      );
    }
    const all = await p.catch(() => [] as Announcement[]);
    const a = all.find((x) => !item.blob_id || x.blobId === item.blob_id);
    if (!a) return { ...meta, status: 'accepted' }; // no announcement on chain for it: the seal isn't confirmed
    meta.announcedAtMs = a.announcedAtMs;
    meta.announcedBy = a.gateway;
    return meta;
  }

  async #subscribe(threadIds: string[], handlers: SubscribeHandlers, opts: { after?: Record<string, string> }) {
    const byUrl = new Map<string, { gatewayId: string; threads: string[] }>();
    for (const id of threadIds) {
      const thread = await this.backend.source.getThread(id);
      const { http, gatewayId } = await this.#readHttp(thread);
      const g = byUrl.get(http.baseUrl) ?? { gatewayId, threads: [] };
      g.threads.push(thread.threadId);
      byUrl.set(http.baseUrl, g);
    }
    const unsubs: (() => void)[] = [];
    for (const [url, g] of byUrl) {
      const s = this.#streams.get(url) ?? this.#openStream(url, g.gatewayId);
      s.handlers.add(handlers);
      for (const t of g.threads) s.threads.set(t, (s.threads.get(t) ?? 0) + 1);
      s.stream.subscribe(g.threads.map((t) => ({ threadId: t, after: opts.after?.[t] })));
      unsubs.push(() => {
        s.handlers.delete(handlers);
        const drop: string[] = [];
        for (const t of g.threads) {
          const n = (s.threads.get(t) ?? 1) - 1;
          if (n <= 0) {
            s.threads.delete(t);
            drop.push(t);
          } else s.threads.set(t, n);
        }
        if (drop.length) s.stream.unsubscribe(drop);
        if (s.handlers.size === 0) {
          s.stream.close();
          this.#streams.delete(url);
        }
      });
    }
    return () => unsubs.forEach((u) => u());
  }

  #openStream(url: string, gatewayId: string): StreamEntry {
    const http = this.#httpFor(url);
    const wsUrl = http.wsUrl('/v1/stream');
    const handlers = new Set<SubscribeHandlers>();
    const stream = new GatewayStream({
      url: wsUrl,
      WebSocket: this.#opts.WebSocket,
      auth: () => buildRequestAuth(this.#requireSession(), { gateway: gatewayId, method: 'GET', path: new URL(wsUrl).pathname }),
      handlers: {
        onMessage: (f) => void this.#onFrame(f, handlers),
        onSealed: (f) => {
          for (const m of f.messages) if (this.outbox.get(m.msg_id)) this.outbox.update(m.msg_id, { state: 'sealed', quiltPatchId: m.quilt_patch_id, slot: m.slot });
          handlers.forEach((h) => h.onSealed?.(f));
        },
        onThread: (f) => {
          void this.backend.source.getThread(f.thread_id, { refresh: true }).catch(() => undefined);
          handlers.forEach((h) => h.onThread?.(f));
        },
        onState: (st, d) => handlers.forEach((h) => h.onState?.(st, d)),
        onError: (f) => {
          const lapsed = this.#zkLoginLapsed(f.code);
          handlers.forEach((h) => h.onError?.(lapsed ? { ...f, code: 'session_expired' } : f));
        },
        onEnded: (threadId, f) => handlers.forEach((h) => h.onEnded?.(threadId, f)),
      },
    }).connect();
    const entry: StreamEntry = { stream, handlers, threads: new Map() };
    this.#streams.set(url, entry);
    return entry;
  }

  async #onFrame(f: MessageFrame, handlers: Set<SubscribeHandlers>) {
    try {
      // The frame's position places a record this reader can't decode, so it shows as unsupported there (5.9).
      let place: { term: number; seq: bigint } | undefined;
      try {
        place = parsePosition(f.position);
      } catch {
        place = undefined;
      }
      const m = await readMessageRecord(f.record, await this.#sealMeta(f), await this.#readCtx(f.thread_id), place);
      if (!m) return;
      // A second copy of (sender, msg_id) at a later position is hidden; the earliest one counts (5.5).
      const key = `${m.threadId}:${m.sender}:${m.msgId}`;
      const first = this.#firstSeen.get(key);
      if (m.msgId !== '?' && first && comparePositions(parsePosition(first), m) < 0) return;
      this.#firstSeen.set(key, m.position);
      handlers.forEach((h) => h.onMessage(m));
    } catch (e) {
      handlers.forEach((h) => h.onError?.({ code: 'client_error', message: (e as Error).message, thread_id: f.thread_id }));
    }
  }

  async #fromWalrus(threadId: string, items: WalrusItem[]): Promise<QuiltMessage[]> {
    const agg = this.#opts.aggregatorUrl?.replace(/\/+$/, '');
    if (!agg) throw new Error('reading from Walrus needs aggregatorUrl');
    const ctx = await this.#readCtx(threadId);
    const packs = new Map<string, Promise<Uint8Array>>();
    const fetchPack = (id: string) => {
      let p = packs.get(id);
      if (!p) {
        p = (this.#opts.fetch ?? fetch)(`${agg}/v1/blobs/by-quilt-patch-id/${encodeURIComponent(id)}`).then(async (res) => {
          if (!res.ok) throw new Error(`aggregator: ${res.status} for pack ${id}`);
          return new Uint8Array(await res.arrayBuffer());
        });
        packs.set(id, p);
      }
      return p;
    };
    const out = await Promise.all(
      items.map(async (it) => {
        const record = messageAt(await fetchPack(it.quilt_patch_id), Number(it.slot.index));
        const place = it.position ? { ...parsePosition(it.position), msgId: it.msg_id } : undefined;
        return readMessageRecord(record, await this.#sealMeta({ ...it, status: 'sealed' }), ctx, place);
      }),
    );
    return out.filter((m): m is QuiltMessage => !!m).sort(comparePositions);
  }

  // ---------- attachments (5.10, 8.2) ----------

  attachments = {
    /** Fetches, checks and decrypts one attachment: from the home gateway until sealed, then from Walrus. */
    download: async (msg: QuiltMessage, attachmentIndex: number): Promise<{ bytes: Bytes; name: string; mime: string }> => {
      const ref = msg.internal?.attachmentRefs[attachmentIndex];
      if (!ref || !msg.internal) throw new Error('no such attachment');
      const thread = await this.backend.source.getThread(msg.threadId);
      const http = await this.#homeHttp(thread)
        .then((h) => h.http)
        .catch(() => this.#httpFor(this.#opts.readGatewayUrl ?? this.#opts.gatewayUrl));
      let blobId: string | undefined;
      const fetchChunk = async (index: number) => {
        try {
          return await http.chunk(msg.msgId, index);
        } catch (e) {
          if (!this.#opts.aggregatorUrl) throw e;
          blobId ??= (await http.messageStatus(msg.msgId))?.sealed?.blob_id;
          if (!blobId) throw e;
          const name = chunkName(msg.internal!.msgIdBytes, index);
          const res = await (this.#opts.fetch ?? fetch)(`${this.#opts.aggregatorUrl.replace(/\/+$/, '')}/v1/blobs/by-quilt-id/${blobId}/${encodeURIComponent(name)}`);
          if (!res.ok) throw new Error(`aggregator: ${res.status}`);
          return new Uint8Array(await res.arrayBuffer());
        }
      };
      const bytes = await decryptAttachment(msg.internal.msgIdBytes, msg.internal.envelopeChunks, ref, fetchChunk);
      return { bytes, name: ref.name, mime: ref.mime };
    },
  };

  close() {
    for (const s of this.#streams.values()) s.stream.close();
    this.#streams.clear();
  }
}
