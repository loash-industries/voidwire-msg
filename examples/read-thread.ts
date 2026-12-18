// Reads the example quilt the way a client does after fetching patches from
// Walrus: parse ~meta, test the filter, pick the user's threads, then verify,
// decrypt and decompress each message and order it by (term, seq).
//
//   npm run read -- bob        every message bob can read in this quilt
//   npm run read -- alice ops  one thread
//
// Run `npm run generate` first.

import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { bcs } from '@mysten/bcs';
import * as P from './protocol.ts';

type ThreadKeys = { thread_id: string; dek_v0: string; members: { address: string; added_at_ms: string }[]; gateways: { gateway: string }[] };
type GatewayObj = { quilt_seq: string; head: string };

const dir = new URL('./out/quilt-42/', import.meta.url).pathname;
const keys = JSON.parse(readFileSync(new URL('./out/keys.json', import.meta.url), 'utf8'));
const gateways: Record<string, GatewayObj> = keys.gateways; // in a real client: GatewayCaps read from Sui by gateway ID
const [user = 'bob', onlyThread] = process.argv.slice(2);
const me = P.fromHex(keys.users[user]);
const patch = (id: string) => new Uint8Array(readFileSync(`${dir}${id}.bin`));
const b = (x: Iterable<number>) => new Uint8Array(x);
const bcsLen = (schema: any, value: any) => schema.serialize(value).toBytes().length;

// 1. ~meta: which threads are in this quilt, and is anything here for me?
//    A newer meta version would still decode up to the end of its link prefix (spec 5.9).
const metaRec = P.decodeRecord(patch('~meta'));
const meta = metaRec.value ?? P.QuiltMetaLink.parse(b(P.Record.parse(patch('~meta')).data));
console.log(`quilt ${meta.quilt_seq}, gateway ${P.hex(b(meta.gateway)).slice(0, 12)}…, ${meta.message_count} messages, prev ${P.hex(b(meta.prev_blob_id!)).slice(0, 18)}…`);
if (meta.filter?.type === 'bloom') {
  const f = P.BloomFilter.parse(b(meta.filter.data));
  console.log(`filter has ${user}: ${P.bloomHas({ k: f.k, salt: b(f.salt), bits: b(f.bits) }, P.tag('address', me))}`);
} else {
  console.log('unknown filter type: treating the quilt as a possible match');
}

// 2. Threads I can decrypt: in a real client, threads where I'm a member and Seal gives me the DEK.
const mine = Object.entries(keys.threads as Record<string, ThreadKeys>)
  .filter(([name, t]) => t.members.some((m) => m.address === keys.users[user]) && (!onlyThread || name === onlyThread));

for (const [name, t] of mine) {
  const entry = meta.threads.find((e: any) => P.hex(b(e.thread_id)) === t.thread_id);
  if (!entry) continue;
  // The quilt counts for this term only if the term's gateway announced it (spec 5.5).
  // Here: the quilt is that gateway's GatewayCap head. In general: a QuiltSealed event
  // from that cap, or a walk back along its chain from the head.
  const termGateway = t.gateways[entry.term]?.gateway;
  if (!termGateway || P.hex(b(meta.gateway)) !== termGateway) throw new Error(`quilt from a gateway the thread didn't name for term ${entry.term}`);
  if (gateways[termGateway].head !== keys.quilt_blob_id) throw new Error('quilt not announced by the term\'s gateway');
  console.log(`\n# ${name} (${t.thread_id.slice(0, 18)}…) term ${entry.term}, seq ${entry.first_seq}..${entry.last_seq}, home gateway history: ${t.gateways.map((g) => g.gateway.slice(0, 10) + '…').join(' → ')}`);
  console.log(`  previous quilt for this thread: ${entry.prev_blob_id ? P.hex(b(entry.prev_blob_id)).slice(0, 18) + '…' : 'none'}`);
  const rows = entry.msg_ids.map((id: number[], i: number) => read(b(id), t, termGateway, entry.term, BigInt(entry.first_seq) + BigInt(i))).sort((x: any, y: any) => x.term - y.term || Number(x.seq - y.seq));
  let expect = { term: entry.term, seq: BigInt(entry.first_seq) };
  for (const r of rows) {
    if (r.term === expect.term && r.seq !== expect.seq) console.log(`  !! gap: ${expect.term}.${expect.seq} missing`);
    expect = { term: r.term, seq: r.seq + 1n };
    console.log(`  ${r.term}.${r.seq}  ${r.at}  ${r.from.slice(0, 10)}…  ${r.line}`);
  }
}

function read(msgId: Uint8Array, t: ThreadKeys, termGateway: string, entryTerm: number, entrySeq: bigint) {
  const rec = P.decodeRecord(patch(P.patchName(msgId)));
  if (rec.unknown || rec.type !== 'message') throw new Error(`not a message record: ${rec.type}/${rec.version}`);
  const sm = rec.value, envBytes = b(sm.envelope);

  // Position (spec 5.5): stored by the gateway, and must agree with the Thread
  // object and with the quilt's ThreadEntry, which the gateway's cap announced.
  const term = sm.term, seq = BigInt(sm.seq);
  if (P.hex(b(sm.gateway)) !== termGateway) throw new Error(`stored by a gateway the thread didn't name for term ${term}`);
  if (term !== entryTerm || seq !== entrySeq) throw new Error('position disagrees with ~meta');

  // From here on, anything this reader doesn't understand is shown as
  // unsupported in its place, ordered by its stored position (spec 5.9).
  const row = (line: string, from = '?', at = '??:??') => ({ term, seq, at, from, line });
  const e = P.Envelope.parse(envBytes);
  if (e.version !== 1) return row(`(unsupported envelope version ${e.version}, update the app)`);
  if (P.hex(b(e.gateway)) !== termGateway) throw new Error('envelope names a different gateway than the one that stored it');
  if (P.hex(b(e.msg_id)) !== P.hex(msgId) || P.hex(b(e.thread_id)) !== t.thread_id) throw new Error('wrong message or thread');
  if (e.ext.some((x: any) => x.critical)) return row('(unsupported critical header extension, update the app)');

  // Envelope signature: session key over everything before auth, then the wallet-signed delegation.
  if (e.auth.type !== 'session') return row(`(unsupported auth type ${e.auth.type})`);
  const s = P.SessionAuth.parse(b(e.auth.data));
  const pd = P.Delegation.parse(b(s.delegation));
  const d = { ...pd, sender: b(pd.sender), session_public_key: b(pd.session_public_key), expires_at_ms: BigInt(pd.expires_at_ms) };
  if (d.version !== 1 || d.session_key_scheme !== 'ed25519') return row('(unsupported delegation, update the app)');
  if (P.hex(d.sender) !== P.hex(b(e.sender)) || BigInt(e.created_at_ms) >= d.expires_at_ms) throw new Error('bad delegation');
  if (!P.suiPersonalVerify(d.sender, P.delegationText(d), b(d.wallet_signature))) throw new Error('bad wallet signature');
  const unsigned = envBytes.subarray(0, envBytes.length - bcsLen(P.Auth, e.auth));
  if (!P.ed25519Verify(d.session_public_key, P.h256(P.domain('envelope'), unsigned), b(s.signature))) throw new Error('bad envelope signature');
  // Membership when the gateway received it (spec 8.2): in a real client, the Thread's
  // members table, and its MembersChanged events if the sender has since left.
  const m = t.members.find((x) => x.address === P.hex(b(e.sender)));
  if (!m || BigInt(m.added_at_ms) > BigInt(sm.received_at_ms)) throw new Error('sender was not a member when the message was received');
  const from = P.hex(b(e.sender)), at = new Date(Number(e.created_at_ms)).toISOString().slice(11, 16);

  // Decrypt (AAD = header fields, version through ext, sliced from the stored bytes), then decompress.
  if (e.cipher !== 'aes-256-gcm') return row(`(unsupported cipher ${e.cipher})`, from, at);
  const aad = unsigned.subarray(0, unsigned.length - bcsLen(bcs.byteVector(), b(e.nonce)) - bcsLen(bcs.byteVector(), b(e.ciphertext)));
  let plain = P.open(P.fromHex(t.dek_v0), b(e.nonce), b(e.ciphertext), aad);
  if (e.compression === 'zstd') plain = new Uint8Array(zstdDecompressSync(plain));
  else if (e.compression !== 'none') return row(`(unsupported compression ${e.compression})`, from, at);
  const c = P.Content.parse(plain);

  let line: string;
  if (c.ext.some((x: any) => x.critical)) {
    line = '(unsupported critical extension, update the app)';
  } else if (c.kind === P.KIND.Text && c.version === 1) {
    const txt = P.Text.parse(b(c.data));
    line = txt.text;
    for (const a of txt.attachments) line += `  [${a.name}, ${a.size} B: ${fetchAttachment(msgId, e.chunks, a) ? 'chunks verified and decrypted' : 'FAILED'}]`;
  } else {
    // Unknown kind or kind version: keep its place in the thread, show it as unsupported (spec 5.9).
    line = `(unsupported message kind ${c.kind} v${c.version}, update the app)`;
  }
  // reply_to is in the plaintext envelope (spec 5.2), so it shows even for unsupported kinds.
  if (e.reply_to) line = `↪ ${P.patchName(b(e.reply_to))}  ${line}`;
  return row(line, from, at);
}

function fetchAttachment(msgId: Uint8Array, chunks: { size: number; digest: Iterable<number> }[], a: { first_chunk: number; chunk_count: number; key: Iterable<number>; plaintext_hash: Iterable<number> }) {
  const parts: Uint8Array[] = [];
  for (let i = a.first_chunk; i < a.first_chunk + a.chunk_count; i++) {
    const rec = patch(P.chunkName(msgId, i));
    if (P.hex(P.chunkDigest(rec)) !== P.hex(b(chunks[i].digest))) return false;
    const ch = P.decodeRecord(rec).value;
    parts.push(P.open(b(a.key), b(ch.nonce), b(ch.ciphertext), P.cat(P.domain('chunk'), msgId, P.u16le(i))));
  }
  return P.hex(P.h256(P.cat(...parts))) === P.hex(b(a.plaintext_hash));
}
