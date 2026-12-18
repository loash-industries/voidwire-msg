// Builds one example quilt by following spec/quilt-relay-spec.md: two threads,
// six messages, one attachment split into two chunks, a ~meta patch and a ~dir
// patch. Writes:
//   out/quilt-42/<patch identifier>.bin   each patch's exact Record bytes
//   out/keys.json                         the example's test keys (public on purpose)
//   quilt-example.json                    the whole thing as an object of objects
//
// Everything is derived from fixed seeds, so the output is the same on every run.
// Blob IDs are placeholders: real ones come out of Walrus encoding.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import { bcs } from '@mysten/bcs';
import * as P from './protocol.ts';

const te = new TextEncoder();
const seed = (label: string) => P.h256(te.encode(`quilt-relay/example/${label}`));
const T0 = Date.parse('2026-12-18T19:00:00Z');

// ---------- actors ----------
const relay = P.keypair(seed('relay'));
const users = Object.fromEntries(
  ['alice', 'bob', 'carol'].map((n) => [n, { wallet: P.keypair(seed(`${n}/wallet`)), session: P.keypair(seed(`${n}/session`)) }]),
);
const ouLoash = seed('ou/loash-industries'); // an Armature OU object ID
const SHARD_COUNT = 1;
const QUILT_SEQ = 42n;
const prevQuiltBlob = seed('blob/41'); // placeholder blob ID of quilt 41
const thisQuiltBlob = seed('blob/42'); // placeholder blob ID of this quilt

const threads = {
  ops: { id: seed('thread/ops'), dek: seed('dek/ops/v0'), members: ['alice', 'bob', 'carol'], scope: { Ou: P.hex(ouLoash) }, nextSeq: 17n, prev: prevQuiltBlob },
  dm: { id: seed('thread/dm-alice-bob'), dek: seed('dek/dm/v0'), members: ['alice', 'bob'], scope: { Members: true }, nextSeq: 1n, prev: null },
};
type ThreadName = keyof typeof threads;

// One delegation per user, signed by their wallet when the app connects (spec 5.2).
const delegations = Object.fromEntries(
  Object.entries(users).map(([n, u]) => {
    const expires = BigInt(T0 + 24 * 3600_000);
    const text = P.delegationText(u.wallet.address, u.session.publicKey, expires);
    return [n, { sender: u.wallet.address, session_public_key: u.session.publicKey, expires_at_ms: expires, wallet_signature: P.suiPersonalSign(u.wallet, text) }];
  }),
);

// ---------- build messages ----------
type Built = { thread: ThreadName; msgId: Uint8Array; seq: bigint; record: Uint8Array; chunks: { name: string; record: Uint8Array }[]; plain: any };
const built: Built[] = [];
let counter = 0;

function send(from: string, thread: ThreadName, minute: number, content: { kind: number; data: Uint8Array; reply_to?: Uint8Array | null; extensions?: any[] }, attachment?: { name: string; mime: string; bytes: Uint8Array; chunkBytes: number }, plain?: any) {
  const t = threads[thread];
  const u = users[from];
  const msgId = seed(`msg/${counter++}`).subarray(0, 16);
  const createdAt = BigInt(T0 + minute * 60_000);

  // Attachment: file key, chunks, digests (spec 5.10)
  const chunks: Built['chunks'] = [];
  const chunkInfos: { size: number; digest: Uint8Array }[] = [];
  const attachments: any[] = [];
  if (attachment) {
    const fileKey = seed(`filekey/${counter}`);
    const n = Math.ceil(attachment.bytes.length / attachment.chunkBytes);
    for (let i = 0; i < n; i++) {
      const nonce = seed(`chunknonce/${counter}/${i}`).subarray(0, 12);
      const aad = P.cat(P.domain('chunk'), msgId, P.u16le(i));
      const ct = P.seal(fileKey, nonce, attachment.bytes.subarray(i * attachment.chunkBytes, (i + 1) * attachment.chunkBytes), aad);
      const rec = P.Record.serialize({ magic: P.RECORD_MAGIC, version: 1, body: { Chunk: { msg_id: msgId, index: i, nonce, ciphertext: ct } } }).toBytes();
      chunks.push({ name: P.chunkName(msgId, i), record: rec });
      chunkInfos.push({ size: rec.length, digest: P.chunkDigest(rec) });
    }
    attachments.push({ first_chunk: 0, chunk_count: n, name: attachment.name, mime: attachment.mime, size: BigInt(attachment.bytes.length), plaintext_hash: P.h256(attachment.bytes), key: fileKey });
  }

  // Content (spec 5.3). Text messages get their attachments spliced in here.
  let data = content.data;
  if (content.kind === P.KIND.Text && attachments.length) {
    const txt = P.Text.parse(data);
    data = P.Text.serialize({ ...txt, attachments }).toBytes();
  }
  const contentBytes = P.Content.serialize({ kind: content.kind, reply_to: content.reply_to ?? null, data, extensions: content.extensions ?? [] }).toBytes();
  const zipped = new Uint8Array(zstdCompressSync(contentBytes));
  const useZstd = zipped.length < contentBytes.length;
  const plaintext = useZstd ? zipped : contentBytes;

  const header = { version: 1, msg_id: msgId, thread_id: t.id, sender: u.wallet.address, created_at_ms: createdAt, key_version: 0, flags: useZstd ? 1 : 0, dict_id: 0, chunks: chunkInfos };
  const nonce = seed(`nonce/${counter}`).subarray(0, 12);
  const ciphertext = P.seal(t.dek, nonce, plaintext, P.EnvelopeHeader.serialize(header).toBytes());
  const unsigned = P.EnvelopeUnsigned.serialize({ ...header, nonce, ciphertext }).toBytes();
  const signature = P.ed25519Sign(u.session, P.h256(P.domain('envelope'), unsigned));
  const envelope = { ...header, nonce, ciphertext, auth: { Session: { delegation: delegations[from], signature } } };

  // Relay receipt (spec 5.5)
  const seq = t.nextSeq++;
  const rUnsigned = { relay: relay.address, msg_id: msgId, thread_id: t.id, seq, received_at_ms: createdAt + 350n };
  const rSig = P.ed25519Sign(relay, P.h256(P.domain('receipt'), P.ReceiptUnsigned.serialize(rUnsigned).toBytes()));
  const record = P.Record.serialize({ magic: P.RECORD_MAGIC, version: 1, body: { Message: { envelope, receipt: { ...rUnsigned, signature: rSig } } } }).toBytes();

  built.push({ thread, msgId, seq, record, chunks, plain: { from, created_at: new Date(Number(createdAt)).toISOString(), compressed: useZstd, ...plain } });
  return msgId;
}

const text = (s: string, mentions: any[] = []) => ({ kind: P.KIND.Text, data: P.Text.serialize({ format: 1, text: s, attachments: [], mentions }).toBytes() });

const m1 = send('alice', 'ops', 0, text('Fleet forms at the Loash gate at 19:30. Bring fuel for two jumps and check your fittings before you undock. Haulers stay behind the screen until we clear the gate.', [{ Ou: ouLoash }]), undefined, { kind: 'Text', text: 'Fleet forms at the Loash gate at 19:30. Bring fuel for two jumps and check your fittings before you undock. Haulers stay behind the screen until we clear the gate.', mentions: ['ou:loash-industries'] });
send('bob', 'ops', 2, { ...text('In. Bringing two haulers.'), reply_to: m1 }, undefined, { kind: 'Text', text: 'In. Bringing two haulers.', reply_to: P.patchName(m1) });
const d1 = send('bob', 'dm', 3, text('gm. Do you have the route?'), undefined, { kind: 'Text', text: 'gm. Do you have the route?' });
send('alice', 'dm', 4, { ...text('Carol is posting it in ops now.'), reply_to: d1 }, undefined, { kind: 'Text', text: 'Carol is posting it in ops now.', reply_to: P.patchName(d1) });
const png = new Uint8Array(6000).map((_, i) => (i * 31 + 7) & 0xff); // stand-in for a 6 KB image
send('carol', 'ops', 6, text('Route attached.'), { name: 'route.png', mime: 'image/png', bytes: png, chunkBytes: 4096 }, { kind: 'Text', text: 'Route attached.', attachments: ['route.png (6,000 bytes, 2 chunks of up to 4,096 bytes for the example. The default is 4 MiB)'] });
// An app-specific kind (0x8001) with a non-critical extension, to show version skew (spec 5.9).
const FleetPing = bcs.struct('FleetPing', { fleet: bcs.string(), eta_ms: bcs.u64() });
send('alice', 'ops', 8, { kind: 0x8001, data: FleetPing.serialize({ fleet: 'Alpha', eta_ms: BigInt(T0 + 30 * 60_000) }).toBytes(), extensions: [{ tag: 0x8001, critical: false, data: te.encode('client=triex-web/0.4') }] }, undefined, { kind: '0x8001 (app-specific FleetPing)', fleet: 'Alpha', note: 'A client that does not know kind 0x8001 shows "unsupported message" at seq 20 and keeps going' });

// ---------- ~meta and ~dir (spec 5.6, 5.7, 5.11) ----------
const threadEntries = (Object.keys(threads) as ThreadName[]).map((name) => {
  const msgs = built.filter((b) => b.thread === name).sort((a, b) => Number(a.seq - b.seq));
  return { thread_id: threads[name].id, prev_blob_id: threads[name].prev, first_seq: msgs[0].seq, last_seq: msgs.at(-1)!.seq, msg_ids: msgs.map((m) => m.msgId) };
});

const tags: Uint8Array[] = [];
for (const b of built) {
  const t = threads[b.thread];
  tags.push(P.tag('thread', t.id));
  // Threads with 9 or fewer members tag every member, otherwise just the sender (spec 5.7).
  for (const m of t.members) tags.push(P.tag('address', users[m].wallet.address));
  if (b.thread === 'ops') tags.push(P.tag('ou', ouLoash));
}
const filter = P.bloom(tags, seed('filtersalt/42').subarray(0, 16));

const meta = {
  version: 1, relay: relay.address, quilt_seq: QUILT_SEQ, shard: 0, shard_count: SHARD_COUNT, prev_blob_id: prevQuiltBlob,
  first_received_ms: BigInt(T0 + 350), last_received_ms: BigInt(T0 + 8 * 60_000 + 350), message_count: built.length, threads: threadEntries, filter,
};
const metaRecord = P.Record.serialize({ magic: P.RECORD_MAGIC, version: 1, body: { Meta: meta } }).toBytes();

// The directory in quilt 42 covers quilts up to 41, since a quilt can't name its own blob ID.
const directory = { relay: relay.address, shard: 0, as_of_quilt_seq: QUILT_SEQ - 1n, prev_directory: seed('blob/27'), threads: [{ thread_id: threads.ops.id, last_blob_id: prevQuiltBlob, last_quilt_seq: 41n, last_seq: 16n }] };
const dirRecord = P.Record.serialize({ magic: P.RECORD_MAGIC, version: 1, body: { Directory: directory } }).toBytes();

// ---------- the quilt ----------
const patches = new Map<string, Uint8Array>();
for (const b of built) {
  patches.set(P.patchName(b.msgId), b.record);
  for (const c of b.chunks) patches.set(c.name, c.record);
}
patches.set('~meta', metaRecord);
patches.set('~dir', dirRecord);
const plan = P.planQuilt([...patches].map(([identifier, bytes]) => ({ identifier, bytes: bytes.length })));

// ---------- write outputs ----------
const outDir = new URL('./out/quilt-42/', import.meta.url).pathname;
rmSync(new URL('./out/', import.meta.url).pathname, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const [name, bytes] of patches) writeFileSync(outDir + name + '.bin', bytes);

writeFileSync(new URL('./out/keys.json', import.meta.url), JSON.stringify({
  note: 'Test keys for this example only. In a real deployment DEKs come from Seal and never leave the client.',
  quilt_blob_id: P.hex(thisQuiltBlob),
  relay_public_key: P.hex(relay.publicKey),
  threads: Object.fromEntries(Object.entries(threads).map(([n, t]) => [n, { thread_id: P.hex(t.id), dek_v0: P.hex(t.dek), members: t.members.map((m) => P.hex(users[m].wallet.address)) }])),
  users: Object.fromEntries(Object.entries(users).map(([n, u]) => [n, P.hex(u.wallet.address)])),
}, null, 2) + '\n');

// JSON view: bytes as hex, long byte strings shortened, u64 as strings.
const show = (v: any): any => {
  if (v instanceof Uint8Array) return v.length > 48 ? `${P.hex(v.subarray(0, 24))}…(${v.length} bytes)` : P.hex(v);
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(show);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => k !== '$kind').map(([k, x]) => [k, show(x)]));
  return v;
};
const decoded = (bytes: Uint8Array) => show(P.Record.parse(bytes));

const example = {
  about: 'One sealed quilt (quilt_seq 42) from the Quilt Relay spec, shown as an object of objects. Generated by examples/generate.ts. Blob IDs are placeholders, and the keys in out/keys.json are public test keys.',
  sui: {
    threads: Object.fromEntries(Object.entries(threads).map(([n, t]) => [P.hex(t.id), {
      type: 'quilt_relay::thread::Thread',
      label: n,
      scope: t.scope,
      admins: [P.hex(users.alice.wallet.address)],
      members: Object.fromEntries(t.members.map((m) => [P.hex(users[m].wallet.address), { name: m, added_at_ms: String(T0 - 86400_000), added_by: P.hex(users.alice.wallet.address) }])),
      keys: [{ key_version: 0, encrypted_key: '<Seal ciphertext of the DEK, identity = thread_id ‖ u32_le(0)>', ou_epoch: n === 'ops' ? '3' : null }],
      shard: P.shardOf(t.id, SHARD_COUNT),
    }])),
    shard_heads: {
      [P.hex(seed('object/shardhead/0'))]: {
        type: 'quilt_relay::announce::ShardHead', relay: P.hex(relay.address), shard: 0,
        before: { quilt_seq: '41', head: P.hex(prevQuiltBlob), directory: P.hex(seed('blob/27')) },
        after: { quilt_seq: '42', head: P.hex(thisQuiltBlob), directory: P.hex(thisQuiltBlob) },
      },
    },
    events: {
      QuiltSealed: show({
        relay: relay.address, blob_id: thisQuiltBlob, blob_object_id: seed('object/blob/42'), end_epoch: 72, quilt_seq: QUILT_SEQ, shard: 0, shard_count: SHARD_COUNT,
        prev_blob_id: prevQuiltBlob, has_directory: true, first_received_ms: meta.first_received_ms, last_received_ms: meta.last_received_ms,
        message_count: built.length, filter_kind: 1, filter_k: filter.k, filter_salt: filter.salt, filter: filter.bits,
      }),
    },
  },
  walrus: {
    quilts: {
      [P.hex(thisQuiltBlob)]: {
        quilt_seq: 42,
        symbol_size: plan.symbolSize,
        column_bytes: plan.columnBytes,
        index_columns: plan.indexCols,
        columns_used: `${plan.columnsUsed} of ${P.COLS}`,
        encoded_bytes: plan.encodedBytes,
        billed_units: plan.units,
        patches: Object.fromEntries(plan.layout.map((p) => [p.identifier, {
          columns: `${p.startCol}..${p.endCol}`,
          record_bytes: p.bytes,
          record: decoded(patches.get(p.identifier)!),
        }])),
      },
    },
  },
  decrypted_threads: Object.fromEntries((Object.keys(threads) as ThreadName[]).map((n) => [P.hex(threads[n].id), {
    label: n,
    messages: Object.fromEntries(built.filter((b) => b.thread === n).map((b) => [String(b.seq), { msg_id: P.patchName(b.msgId), ...b.plain, from: `${b.plain.from} ${P.hex(users[b.plain.from].wallet.address)}` }])),
  }])),
};
writeFileSync(new URL('./quilt-example.json', import.meta.url), JSON.stringify(example, null, 2) + '\n');

console.log(`quilt 42: ${patches.size} patches, symbol size ${plan.symbolSize}, ${plan.columnsUsed}/${P.COLS} columns, ${plan.units} units`);
for (const p of plan.layout) console.log(`  ${p.identifier.padEnd(26)} cols ${String(p.startCol).padStart(3)}..${String(p.endCol).padEnd(3)} ${p.bytes} B`);
