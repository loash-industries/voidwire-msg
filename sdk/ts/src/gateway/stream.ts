// WebSocket live delivery (spec 7.2, /v1/stream).
//
// Browsers can't set headers on a WebSocket, so the client authenticates in its
// first frame. The stream reconnects on its own, and resubscribes each thread
// after the last position it delivered, so nothing is missed or repeated.

import { WS_SUBPROTOCOL } from '../names.ts';
import { comparePositions, parsePosition } from '../position.ts';

import type { SlotJson } from './http.ts';

export type MessageFrame = { op: 'message'; thread_id: string; position: string; status: 'accepted' | 'sealed' | string; record: string; quilt_patch_id?: string; slot?: SlotJson; blob_id?: string; tx_digest?: string };
/** `quilt_patch_id` is the pack's, and `slot` is where the message is in it (7.2). */
export type SealedFrame = { op: 'sealed'; blob_id: string; tx_digest: string; messages: { msg_id: string; quilt_patch_id: string; slot?: SlotJson; position?: string }[] };
export type ThreadFrame = { op: 'thread'; thread_id: string; event: 'members_changed' | 'key_rotated' | 'gateway_changed' | string };
export type ErrorFrame = { op: 'error'; code: string; message: string; thread_id?: string };

export type StreamState = 'idle' | 'connecting' | 'open' | 'ready' | 'reconnecting' | 'closed';

export interface StreamHandlers {
  onMessage?: (f: MessageFrame) => void;
  onSealed?: (f: SealedFrame) => void;
  onThread?: (f: ThreadFrame) => void;
  onError?: (f: ErrorFrame) => void;
  /**
   * The gateway ended one thread's subscription: an error frame naming the thread,
   * such as `not_member` after a re-check finds the user has left (7.2). The
   * stream has dropped it and won't resubscribe on reconnect. Subscribe again if
   * membership comes back. onError is called too.
   */
  onEnded?: (threadId: string, f: ErrorFrame) => void;
  onState?: (s: StreamState, detail?: string) => void;
  /** Frames with an op this client doesn't know. Ignored by default, as the spec says. */
  onUnknown?: (f: any) => void;
}

export interface GatewayStreamOptions {
  url: string;
  /** A fresh base64url RequestAuth for GET /v1/stream. Called on every (re)connect. */
  auth: () => Promise<string>;
  handlers: StreamHandlers;
  WebSocket?: typeof WebSocket;
  pingIntervalMs?: number;
  maxBackoffMs?: number;
  /**
   * Retry a `not_member` refusal once after this long before ending the
   * subscription. Gateways wait about 3 s for a just-created Thread before
   * refusing (7.2), so this is off by default. For older gateways.
   */
  notMemberRetryMs?: number;
}

type Sub = { after?: string };

export class GatewayStream {
  #opts: GatewayStreamOptions;
  #ws?: WebSocket;
  #subs = new Map<string, Sub>();
  #state: StreamState = 'idle';
  #closed = false;
  #attempt = 0;
  #ping?: ReturnType<typeof setInterval>;
  #retry?: ReturnType<typeof setTimeout>;
  #memberRetried = new Set<string>();
  gateway?: string;

  constructor(opts: GatewayStreamOptions) {
    this.#opts = opts;
  }

  get state() {
    return this.#state;
  }

  #setState(s: StreamState, detail?: string) {
    this.#state = s;
    this.#opts.handlers.onState?.(s, detail);
  }

  connect() {
    this.#closed = false;
    void this.#open();
    return this;
  }

  async #open() {
    if (this.#closed) return;
    this.#setState(this.#attempt ? 'reconnecting' : 'connecting');
    let auth: string;
    try {
      auth = await this.#opts.auth();
    } catch (e) {
      this.#setState('closed', `auth failed: ${(e as Error).message}`);
      this.#scheduleReconnect();
      return;
    }
    const WS = this.#opts.WebSocket ?? globalThis.WebSocket;
    if (!WS) throw new Error('No WebSocket implementation available');
    const ws = new WS(this.#opts.url, WS_SUBPROTOCOL);
    this.#ws = ws;
    ws.onopen = () => {
      this.#setState('open');
      // Frames on one socket arrive in order, so the gateway sees auth first.
      ws.send(JSON.stringify({ op: 'auth', auth }));
      const threads = [...this.#subs].map(([thread_id, s]) => (s.after ? { thread_id, after: s.after } : { thread_id }));
      if (threads.length) ws.send(JSON.stringify({ op: 'subscribe', threads }));
      this.#ping = setInterval(() => this.#send({ op: 'ping', id: String(Date.now()) }), this.#opts.pingIntervalMs ?? 25_000);
    };
    ws.onmessage = (ev) => this.#onFrame(ev.data);
    ws.onclose = (ev) => {
      clearInterval(this.#ping);
      if (this.#ws !== ws) return;
      this.#ws = undefined;
      if (this.#closed) return this.#setState('closed');
      this.#setState('reconnecting', `closed ${ev.code}${ev.reason ? ': ' + ev.reason : ''}`);
      this.#scheduleReconnect();
    };
    ws.onerror = () => {
      // onclose follows and handles reconnecting.
    };
  }

  #scheduleReconnect() {
    if (this.#closed) return;
    const delay = Math.min(this.#opts.maxBackoffMs ?? 30_000, 1000 * 2 ** this.#attempt++) * (0.75 + Math.random() / 2);
    clearTimeout(this.#retry);
    this.#retry = setTimeout(() => void this.#open(), delay);
  }

  #onFrame(data: unknown) {
    let f: any;
    try {
      f = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBuffer));
    } catch {
      return;
    }
    const h = this.#opts.handlers;
    switch (f?.op) {
      case 'ready':
        this.#attempt = 0;
        this.gateway = f.gateway;
        this.#setState('ready');
        return;
      case 'message': {
        const sub = this.#subs.get(f.thread_id);
        if (sub) {
          // Remember the newest position, so a reconnect resumes after it.
          try {
            if (!sub.after || comparePositions(parsePosition(f.position), parsePosition(sub.after)) > 0) sub.after = f.position;
          } catch {
            /* ignore bad positions */
          }
        }
        // Delivering again: a later refusal is a new episode, with its own retry.
        this.#memberRetried.delete(f.thread_id);
        h.onMessage?.(f);
        return;
      }
      case 'sealed':
        return h.onSealed?.(f);
      case 'thread':
        return h.onThread?.(f);
      case 'error': {
        const id = typeof f.thread_id === 'string' ? this.#subKey(f.thread_id) : undefined;
        const wait = this.#opts.notMemberRetryMs ?? 0;
        if (f.code === 'not_member' && id && wait > 0 && !this.#memberRetried.has(id)) {
          this.#memberRetried.add(id);
          setTimeout(() => {
            const sub = this.#subs.get(id);
            if (sub && !this.#closed) this.#send({ op: 'subscribe', threads: [sub.after ? { thread_id: id, after: sub.after } : { thread_id: id }] });
          }, wait);
          return;
        }
        // An error naming a subscribed thread ends that subscription (7.2). Keep it out of resubscribes.
        if (id) {
          this.#subs.delete(id);
          this.#memberRetried.delete(id);
          h.onEnded?.(id, f);
        }
        return h.onError?.(f);
      }
      case 'pong':
      case 'subscribed':
        return;
      default:
        h.onUnknown?.(f);
    }
  }

  #send(frame: unknown) {
    if (this.#ws?.readyState === 1) this.#ws.send(JSON.stringify(frame));
  }

  /**
   * Subscribes to threads. `after` replays what the gateway holds after that
   * position ("0.0" for everything it has), then streams live. Omit it for live only.
   */
  subscribe(threads: { threadId: string; after?: string }[]) {
    const fresh = threads.filter((t) => !this.#subs.has(t.threadId) || (t.after && t.after !== this.#subs.get(t.threadId)!.after));
    for (const t of threads) this.#subs.set(t.threadId, { after: t.after ?? this.#subs.get(t.threadId)?.after });
    if (fresh.length) this.#send({ op: 'subscribe', threads: fresh.map((t) => (t.after ? { thread_id: t.threadId, after: t.after } : { thread_id: t.threadId })) });
  }

  /** The subscribed thread ID matching one a gateway sent, which may be spelled differently. */
  #subKey(threadId: string) {
    if (this.#subs.has(threadId)) return threadId;
    const want = threadId.toLowerCase().replace(/^0x0*/, '');
    return [...this.#subs.keys()].find((k) => k.toLowerCase().replace(/^0x0*/, '') === want);
  }

  unsubscribe(threadIds: string[]) {
    for (const id of threadIds) {
      this.#subs.delete(id);
      this.#memberRetried.delete(id);
    }
    this.#send({ op: 'unsubscribe', threads: threadIds });
  }

  get subscriptions() {
    return [...this.#subs.keys()];
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#retry);
    clearInterval(this.#ping);
    this.#ws?.close(1000, 'client closed');
    this.#ws = undefined;
    this.#setState('closed');
  }
}
