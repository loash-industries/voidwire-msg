// Reads the example quilt the way a client does after fetching patches from
// Walrus: parse ~meta, test the filter, pick the user's threads, then verify,
// decrypt and decompress each message and order it by receipt seq.
//
//   npm run read -- bob        every message bob can read in this quilt
//   npm run read -- alice ops  one thread
//
// Run `npm run generate` first.

import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import * as P from './protocol.ts';

const dir = new URL('./out/quilt-42/', import.meta.url).pathname;
const keys = JSON.parse(readFileSync(new URL('./out/keys.json', import.meta.url), 'utf8'));
const [user = 'bob', onlyThread] = process.argv.slice(2);
const me = P.fromHex(keys.users[user]);
const relayPk = P.fromHex(keys.relay_public_key);
const patch = (id: string) => new Uint8Array(readFileSync(`${dir}${id}.bin`));

// 1. ~meta: which threads are in this quilt, and is anything here for me?
const meta = P.Record.parse(patch('~meta')).body.Meta!;
const filter = { k: meta.filter.k, salt: new Uint8Array(meta.filter.salt), bits: new Uint8Array(meta.filter.bits) };
console.log(`quilt ${meta.quilt_seq}, shard ${meta.shard}, ${meta.message_count} messages, prev ${P.hex(new Uint8Array(meta.prev_blob_id!)).slice(0, 18)}…`);
console.log(`filter has ${user}: ${P.bloomHas(filter, P.tag('address', me))}`);

// 2. Threads I can decrypt: in a real client, threads where I'm a member and Seal gives me the DEK.
const mine = Object.entries(keys.threads as Record<string, { thread_id: string; dek_v0: string; members: string[] }>)
  .filter(([name, t]) => t.members.includes(keys.users[user]) && (!onlyThread || name === onlyThread));

for (const [name, t] of mine) {
  const entry = meta.threads.find((e) => P.hex(new Uint8Array(e.thread_id)) === t.thread_id);
  if (!entry) continue;
  console.log(`\n# ${name} (${t.thread_id.slice(0, 18)}…) seq ${entry.first_seq}..${entry.last_seq}, previous quilt for this thread: ${entry.prev_blob_id ? P.hex(new Uint8Array(entry.prev_blob_id)).slice(0, 18) + '…' : 'none'}`);
  const rows = entry.msg_ids.map((id) => read(new Uint8Array(id), t)).sort((a, b) => Number(a.seq - b.seq));
  let expect = BigInt(entry.first_seq);
  for (const r of rows) {
    if (r.seq !== expect) console.log(`  !! gap: seq ${expect} missing`);
    expect = r.seq + 1n;
    console.log(`  ${r.seq}  ${r.at}  ${r.from.slice(0, 10)}…  ${r.line}`);
  }
}

function read(msgId: Uint8Array, t: { thread_id: string; dek_v0: string; members: string[] }) {
  const sm = P.Record.parse(patch(P.patchName(msgId))).body.Message!;
  const e = sm.envelope, r = sm.receipt;
  const b = (x: Iterable<number>) => new Uint8Array(x);

  // Receipt: signed by the relay, and names this message and thread.
  const { signature: rSig, ...rFields } = r;
  if (!P.ed25519Verify(relayPk, P.h256(P.domain('receipt'), P.ReceiptUnsigned.serialize(rFields).toBytes()), b(rSig))) throw new Error('bad receipt');
  if (P.hex(b(r.msg_id)) !== P.hex(msgId) || P.hex(b(e.thread_id)) !== t.thread_id) throw new Error('wrong message or thread');

  // Envelope: session signature, and a delegation signed by the sender's wallet that was live at send time.
  const s = e.auth.Session!;
  const d = s.delegation;
  if (P.hex(b(d.sender)) !== P.hex(b(e.sender)) || BigInt(e.created_at_ms) >= BigInt(d.expires_at_ms)) throw new Error('bad delegation');
  if (!P.suiPersonalVerify(b(d.sender), P.delegationText(b(d.sender), b(d.session_public_key), BigInt(d.expires_at_ms)), b(d.wallet_signature))) throw new Error('bad wallet signature');
  const { auth, ...unsigned } = e;
  if (!P.ed25519Verify(b(d.session_public_key), P.h256(P.domain('envelope'), P.EnvelopeUnsigned.serialize(unsigned).toBytes()), b(s.signature))) throw new Error('bad envelope signature');
  if (!t.members.includes(P.hex(b(e.sender)))) throw new Error('sender is not a member');

  // Decrypt (AAD = header fields), then decompress if flag bit 0 is set.
  const { nonce, ciphertext, auth: _a, ...header } = e;
  let plain = P.open(P.fromHex(t.dek_v0), b(nonce), b(ciphertext), P.EnvelopeHeader.serialize(header).toBytes());
  if (e.flags & 1) plain = new Uint8Array(zstdDecompressSync(plain));
  const c = P.Content.parse(plain);

  let line: string;
  if (c.kind === P.KIND.Text) {
    const txt = P.Text.parse(b(c.data));
    line = txt.text;
    if (c.reply_to) line = `↪ ${P.patchName(b(c.reply_to))}  ${line}`;
    for (const a of txt.attachments) line += `  [${a.name}, ${a.size} B: ${fetchAttachment(msgId, e.chunks, a) ? 'chunks verified and decrypted' : 'FAILED'}]`;
  } else {
    // Unknown kind: keep its place in the thread, show it as unsupported (spec 5.9).
    line = `(unsupported message kind 0x${c.kind.toString(16)}, update the app)`;
  }
  return { seq: BigInt(r.seq), at: new Date(Number(e.created_at_ms)).toISOString().slice(11, 16), from: P.hex(b(e.sender)), line };
}

function fetchAttachment(msgId: Uint8Array, chunks: { size: number; digest: Iterable<number> }[], a: { first_chunk: number; chunk_count: number; key: Iterable<number>; plaintext_hash: Iterable<number> }) {
  const parts: Uint8Array[] = [];
  for (let i = a.first_chunk; i < a.first_chunk + a.chunk_count; i++) {
    const rec = patch(P.chunkName(msgId, i));
    if (P.hex(P.chunkDigest(rec)) !== P.hex(new Uint8Array(chunks[i].digest))) return false;
    const ch = P.Record.parse(rec).body.Chunk!;
    parts.push(P.open(new Uint8Array(a.key), new Uint8Array(ch.nonce), new Uint8Array(ch.ciphertext), P.cat(P.domain('chunk'), msgId, P.u16le(i))));
  }
  return P.hex(P.h256(P.cat(...parts))) === P.hex(new Uint8Array(a.plaintext_hash));
}
