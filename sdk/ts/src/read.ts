// Turning a stored message record into what an app shows (spec 5.5, 5.9, 8.2).
//
// Nothing here throws for a bad or unknown message. Every message comes back
// in its place, by position, with what the reader could check about it, so
// the app can show "unsupported", "locked" or "failed" instead of a hole.

import { type AuthCheck, verifyEnvelopeAuth } from './auth.ts';
import type { SuiHistory } from './zklogin.ts';
import { asBytes, type Bytes, equalBytes, fromB64url, idBytes, normalizeId, toB64url, toHex } from './bytes.ts';
import { decodeContent, decodeText, type AttachmentRefValue, type Principal } from './content.ts';
import { type ChunkInfoValue, envelopeVersion, openEnvelope, parseEnvelope, parseEnvelopePrefix, type ParsedEnvelope, UnsupportedEnvelopeError } from './envelope.ts';
import { ContentKind, ENVELOPE_VERSION, Limits, TEXT_VERSION, ThreadScope } from './names.ts';
import { formatPosition } from './position.ts';
import { decodePack, decodeStoredMessage, type Slot } from './record.ts';
import { EXT_VIA, UnsupportedViaError, viaOf } from './threads/ou-stake.ts';
import { type KeyProvider, memberAt, type Membership, NoAccessError, type SenderCheck, type ThreadInfo, type ThreadSource } from './threads/types.ts';
import type { ZstdCodec } from './zstd.ts';

export type AttachmentInfo = { index: number; name: string; mime: string; size: number };

export type MessageBody =
  | { type: 'text'; format: string; text: string; mentions: Principal[]; attachments: AttachmentInfo[] }
  /** The reader has no key for this message: it isn't a member, or Seal refused. */
  | { type: 'locked'; reason: string }
  /** A kind, version, cipher or extension this reader doesn't know. Shown in place (5.9). */
  | { type: 'unsupported'; reason: string }
  /** Failed a signature, gateway or decryption check. Not shown as a normal message. */
  | { type: 'invalid'; reason: string };

export type MessageChecks = {
  /**
   * `unverified`: the signatures are good, but the delegation had expired by the
   * message's effective time, which happens when a gateway seals late (5.5). Or
   * the sender's zkLogin wallet signature couldn't be checked: no history source
   * answered for that epoch (ADR 0002).
   */
  signature: 'valid' | 'invalid' | 'unsupported' | 'unverified';
  /** Was the sender a member at the message's effective time (5.5, 8.2)? */
  membership: 'member' | 'non-member' | 'unverified';
  /**
   * Provisional until the quilt is announced. `mismatch` if the gateway isn't the
   * thread's for that term, or the message came after its term closed (5.5, 5.12).
   */
  position: 'provisional' | 'sealed' | 'mismatch';
};

const DAY_MS = 86_400_000;

export type QuiltMessage = {
  msgId: string;
  threadId: string;
  sender: string;
  gateway: string;
  position: string;
  term: number;
  seq: bigint;
  createdAtMs: number;
  receivedAtMs: number;
  /**
   * The time the sender is checked at: received_at_ms, or 24 hours before the
   * quilt's announcement if that's later (5.5). Provisional until sealed.
   */
  effectiveAtMs: number;
  status: 'accepted' | 'sealed';
  /** The QuiltPatchId of the pack holding the message, once sealed (5.6, 7.2). */
  quiltPatchId?: string;
  /** Where the message is in its quilt: pack p<pack>, index in the pack (5.6). */
  slot?: Slot;
  /** msg_id of the message this replies to. Public, in the signed envelope (5.2). */
  replyTo?: string;
  keyVersion: number;
  sizes: { envelope: number; chunks: number[] };
  body: MessageBody;
  checks: MessageChecks;
  /** What attachments.download needs. */
  readonly internal?: { envelopeChunks: ChunkInfoValue[]; attachmentRefs: AttachmentRefValue[]; msgIdBytes: Bytes };
};

export interface ReadContext {
  thread: ThreadInfo;
  keys: KeyProvider;
  source: ThreadSource;
  /** Membership lookups, cached by the client. */
  membership?: (thread: ThreadInfo, address: string) => Promise<Membership>;
  packageId?: string;
  suiClient?: any;
  /** Sui's history, for zkLogin senders (ADR 0002). Without it they show as unverified. */
  history?: SuiHistory;
  zstd?: ZstdCodec;
}

/** What the reader knows about a message besides its record: its status, and once sealed, where and when. */
export type SealMeta = {
  status: string;
  quiltPatchId?: string;
  slot?: Slot;
  /** QuiltSealed.announced_at_ms for the quilt holding the message, read from Sui. Unknown: received_at_ms is used. */
  announcedAtMs?: number;
  /** The gateway whose cap announced that quilt, from the same event. It must be the one that stored the message (5.5). */
  announcedBy?: string;
};

/**
 * Where the message should be. From a quilt's ThreadEntry, which lists msg_ids[i]
 * at first_seq + i in its term (5.5, 5.6), or from a gateway's frame. A record
 * that disagrees is a position mismatch. One this reader can't decode is shown
 * here as unsupported, in its place, instead of being skipped (5.9).
 */
export type MessagePlace = { term: number; seq: bigint; msgId?: string };

export async function readMessageRecord(record: Uint8Array | string, meta: SealMeta, ctx: ReadContext, place?: MessagePlace): Promise<QuiltMessage | null> {
  const bytes = typeof record === 'string' ? fromB64url(record) : asBytes(record);
  const decoded = decodeStoredMessage(bytes);
  if (decoded.kind !== 'known') {
    // Not a message record this reader knows. Without a place, skip it (5.9).
    if (!place) return null;
    const what = decoded.type === '?' ? 'an unreadable record' : `record ${decoded.type} v${decoded.version}`;
    return placeholder(place, meta, ctx, bytes.length, { type: 'unsupported', reason: `${what}. Update the app.` });
  }
  const sm = decoded.value;

  const position = formatPosition({ term: sm.term, seq: sm.seq });
  const termGateway = ctx.thread.gateways[sm.term]?.gateway;
  const storedGateway = normalizeId(sm.gateway);
  const status = meta.status === 'sealed' ? 'sealed' : 'accepted';
  const receivedAtMs = Number(sm.receivedAtMs);
  // received_at_ms is the gateway's word. The announcement on Sui bounds it: a
  // gateway can't date a message more than 24 hours before announcing it (5.5).
  const effectiveAtMs = status === 'sealed' && meta.announcedAtMs !== undefined ? Math.max(receivedAtMs, meta.announcedAtMs - DAY_MS) : receivedAtMs;
  // An old term closes 5 minutes after the next one starts. Anything later doesn't count (5.12).
  const nextTerm = ctx.thread.gateways[sm.term + 1];
  const termClosed = !!nextTerm && effectiveAtMs > nextTerm.startedAtMs + Limits.clockSkewMs;
  const checks: MessageChecks = {
    signature: 'unsupported',
    membership: 'unverified',
    position:
      termGateway !== storedGateway || termClosed || (meta.announcedBy !== undefined && normalizeId(meta.announcedBy) !== storedGateway)
        ? 'mismatch'
        : status === 'sealed'
          ? 'sealed'
          : 'provisional',
  };
  const base = {
    gateway: storedGateway,
    position,
    term: sm.term,
    seq: sm.seq,
    receivedAtMs,
    effectiveAtMs,
    status,
    quiltPatchId: meta.quiltPatchId,
    slot: meta.slot,
    checks,
  } as const;
  // The quilt's ThreadEntry, or the frame, says where this message is. The record must agree (5.5).
  if (place && (place.term !== sm.term || place.seq !== sm.seq)) checks.position = 'mismatch';

  // An unknown envelope version still keeps its place in the thread (5.9). Its
  // frozen prefix still gives the gateway and msg_id for the position checks.
  const v = envelopeVersion(sm.envelope);
  if (v !== ENVELOPE_VERSION) {
    let msgId = '?';
    try {
      const prefix = parseEnvelopePrefix(sm.envelope);
      msgId = toB64url(prefix.msgId);
      if (!equalBytes(prefix.gateway, sm.gateway)) checks.position = 'mismatch';
    } catch {
      checks.position = 'mismatch';
    }
    return {
      ...base,
      msgId,
      threadId: ctx.thread.threadId,
      sender: '?',
      createdAtMs: Number(sm.receivedAtMs),
      keyVersion: -1,
      sizes: { envelope: sm.envelope.length, chunks: [] },
      body: { type: 'unsupported', reason: `envelope version ${v}. Update the app.` },
    };
  }

  let e: ParsedEnvelope;
  try {
    e = parseEnvelope(sm.envelope);
  } catch (err) {
    return {
      ...base,
      msgId: '?',
      threadId: ctx.thread.threadId,
      sender: '?',
      createdAtMs: Number(sm.receivedAtMs),
      keyVersion: -1,
      sizes: { envelope: sm.envelope.length, chunks: [] },
      body: { type: 'invalid', reason: `malformed envelope: ${(err as Error).message}` },
    };
  }

  const msg: QuiltMessage = {
    ...base,
    msgId: toB64url(e.msg_id),
    threadId: normalizeId(e.thread_id),
    sender: normalizeId(e.sender),
    createdAtMs: Number(e.created_at_ms),
    replyTo: e.reply_to ? toB64url(e.reply_to) : undefined,
    keyVersion: e.key_version,
    sizes: { envelope: sm.envelope.length, chunks: e.chunks.map((c) => c.size) },
    body: { type: 'unsupported', reason: '' },
    internal: { envelopeChunks: e.chunks, attachmentRefs: [], msgIdBytes: e.msg_id },
  };

  // The envelope must name the gateway that stored it and the thread it's in (5.5),
  // and be the msg_id the ThreadEntry lists at this seq.
  if (!equalBytes(e.gateway, sm.gateway)) checks.position = 'mismatch';
  if (place?.msgId !== undefined && place.msgId !== msg.msgId) checks.position = 'mismatch';
  if (!equalBytes(e.thread_id, idBytes(ctx.thread.threadId))) {
    msg.body = { type: 'invalid', reason: 'envelope is for another thread' };
    return msg;
  }
  if (termClosed) {
    msg.body = { type: 'invalid', reason: `accepted after term ${sm.term} closed, so it doesn't count (5.12)` };
    return msg;
  }
  // The sender's clock and the gateway's must agree within the skew window (5.5).
  if (Math.abs(msg.createdAtMs - receivedAtMs) > Limits.clockSkewMs) {
    msg.body = { type: 'invalid', reason: 'created_at_ms and received_at_ms are more than 5 minutes apart' };
    return msg;
  }

  // zkLogin wallet signatures are checked as Sui saw them in the effective time's epoch (ADR 0002).
  const auth: AuthCheck = await verifyEnvelopeAuth(e.auth, e.digest, e.sender, e.created_at_ms, { packageId: ctx.packageId, suiClient: ctx.suiClient, history: ctx.history, atMs: effectiveAtMs });
  if (!auth.ok && auth.reason !== 'unverifiable') {
    checks.signature = auth.reason === 'unsupported' ? 'unsupported' : 'invalid';
    msg.body = auth.reason === 'unsupported' ? { type: 'unsupported', reason: auth.detail } : { type: 'invalid', reason: auth.detail };
    return msg;
  }
  // A wallet signature that couldn't be checked, such as a zkLogin one with no history source, leaves the sender unverified, not hidden (5.2, 8.2).
  // Otherwise the delegation must also still have been valid at the effective time (5.2, 5.5).
  checks.signature = !auth.ok || (auth.expiresAtMs !== undefined && effectiveAtMs >= auth.expiresAtMs) ? 'unverified' : 'valid';

  // On an `ou-stake` thread, `via` names the sender's route, and it's checked through that route only (ADR 0001, Decision 5).
  const ouStake = ctx.thread.scope === ThreadScope.OuStake;
  let via: string | undefined;
  let badVia: MessageBody | undefined;
  if (ouStake) {
    try {
      via = viaOf(e.ext);
    } catch (err) {
      // `via` is critical: a route this reader can't follow leaves the sender unchecked.
      badVia = err instanceof UnsupportedViaError ? { type: 'unsupported', reason: `${(err as Error).message}. Update the app.` } : { type: 'invalid', reason: (err as Error).message };
    }
  }

  if (ouStake && ctx.source.checkSender) {
    // Membership is per Sui epoch: the weight at the end of the epoch before the message's, against
    // the threshold its key version records (ADR 0001, "Checking a sender at a past time").
    const check = ctx.source.checkSender.bind(ctx.source);
    const c: SenderCheck = badVia
      ? { status: 'unverified' }
      : await (async () => {
          const epoch = await ctx.history?.epochAt(effectiveAtMs).catch(() => undefined);
          return check(ctx.thread, msg.sender, { atMs: effectiveAtMs, epoch, keyVersion: e.key_version, via });
        })().catch((err): SenderCheck => ({ status: 'unverified', reason: String(err) }));
    checks.membership = c.status;
  } else {
    // Membership at the effective time, from the periods the Thread object keeps (8.2).
    const m = await (ctx.membership ?? ctx.source.membership)(ctx.thread, msg.sender).catch((err): Membership => ({ status: 'unknown', reason: String(err) }));
    // On a `members-ou` thread, a sender not on an attached OU's board now may have been then: unverified, not non-member (6.1).
    checks.membership =
      m.status === 'unknown' ? 'unverified'
      : memberAt(m.periods, effectiveAtMs) ? 'member'
      : m.uncertain && memberAt(m.uncertain, effectiveAtMs) ? 'unverified'
      : 'non-member';
  }

  if (badVia) {
    msg.body = badVia;
    return msg;
  }
  if (e.ext.some((x) => x.critical && !(ouStake && x.name === EXT_VIA))) {
    msg.body = { type: 'unsupported', reason: 'critical header extension. Update the app.' };
    return msg;
  }

  let key: Bytes;
  try {
    key = await ctx.keys.getKey(ctx.thread, e.key_version);
  } catch (err) {
    msg.body = { type: 'locked', reason: err instanceof NoAccessError ? err.message : `no key: ${(err as Error).message}` };
    return msg;
  }

  let contentBytes: Bytes;
  try {
    contentBytes = await openEnvelope(e, key, ctx.zstd);
  } catch (err) {
    msg.body = err instanceof UnsupportedEnvelopeError ? { type: 'unsupported', reason: err.message } : { type: 'invalid', reason: `could not decrypt: ${(err as Error).message}` };
    return msg;
  }

  try {
    const c = decodeContent(contentBytes);
    if (c.ext.some((x) => x.critical)) {
      msg.body = { type: 'unsupported', reason: 'critical content extension. Update the app.' };
    } else if (c.kind === ContentKind.Text && c.version === TEXT_VERSION) {
      const t = decodeText(c.data);
      msg.body = {
        type: 'text',
        format: t.format,
        text: t.text,
        mentions: t.mentions,
        attachments: t.attachments.map((a, index) => ({ index, name: a.name, mime: a.mime, size: Number(a.size) })),
      };
      (msg.internal as any).attachmentRefs = t.attachments;
    } else {
      msg.body = { type: 'unsupported', reason: `message kind ${c.kind} v${c.version}. Update the app.` };
    }
  } catch (err) {
    msg.body = { type: 'invalid', reason: `bad content: ${(err as Error).message}` };
  }
  return msg;
}

/** A message the reader can't open, shown in its place (5.9). */
function placeholder(place: MessagePlace, meta: SealMeta, ctx: ReadContext, size: number, body: MessageBody, position?: MessageChecks['position']): QuiltMessage {
  const status = meta.status === 'sealed' ? 'sealed' : 'accepted';
  return {
    msgId: place.msgId ?? '?',
    threadId: ctx.thread.threadId,
    sender: '?',
    gateway: ctx.thread.gateways[place.term]?.gateway ?? '?',
    position: formatPosition({ term: place.term, seq: place.seq }),
    term: place.term,
    seq: place.seq,
    createdAtMs: meta.announcedAtMs ?? 0,
    receivedAtMs: meta.announcedAtMs ?? 0,
    effectiveAtMs: meta.announcedAtMs ?? 0,
    status,
    quiltPatchId: meta.quiltPatchId,
    slot: meta.slot,
    keyVersion: -1,
    sizes: { envelope: size, chunks: [] },
    body,
    checks: { signature: 'unsupported', membership: 'unverified', position: position ?? (status === 'sealed' ? 'sealed' : 'provisional') },
  };
}

/** A quilt's ThreadEntry, as `QuiltMeta.threads` decodes it (5.6). */
export type ThreadEntryValue = {
  thread_id: Uint8Array | number[];
  term: number;
  first_seq: string | bigint;
  msg_ids: (Uint8Array | number[])[];
  slots: { pack: number; index: number }[];
};

/**
 * Reads one thread's messages from a sealed quilt: fetches each pack the
 * ThreadEntry names once, takes every message from its slot, and checks it
 * against the msg_id and seq the entry lists there (5.6, 5.11 step 7).
 * `fetchPack` returns patch p<pack>, by QuiltPatchId or from the whole quilt.
 * Messages come back in entry order, which is seq order.
 */
export async function readThreadEntry(
  entry: ThreadEntryValue,
  fetchPack: (pack: number) => Promise<Uint8Array>,
  meta: Omit<SealMeta, 'slot' | 'quiltPatchId'> & { quiltPatchIds?: (pack: number) => string | undefined },
  ctx: ReadContext,
): Promise<QuiltMessage[]> {
  if (entry.slots.length !== entry.msg_ids.length) throw new Error('thread entry needs one slot for each message');
  const packs = new Map<number, Promise<Bytes[] | null>>();
  const out: QuiltMessage[] = [];
  for (let i = 0; i < entry.msg_ids.length; i++) {
    const slot = { pack: Number(entry.slots[i].pack), index: Number(entry.slots[i].index) };
    const place: MessagePlace = { term: Number(entry.term), seq: BigInt(entry.first_seq) + BigInt(i), msgId: toB64url(asBytes(entry.msg_ids[i])) };
    const m: SealMeta = { status: meta.status, announcedAtMs: meta.announcedAtMs, announcedBy: meta.announcedBy, slot, quiltPatchId: meta.quiltPatchIds?.(slot.pack) };
    let pack = packs.get(slot.pack);
    if (!pack) {
      pack = fetchPack(slot.pack).then(decodePack);
      packs.set(slot.pack, pack);
    }
    const messages = await pack;
    if (!messages) {
      out.push(placeholder(place, m, ctx, 0, { type: 'unsupported', reason: `pack p${slot.pack} is a record this reader doesn't know. Update the app.` }));
      continue;
    }
    const rec = messages[slot.index];
    if (!rec) {
      out.push(placeholder(place, m, ctx, 0, { type: 'invalid', reason: `no message at slot ${slot.pack}.${slot.index}` }, 'mismatch'));
      continue;
    }
    out.push((await readMessageRecord(rec, m, ctx, place))!);
  }
  return out;
}

/** Hex of an address for display. */
export const shortAddress = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
export { toHex };
