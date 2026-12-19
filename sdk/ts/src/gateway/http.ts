// HTTP client for any conforming gateway (spec 7.2).

import { type Bytes, toB64url, utf8 } from '../bytes.ts';
import { HEADER_AUTH, INFO_PROTOCOL } from '../names.ts';

export type GatewayInfo = {
  protocol: string;
  api_versions: number[];
  gateway: string;
  package?: { original_id: string; current_id: string; version: string };
  roles: string[];
  accepts?: {
    envelope_versions?: number[];
    auth?: string[];
    /** Wallet signature schemes it takes in delegations and wallet auth (5.2). A zkLogin session goes only where this lists `zklogin`. */
    wallet_schemes?: string[];
    scopes?: string[];
    ciphers?: string[];
    compression?: string[];
    request_auth_versions?: number[];
  };
  writes?: { record_types?: Record<string, number[]>; filter_types?: string[] };
  feed?: { ws?: string; nats?: string; retention_ms?: string; relays?: string[] };
  sealing?: { max_wait_ms?: string; max_quilt_bytes?: string; directory_interval_ms?: string; dir_buckets?: number; retention_epochs?: number; renewal?: string };
  limits?: { max_envelope_bytes?: number; max_bundle_bytes?: string | number; chunk_bytes?: number; clock_skew_ms?: string };
  pricing?: { model: string; unit?: string };
  rate_limits?: Record<string, unknown>;
  [k: string]: unknown;
};

export type SubmitResult = { msgId: string; position: string; receivedAtMs: string; duplicate: boolean };

/** Where a sealed message is: pack p<pack> of its quilt, and its index in the pack (5.6). */
export type SlotJson = { pack: number; index: number };

export type MessageStatus = {
  status: 'accepted' | 'sealed' | string;
  position: string;
  record: string;
  /** `quilt_patch_id` is the pack's, and `slot` is where the message is in it (7.2). */
  sealed?: { blob_id: string; quilt_patch_id: string; slot?: SlotJson; tx_digest: string; end_epoch: string };
};

/** Sealed items also name the pack, the slot, the quilt's blob and the transaction that announced it (7.2). */
export type ThreadPageItem = { record: string; status: 'accepted' | 'sealed' | string; quilt_patch_id?: string; slot?: SlotJson; blob_id?: string; tx_digest?: string };
export type ThreadPage = { messages: ThreadPageItem[]; includes_unsealed: boolean; next?: string };

export type HistoryQuery = { before?: string; after?: string; limit?: number; replyTo?: string };

/** Builds a Quilt-Auth value for one request. */
export type RequestAuthorizer = (req: { method: string; path: string; body?: Uint8Array }) => Promise<string>;

/** An error response from a gateway, with the spec's error code (7.2). */
export class GatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body?: any,
    readonly retryAfterMs?: number,
  ) {
    super(`${code} (${status}): ${message}`);
  }
  get homeGateway(): string | undefined {
    return this.body?.error?.home_gateway;
  }
  get homeGatewayUrl(): string | undefined {
    return this.body?.error?.home_gateway_url;
  }
}

/** The gateway couldn't be reached at all. Safe to retry: resends reuse the msg_id. */
export class GatewayUnreachableError extends Error {}

function retryAfterMs(h: string | null): number | undefined {
  if (!h) return undefined;
  const s = Number(h);
  if (Number.isFinite(s)) return s * 1000;
  const t = Date.parse(h);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : undefined;
}

export class GatewayHttp {
  readonly baseUrl: string;
  #fetch: typeof fetch;
  #apiKey?: string;
  #info?: Promise<GatewayInfo>;

  constructor(baseUrl: string, opts: { fetch?: typeof fetch; apiKey?: string } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.#fetch = opts.fetch ?? ((...a) => globalThis.fetch(...a));
    this.#apiKey = opts.apiKey;
  }

  url(path: string) {
    return new URL(this.baseUrl + path);
  }

  /** The WebSocket URL for a path, ws:// or wss:// to match the base URL. */
  wsUrl(path = '/v1/stream') {
    const u = this.url(path);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return u.toString();
  }

  async #request(method: string, path: string, init: { body?: BodyInit; bodyBytes?: Uint8Array; headers?: Record<string, string>; auth?: RequestAuthorizer } = {}) {
    const u = this.url(path);
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (this.#apiKey) headers.Authorization = `Bearer ${this.#apiKey}`;
    if (init.auth) headers[HEADER_AUTH] = await init.auth({ method, path: u.pathname + u.search, body: init.bodyBytes });
    let res: Response;
    try {
      res = await this.#fetch(u, { method, headers, body: init.body });
    } catch (e) {
      throw new GatewayUnreachableError(`${this.baseUrl} unreachable: ${(e as Error).message}`);
    }
    return res;
  }

  static async errorFrom(res: Response): Promise<GatewayError> {
    let body: any;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    const code = body?.error?.code ?? `http_${res.status}`;
    return new GatewayError(res.status, code, body?.error?.message ?? res.statusText, body, retryAfterMs(res.headers.get('Retry-After')));
  }

  /** GET /v1/info, cached. Tells the client which gateway a URL belongs to and what it accepts. */
  info(refresh = false): Promise<GatewayInfo> {
    if (!this.#info || refresh) {
      this.#info = (async () => {
        const res = await this.#request('GET', '/v1/info');
        if (!res.ok) throw await GatewayHttp.errorFrom(res);
        const info = (await res.json()) as GatewayInfo;
        if (info.protocol !== INFO_PROTOCOL) throw new Error(`${this.baseUrl} is not a Voidwire Msg gateway`);
        return info;
      })();
      this.#info.catch(() => (this.#info = undefined));
    }
    return this.#info;
  }

  /**
   * POST /v1/messages. JSON without attachments; multipart with them, the bundle
   * JSON first and then each chunk record in envelope order. A 409 `duplicate`
   * is a success: the gateway already has this msg_id and returns its position.
   */
  async submit(envelope: Uint8Array, chunks: Uint8Array[] = []): Promise<SubmitResult> {
    const json = JSON.stringify({ envelope: toB64url(envelope) });
    let res: Response;
    if (chunks.length === 0) {
      res = await this.#request('POST', '/v1/messages', { body: json, headers: { 'Content-Type': 'application/json' } });
    } else {
      const form = new FormData();
      form.append('bundle', new Blob([json], { type: 'application/json' }));
      chunks.forEach((c, i) => form.append(`chunk.${i}`, new Blob([c as Bytes], { type: 'application/octet-stream' }), `chunk.${i}`));
      res = await this.#request('POST', '/v1/messages', { body: form });
    }
    if (res.status === 202 || res.status === 200) return { ...(await parseSubmit(res)), duplicate: false };
    const err = await GatewayHttp.errorFrom(res);
    // The spec doesn't say whether a duplicate's position sits beside `error` or inside it. Accept both.
    const dup = err.body?.position ? err.body : err.body?.error;
    if (err.code === 'duplicate' && dup?.position) {
      return { msgId: dup.msg_id, position: dup.position, receivedAtMs: dup.received_at_ms, duplicate: true };
    }
    throw err;
  }

  async messageStatus(msgId: string): Promise<MessageStatus | null> {
    const res = await this.#request('GET', `/v1/messages/${msgId}`);
    if (res.status === 404) return null;
    if (!res.ok) throw await GatewayHttp.errorFrom(res);
    return res.json();
  }

  /** An unsealed chunk from the home gateway: raw Record bytes. */
  async chunk(msgId: string, index: number): Promise<Bytes> {
    const res = await this.#request('GET', `/v1/messages/${msgId}/chunks/${index}`);
    if (!res.ok) throw await GatewayHttp.errorFrom(res);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** GET /v1/threads/{id}/messages: newest first, or a reply chain oldest first. Needs member auth. */
  async threadMessages(threadId: string, q: HistoryQuery, auth: RequestAuthorizer): Promise<ThreadPage> {
    const p = new URLSearchParams();
    if (q.before) p.set('before', q.before);
    if (q.after) p.set('after', q.after);
    if (q.limit) p.set('limit', String(q.limit));
    if (q.replyTo) p.set('reply_to', q.replyTo);
    const qs = p.toString();
    const res = await this.#request('GET', `/v1/threads/${threadId}/messages${qs ? '?' + qs : ''}`, { auth });
    if (!res.ok) throw await GatewayHttp.errorFrom(res);
    return res.json();
  }

  /** POST /v1/sponsor: the gateway sets gas and signs as sponsor. */
  async sponsor(sender: string, txKindB64: string): Promise<{ tx_bytes: string; sponsor_signature: string }> {
    const body = JSON.stringify({ sender, tx_kind: txKindB64 });
    const res = await this.#request('POST', '/v1/sponsor', { body, bodyBytes: utf8.encode(body), headers: { 'Content-Type': 'application/json' } });
    if (!res.ok) throw await GatewayHttp.errorFrom(res);
    return res.json();
  }
}

async function parseSubmit(res: Response) {
  const b = await res.json();
  return { msgId: b.msg_id, position: b.position, receivedAtMs: b.received_at_ms };
}
