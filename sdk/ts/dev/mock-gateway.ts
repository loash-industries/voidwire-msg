// A mock Voidwire Msg gateway for SDK tests and dapp development, until the
// Rust relay server (crates/server) is running. It is NOT a gateway: nothing is
// stored on Walrus or announced on Sui, and "sealing" is simulated: messages
// are packed into p<n> patches as a sealer would (5.6), under placeholder blob
// and patch IDs. It also serves those packs and chunks at the Walrus
// aggregator's paths, so it can stand in as the aggregator in development.
//
// It behaves like the relay server's unanchored dev mode: every thread is homed
// here at term 0, and any sender with a valid signature counts as a member. It
// checks submissions in the order spec 7.2 gives, verifies Quilt-Auth on member
// endpoints, and serves /v1/stream with the `ready` and `subscribed` frames the
// relay server sends.
//
//   node --experimental-transform-types --no-warnings sdk/ts/dev/mock-gateway.ts [--port 8080] [--seal-after 20s]

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { verifyEnvelopeAuth, verifyRequestAuth } from '../src/auth.ts';
import { asBytes, type Bytes, equalBytes, fromB64url, normalizeId, toB64url, utf8 } from '../src/bytes.ts';
import { chunkDigest } from '../src/attachments.ts';
import { envelopeVersion, parseEnvelope } from '../src/envelope.ts';
import { AuthType, Cipher, Compression, ENVELOPE_VERSION, INFO_PROTOCOL, Limits, WS_SUBPROTOCOL } from '../src/names.ts';
import { comparePositions, parsePosition } from '../src/position.ts';
import { chunkName, encodeRecord, packMessages, packName } from '../src/record.ts';

export const DEV_GATEWAY_ID = '0x00000000000000000000000000000000000000000000000000000000000d0e01';

type Stored = {
  msgId: string;
  threadId: string;
  sender: string;
  term: number;
  seq: bigint;
  position: string;
  envelope: Bytes;
  record: Bytes;
  chunks: Bytes[];
  replyTo?: string;
  receivedAtMs: number;
  status: 'accepted' | 'sealed';
  sealed?: { blob_id: string; quilt_patch_id: string; slot: { pack: number; index: number }; tx_digest: string; end_epoch: string };
};

type Conn = { ws: WebSocket; sender?: string; threads: Set<string> };

export interface MockGatewayOptions {
  port?: number;
  host?: string;
  gatewayId?: string;
  /** Simulated max_wait: messages "seal" this long after they're accepted. 0 disables. */
  sealAfterMs?: number;
  log?: (msg: string) => void;
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export async function startMockGateway(opts: MockGatewayOptions = {}) {
  const gatewayId = normalizeId(opts.gatewayId ?? DEV_GATEWAY_ID);
  const sealAfterMs = opts.sealAfterMs ?? 20_000;
  const log = opts.log ?? (() => {});
  const threads = new Map<string, { nextSeq: bigint; messages: Stored[] }>();
  const byMsgId = new Map<string, Stored>();
  const conns = new Set<Conn>();
  let quiltSeq = 0;
  /** Simulated quilt patches by QuiltPatchId, and by quilt and identifier, as an aggregator serves them. */
  const patches = new Map<string, Bytes>();
  let pendingSeal: Stored[] = [];
  let sealTimer: ReturnType<typeof setTimeout> | undefined;

  const info = {
    protocol: INFO_PROTOCOL,
    api_versions: [1],
    gateway: gatewayId,
    package: { original_id: normalizeId('0x0'), current_id: normalizeId('0x0'), version: '0' },
    roles: ['ingest', 'live'],
    accepts: {
      envelope_versions: [ENVELOPE_VERSION],
      auth: [AuthType.SealSession, AuthType.Session, AuthType.Wallet],
      scopes: ['members'],
      ciphers: [Cipher.Aes256Gcm],
      compression: [Compression.None, Compression.Zstd],
      request_auth_versions: [1],
      wallet_schemes: ['ed25519', 'secp256k1', 'secp256r1'],
    },
    writes: { record_types: { pack: [1], message: [1], chunk: [1], meta: [1], dir: [1] }, filter_types: ['bloom'] },
    sealing: { max_wait_ms: String(sealAfterMs), directory_interval_ms: '86400000', dir_buckets: 1, retention_epochs: 26, renewal: 'none' },
    limits: { max_envelope_bytes: Limits.maxEnvelopeBytes, max_bundle_bytes: String(Limits.maxBundleBytes), chunk_bytes: Limits.chunkBytes, clock_skew_ms: String(Limits.clockSkewMs) },
    pricing: { model: 'free', unit: 'cu' },
    rate_limits: {},
    mock: true,
  };

  function thread(id: string) {
    let t = threads.get(id);
    if (!t) threads.set(id, (t = { nextSeq: 1n, messages: [] }));
    return t;
  }

  function broadcast(threadId: string, frame: unknown) {
    const s = JSON.stringify(frame);
    for (const c of conns) if (c.sender && c.threads.has(threadId)) c.ws.send(s);
  }

  function scheduleSeal(m: Stored) {
    if (!sealAfterMs) return;
    pendingSeal.push(m);
    sealTimer ??= setTimeout(sealNow, sealAfterMs);
  }

  function sealNow() {
    sealTimer = undefined;
    const batch = pendingSeal;
    pendingSeal = [];
    if (!batch.length) return;
    quiltSeq++;
    const blob_id = `mock-quilt-${quiltSeq}`;
    const tx_digest = `mock-tx-${quiltSeq}`;
    // Messages go into packs in the order they were accepted (5.6). Chunks stay patches of their own.
    const { packs, slots } = packMessages(batch.map((m) => m.record));
    packs.forEach((bytes, i) => {
      patches.set(`${blob_id}.${packName(i)}`, bytes);
      patches.set(`${blob_id}/${packName(i)}`, bytes);
    });
    batch.forEach((m, i) => {
      m.status = 'sealed';
      m.sealed = { blob_id, quilt_patch_id: `${blob_id}.${packName(slots[i].pack)}`, slot: slots[i], tx_digest, end_epoch: '26' };
      m.chunks.forEach((c, j) => patches.set(`${blob_id}/${chunkName(fromB64url(m.msgId), j)}`, c));
    });
    for (const c of conns) {
      const mine = batch.filter((m) => c.threads.has(m.threadId));
      if (c.sender && mine.length) {
        c.ws.send(JSON.stringify({ op: 'sealed', blob_id, tx_digest, messages: mine.map((m) => ({ msg_id: m.msgId, quilt_patch_id: m.sealed!.quilt_patch_id, slot: m.sealed!.slot, position: m.position })) }));
      }
    }
    log(`sealed quilt ${quiltSeq} with ${batch.length} message(s) in ${packs.length} pack(s) (simulated)`);
  }

  // ---------- ingest (7.2, "Submitting a message") ----------

  async function submit(req: IncomingMessage, body: Buffer) {
    const ct = req.headers['content-type'] ?? '';
    let bundle: { envelope?: string };
    const chunks: Bytes[] = [];
    if (ct.startsWith('multipart/form-data')) {
      const form = await new Response(new Uint8Array(body), { headers: { 'content-type': ct } }).formData();
      const parts = [...form.values()];
      const first = parts.shift();
      bundle = JSON.parse(typeof first === 'string' ? first : await (first as Blob).text());
      for (const p of parts) chunks.push(typeof p === 'string' ? utf8.encode(p) : new Uint8Array(await (p as Blob).arrayBuffer()));
    } else {
      bundle = JSON.parse(body.toString('utf8'));
    }
    if (!bundle.envelope) throw new HttpError(400, 'malformed', 'missing envelope');
    const envBytes = fromB64url(bundle.envelope);

    // 1. Decode and check version, names and sizes.
    if (envBytes.length > Limits.maxEnvelopeBytes) throw new HttpError(413, 'too_large', 'envelope too large');
    if (envelopeVersion(envBytes) !== ENVELOPE_VERSION) throw new HttpError(400, 'unsupported', `envelope version ${envelopeVersion(envBytes)}`);
    let e;
    try {
      e = parseEnvelope(envBytes);
    } catch (err) {
      throw new HttpError(400, 'malformed', (err as Error).message);
    }
    if (e.cipher !== Cipher.Aes256Gcm) throw new HttpError(400, 'unsupported', `cipher ${e.cipher}`);
    if (e.compression !== Compression.None && e.compression !== Compression.Zstd) throw new HttpError(400, 'unsupported', `compression ${e.compression}`);
    if (e.ext.some((x) => x.critical)) throw new HttpError(400, 'unsupported', 'critical extension');
    const bundleBytes = envBytes.length + chunks.reduce((n, c) => n + c.length, 0);
    if (bundleBytes > Limits.maxBundleBytes) throw new HttpError(413, 'too_large', 'bundle too large');

    if (normalizeId(e.gateway) !== gatewayId) throw new HttpError(409, 'wrong_gateway', 'envelope names another gateway', { home_gateway: gatewayId });

    // 2. The exact bytes again: answer with the original position, before the clock check,
    //    so a late resend of an accepted envelope still gets its position.
    const msgId = toB64url(e.msg_id);
    const sender = normalizeId(e.sender);
    const prior = byMsgId.get(msgId);
    const dup = (p: Stored) => new HttpError(409, 'duplicate', 'already accepted', { msg_id: msgId, position: p.position, received_at_ms: String(p.receivedAtMs) });
    if (prior && equalBytes(prior.envelope, envBytes)) throw dup(prior);

    // 3. Clock.
    if (Math.abs(Number(e.created_at_ms) - Date.now()) > Limits.clockSkewMs) throw new HttpError(401, 'expired', 'created_at_ms outside 5 minutes');

    // 4. Signature, delegation (naming this gateway's package), chunks.
    const auth = await verifyEnvelopeAuth(e.auth, e.digest, e.sender, e.created_at_ms, { packageId: info.package.original_id });
    if (!auth.ok) {
      const unsupported = auth.reason === 'unsupported' || auth.reason === 'unverifiable';
      throw new HttpError(unsupported ? 400 : 401, unsupported ? 'unsupported' : auth.reason === 'expired' ? 'expired' : 'bad_signature', auth.detail);
    }
    if (chunks.length !== e.chunks.length) throw new HttpError(400, 'bad_chunk', `expected ${e.chunks.length} chunks, got ${chunks.length}`);
    chunks.forEach((c, i) => {
      if (c.length !== e.chunks[i].size || !equalBytes(chunkDigest(c), e.chunks[i].digest)) throw new HttpError(400, 'bad_chunk', `chunk ${i} does not match its digest`);
    });

    // 5. A msg_id is unique per gateway: a re-signed resend from the same sender keeps the
    //    first envelope, and another sender's use of the ID is refused.
    if (prior) {
      if (prior.sender === sender) throw dup(prior);
      throw new HttpError(409, 'msg_id_taken', 'another sender has used this msg_id on this gateway');
    }

    // 6-9. Home gateway, membership, key version, quotas: skipped in unanchored mode.

    // 10. Assign seq, store, respond, publish.
    const threadId = normalizeId(e.thread_id);
    const t = thread(threadId);
    const seq = t.nextSeq++;
    const receivedAtMs = Date.now();
    const record = encodeRecord('message', { envelope: envBytes, gateway: asBytes(e.gateway), term: 0, seq, received_at_ms: BigInt(receivedAtMs), ext: [] });
    const m: Stored = {
      msgId,
      threadId,
      sender,
      term: 0,
      seq,
      position: `0.${seq}`,
      envelope: envBytes,
      record,
      chunks,
      replyTo: e.reply_to ? toB64url(e.reply_to) : undefined,
      receivedAtMs,
      status: 'accepted',
    };
    t.messages.push(m);
    byMsgId.set(msgId, m);
    broadcast(threadId, { op: 'message', thread_id: threadId, position: m.position, status: 'accepted', record: toB64url(record) });
    scheduleSeal(m);
    log(`accepted ${m.position} in ${threadId.slice(0, 10)}… from ${sender.slice(0, 10)}… (${chunks.length} chunk(s))`);
    return { msg_id: msgId, position: m.position, received_at_ms: String(receivedAtMs) };
  }

  // ---------- reads ----------

  /** Sealed items name their quilt patch, blob and announcing transaction (7.2). Simulated here. */
  const sealedFields = (m: Stored) => (m.sealed ? { quilt_patch_id: m.sealed.quilt_patch_id, slot: m.sealed.slot, blob_id: m.sealed.blob_id, tx_digest: m.sealed.tx_digest } : {});

  function threadMessages(threadId: string, q: URLSearchParams) {
    const t = threads.get(normalizeId(threadId));
    const all = t?.messages ?? [];
    const limit = Math.min(Number(q.get('limit') ?? 50), 200);
    const item = (m: Stored) => ({ record: toB64url(m.record), status: m.status, ...sealedFields(m) });
    const replyTo = q.get('reply_to');
    if (replyTo) {
      return { messages: all.filter((m) => m.replyTo === replyTo).slice(0, limit).map(item), includes_unsealed: true };
    }
    const before = q.get('before') ? parsePosition(q.get('before')!) : undefined;
    const after = q.get('after') ? parsePosition(q.get('after')!) : undefined;
    let sel = all.filter((m) => (!before || comparePositions(m, before) < 0) && (!after || comparePositions(m, after) > 0));
    sel = after ? sel.slice(0, limit) : sel.slice(-limit).reverse();
    const oldest = sel.reduce<Stored | undefined>((o, m) => (!o || comparePositions(m, o) < 0 ? m : o), undefined);
    const hasOlder = oldest && all.some((m) => comparePositions(m, oldest) < 0);
    return { messages: sel.map(item), includes_unsealed: true, ...(hasOlder ? { next: oldest!.position } : {}) };
  }

  // ---------- HTTP ----------

  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Quilt-Auth, Authorization',
    'Access-Control-Expose-Headers': 'Quilt-Units, RateLimit, RateLimit-Policy, Retry-After',
  };

  function send(res: ServerResponse, status: number, body: unknown, type = 'application/json') {
    res.writeHead(status, { ...cors, 'Content-Type': type, 'Quilt-Units': '0' });
    res.end(type === 'application/json' ? JSON.stringify(body) : (body as Uint8Array));
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const body = await new Promise<Buffer>((resolve) => {
      const parts: Buffer[] = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => resolve(Buffer.concat(parts)));
    });
    try {
      if (req.method === 'OPTIONS') return void (res.writeHead(204, cors), res.end());
      if (req.method === 'GET' && url.pathname === '/v1/info') return send(res, 200, info);
      if (req.method === 'POST' && url.pathname === '/v1/messages') return send(res, 202, await submit(req, body));
      let m = /^\/v1\/messages\/([A-Za-z0-9_-]{22})$/.exec(url.pathname);
      if (req.method === 'GET' && m) {
        const s = byMsgId.get(m[1]);
        if (!s) throw new HttpError(404, 'not_found', 'unknown msg_id');
        return send(res, 200, { status: s.status, position: s.position, record: toB64url(s.record), ...(s.sealed ? { sealed: s.sealed } : {}) });
      }
      m = /^\/v1\/messages\/([A-Za-z0-9_-]{22})\/chunks\/(\d+)$/.exec(url.pathname);
      if (req.method === 'GET' && m) {
        const c = byMsgId.get(m[1])?.chunks[Number(m[2])];
        if (!c) throw new HttpError(404, 'not_found', 'unknown chunk');
        return send(res, 200, c, 'application/octet-stream');
      }
      // The Walrus aggregator's quilt paths, for the simulated quilts (dev only).
      m = /^\/v1\/blobs\/by-quilt-patch-id\/([^/]+)$/.exec(url.pathname) ?? /^\/v1\/blobs\/by-quilt-id\/([^/]+\/[^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && m) {
        const p = patches.get(decodeURIComponent(m[1]));
        if (!p) throw new HttpError(404, 'not_found', 'unknown quilt patch');
        return send(res, 200, p, 'application/octet-stream');
      }
      m = /^\/v1\/threads\/(0x[0-9a-fA-F]{1,64})\/messages$/.exec(url.pathname);
      if (req.method === 'GET' && m) {
        const value = req.headers['quilt-auth'];
        if (typeof value !== 'string') throw new HttpError(401, 'bad_signature', 'missing Quilt-Auth');
        const a = await verifyRequestAuth(value, { gateway: gatewayId, method: 'GET', path: url.pathname + url.search }, { packageId: info.package.original_id });
        if (!a.ok) throw new HttpError(a.code === 'expired' ? 401 : a.code === 'malformed' || a.code === 'unsupported' ? 400 : 401, a.code, a.detail);
        return send(res, 200, threadMessages(m[1], url.searchParams));
      }
      throw new HttpError(404, 'not_found', `${req.method} ${url.pathname}`);
    } catch (err) {
      const e = err instanceof HttpError ? err : new HttpError(500, 'internal', (err as Error).message);
      if (e.status >= 500) log(`error: ${e.message}`);
      send(res, e.status, { error: { code: e.code, message: e.message, ...e.extra }, ...e.extra });
    }
  });

  // ---------- /v1/stream ----------

  const wss = new WebSocketServer({ noServer: true, handleProtocols: (p) => (p.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false) });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://x').pathname !== '/v1/stream') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const c: Conn = { ws, threads: new Set() };
      conns.add(c);
      const authTimer = setTimeout(() => !c.sender && ws.close(4001, 'auth timeout'), 10_000);
      const error = (code: string, message: string, extra: object = {}) => ws.send(JSON.stringify({ op: 'error', code, message, ...extra }));
      // Frames are handled strictly in order: a client may send subscribe right
      // behind auth, before the auth check (which is async) has finished.
      let queue = Promise.resolve();
      ws.on('message', (data) => {
        queue = queue.then(() => onFrame(data)).catch((e) => error('internal', (e as Error).message));
      });
      const onFrame = async (data: { toString(): string }) => {
        let f: any;
        try {
          f = JSON.parse(data.toString());
        } catch {
          return error('malformed', 'not JSON');
        }
        if (!c.sender) {
          if (f.op !== 'auth') return ws.close(4001, 'first frame must be auth');
          const a = await verifyRequestAuth(f.auth, { gateway: gatewayId, method: 'GET', path: '/v1/stream' }, { packageId: info.package.original_id });
          if (!a.ok) {
            error(a.code, a.detail);
            return ws.close(4001, a.code);
          }
          c.sender = a.sender;
          clearTimeout(authTimer);
          return ws.send(JSON.stringify({ op: 'ready', gateway: gatewayId }));
        }
        switch (f.op) {
          case 'subscribe': {
            const ok: string[] = [];
            for (const s of f.threads ?? []) {
              const id = normalizeId(s.thread_id);
              c.threads.add(id);
              ok.push(id);
              if (s.after) {
                const after = parsePosition(s.after);
                for (const m of thread(id).messages) {
                  if (comparePositions(m, after) > 0) ws.send(JSON.stringify({ op: 'message', thread_id: id, position: m.position, status: m.status, record: toB64url(m.record), ...sealedFields(m) }));
                }
              }
            }
            return ws.send(JSON.stringify({ op: 'subscribed', threads: ok }));
          }
          case 'unsubscribe':
            for (const id of f.threads ?? []) c.threads.delete(normalizeId(id));
            return;
          case 'ping':
            return ws.send(JSON.stringify({ op: 'pong', id: f.id }));
          default:
            return; // unknown ops are ignored
        }
      };
      ws.on('close', () => {
        clearTimeout(authTimer);
        conns.delete(c);
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 8080, opts.host ?? '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;
  return {
    url: `http://${opts.host ?? '127.0.0.1'}:${port}`,
    gatewayId,
    sealNow,
    close: async () => {
      clearTimeout(sealTimer);
      for (const c of conns) c.ws.terminate();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

// CLI
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const dur = (s?: string) => (s === undefined ? undefined : /^\d+$/.test(s) ? Number(s) : Number(s.slice(0, -1)) * ({ s: 1000, m: 60_000, h: 3_600_000 } as any)[s.slice(-1)]);
  const g = await startMockGateway({
    port: Number(arg('port') ?? 8080),
    host: arg('host') ?? '127.0.0.1',
    gatewayId: arg('gateway-id'),
    sealAfterMs: dur(arg('seal-after')),
    log: (m) => console.log(`[mock-gateway] ${m}`),
  });
  console.log(`[mock-gateway] ${g.url}  gateway ${g.gatewayId}  (mock: nothing is stored on Walrus or Sui)`);
}
