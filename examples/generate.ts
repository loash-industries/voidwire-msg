// Builds one example quilt by following spec/voidwire-msg-spec.md (Draft v0.5):
// one gateway, two threads, six messages, one attachment split into two chunks,
// a quilt.meta patch and a one-bucket directory (quilt.dir.0). The dm thread moved here from another gateway,
// so its messages are in term 1. Writes:
//   out/quilt-42/<patch identifier>.bin   each patch's exact Record bytes
//   out/keys.json                         the example's test keys (public on purpose)
//   quilt-example.json                    the whole thing as an object of objects
//
// Everything is derived from fixed seeds, so the output is the same on every run.
// Blob IDs and object IDs are placeholders: real ones come out of Walrus and Sui.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import { bcs } from '@mysten/bcs';
import * as P from './protocol.ts';

const te = new TextEncoder();
const seed = (label: string) => P.h256(te.encode(`voidwire-msg/example/${label}`));
const T0 = Date.parse('2026-12-18T19:00:00Z');

// ---------- gateways (spec 6.2) ----------
// Each gateway is just a GatewayCap on Sui: its object ID is the gateway ID.
// The gateway that sealed this quilt, and the one the dm thread used before it moved.
const gateway = { id: seed('object/gateway/public'), sealer: P.keypair(seed('gateway/public/sealer')) };
const oldGateway = { id: seed('object/gateway/other') };

// ---------- actors ----------
const users = Object.fromEntries(
  ['alice', 'bob', 'carol'].map((n) => [n, { wallet: P.keypair(seed(`${n}/wallet`)), session: P.keypair(seed(`${n}/session`)) }]),
);
const ouLoash = seed('ou/loash-industries'); // an Armature OU object ID
const DIR_BUCKETS = 1;
const QUILT_SEQ = 42n;
const prevQuiltBlob = seed('blob/41'); // placeholder blob ID of quilt 41
const thisQuiltBlob = seed('blob/42'); // placeholder blob ID of this quilt
const PACKAGE_ID = seed('object/package'); // placeholder for the shared package's original ID
// The Sui clock when this quilt was announced: its oldest message had waited the 12 hours, plus the time to store it.
const ANNOUNCED_AT = T0 + 12 * 3600_000 + 4 * 60_000;

// Thread.gateways: the home gateway history. The last entry is current, and its index is the term (spec 5.12).
const threads = {
  ops: { id: seed('thread/ops'), dek: seed('dek/ops/v0'), members: ['alice', 'bob', 'carol'], scope: 'ou', scopeData: ouLoash,
    gateways: [{ gateway: gateway.id, started_at_ms: T0 - 30 * 86400_000 }], nextSeq: 17n, prev: prevQuiltBlob },
  dm: { id: seed('thread/dm-alice-bob'), dek: seed('dek/dm/v0'), members: ['alice', 'bob'], scope: 'members', scopeData: new Uint8Array(),
    gateways: [{ gateway: oldGateway.id, started_at_ms: T0 - 7 * 86400_000 }, { gateway: gateway.id, started_at_ms: T0 - 3600_000 }], nextSeq: 1n, prev: null },
};
type ThreadName = keyof typeof threads;
const termOf = (t: ThreadName) => threads[t].gateways.length - 1;

// One delegation per user, signed by their wallet when the app connects (spec 5.2).
// The SDK's default is "seal-session", which reuses the Seal session key's wallet
// signature. Seal's message format is pinned in M0, so this example uses "session",
// whose text is defined by the spec.
const delegations = Object.fromEntries(
  Object.entries(users).map(([n, u]) => {
    const d = { version: 1, sender: u.wallet.address, package_id: PACKAGE_ID, session_key_scheme: 'ed25519', session_public_key: u.session.publicKey, expires_at_ms: BigInt(T0 + 24 * 3600_000) };
    return [n, { ...d, wallet_signature: P.suiPersonalSign(u.wallet, P.delegationText(d)) }];
  }),
);

// ---------- build messages ----------
type Built = { thread: ThreadName; msgId: Uint8Array; term: number; seq: bigint; record: Uint8Array; chunks: { name: string; record: Uint8Array }[]; plain: any };
const built: Built[] = [];
let counter = 0;

type ContentIn = { kind: string; version?: number; data: Uint8Array; reply_to?: Uint8Array | null; ext?: any[] }; // reply_to goes in the envelope

function send(from: string, thread: ThreadName, minute: number, content: ContentIn, attachment?: { name: string; mime: string; bytes: Uint8Array; chunkBytes: number }, plain?: any) {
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
      const rec = P.encodeRecord('chunk', { msg_id: msgId, index: i, nonce, ciphertext: ct });
      chunks.push({ name: P.chunkName(msgId, i), record: rec });
      chunkInfos.push({ size: rec.length, digest: P.chunkDigest(rec) });
    }
    attachments.push({ first_chunk: 0, chunk_count: n, name: attachment.name, mime: attachment.mime, size: BigInt(attachment.bytes.length), plaintext_hash: P.h256(attachment.bytes), key: fileKey, ext: [] });
  }

  // Content (spec 5.3). Text messages get their attachments spliced in here.
  let data = content.data;
  if (content.kind === P.KIND.Text && attachments.length) {
    const txt = P.Text.parse(data);
    data = P.Text.serialize({ ...txt, attachments }).toBytes();
  }
  const contentBytes = P.Content.serialize({ kind: content.kind, version: content.version ?? 1, data, ext: content.ext ?? [] }).toBytes();
  const zipped = new Uint8Array(zstdCompressSync(contentBytes));
  const useZstd = zipped.length < contentBytes.length;
  const plaintext = useZstd ? zipped : contentBytes;

  // Envelope (spec 5.2). It names the thread's home gateway, which the signature covers.
  // reply_to is a plaintext header field, so anyone can build the reply structure.
  const header = {
    version: 1, gateway: gateway.id, msg_id: msgId, thread_id: t.id, sender: u.wallet.address, created_at_ms: createdAt, reply_to: content.reply_to ?? null, key_version: 0,
    cipher: 'aes-256-gcm', compression: useZstd ? 'zstd' : 'none', dict: null, chunks: chunkInfos, ext: [],
  };
  const nonce = seed(`nonce/${counter}`).subarray(0, 12);
  const ciphertext = P.seal(t.dek, nonce, plaintext, P.EnvelopeHeader.serialize(header).toBytes());
  const unsigned = P.EnvelopeUnsigned.serialize({ ...header, nonce, ciphertext }).toBytes();
  const signature = P.ed25519Sign(u.session, P.h256(P.domain('envelope'), unsigned));
  const auth = { type: 'session', data: P.SessionAuth.serialize({ delegation: P.Delegation.serialize(delegations[from]).toBytes(), signature }).toBytes() };
  const envelopeBytes = P.Envelope.serialize({ ...header, nonce, ciphertext, auth }).toBytes();

  // Position (spec 5.5): term from Thread.gateways, seq contiguous within the term.
  // Unsigned: the gateway vouches for it by announcing the quilt with its GatewayCap.
  const term = termOf(thread);
  const seq = t.nextSeq++;
  const record = P.encodeRecord('message', { envelope: envelopeBytes, gateway: gateway.id, term, seq, received_at_ms: createdAt + 350n, ext: [] });

  built.push({ thread, msgId, term, seq, record, chunks, plain: { from, created_at: new Date(Number(createdAt)).toISOString(), compression: header.compression, ...plain } });
  return msgId;
}

const text = (s: string, mentions: any[] = []) => ({ kind: P.KIND.Text, data: P.Text.serialize({ format: 'markdown', text: s, attachments: [], mentions }).toBytes() });

const m1 = send('alice', 'ops', 0, text('Fleet forms at the Loash gate at 19:30. Bring fuel for two jumps and check your fittings before you undock. Haulers stay behind the screen until we clear the gate.', [{ type: 'ou', id: ouLoash }]), undefined, { kind: 'text', text: 'Fleet forms at the Loash gate at 19:30. Bring fuel for two jumps and check your fittings before you undock. Haulers stay behind the screen until we clear the gate.', mentions: ['ou:loash-industries'] });
send('bob', 'ops', 2, { ...text('In. Bringing two haulers.'), reply_to: m1 }, undefined, { kind: 'text', text: 'In. Bringing two haulers.', reply_to: P.b64url(m1) });
const d1 = send('bob', 'dm', 3, text('gm. Do you have the route?'), undefined, { kind: 'text', text: 'gm. Do you have the route?' });
send('alice', 'dm', 4, { ...text('Carol is posting it in ops now.'), reply_to: d1 }, undefined, { kind: 'text', text: 'Carol is posting it in ops now.', reply_to: P.b64url(d1) });
const png = new Uint8Array(6000).map((_, i) => (i * 31 + 7) & 0xff); // stand-in for a 6 KB image
send('carol', 'ops', 6, text('Route attached.'), { name: 'route.png', mime: 'image/png', bytes: png, chunkBytes: 4096 }, { kind: 'text', text: 'Route attached.', attachments: ['route.png (6,000 bytes, 2 chunks of up to 4,096 bytes for the example. The default is 4 MiB)'] });
// An app-specific kind with a reverse-DNS name and a non-critical extension, to show version skew (spec 5.9).
const FleetPing = bcs.struct('FleetPing', { fleet: bcs.string(), eta_ms: bcs.u64() });
send('alice', 'ops', 8, { kind: 'com.example.fleet-ping', data: FleetPing.serialize({ fleet: 'Alpha', eta_ms: BigInt(T0 + 30 * 60_000) }).toBytes(), ext: [{ name: 'com.example.client', critical: false, data: te.encode('example-web/0.4') }] }, undefined, { kind: 'com.example.fleet-ping (app-specific)', fleet: 'Alpha', note: 'A client that does not know this kind shows "unsupported message" at position 0.20 and keeps going' });

// ---------- packs (spec 5.6) ----------
// Messages go into packs in the order the gateway accepted them. A pack fills one column or 16 KiB,
// whichever is larger, and the column width depends on the symbol size. Slots don't change the size
// of quilt.meta, so plan with placeholder slots, then fill in the real ones from the chosen packing.
// That changes no sizes, so the plan still holds.
let packed = { packs: [] as Uint8Array[], slots: built.map(() => ({ pack: 0, index: 0 })) };
const slotOf = (b: Built) => packed.slots[built.indexOf(b)];

// ---------- quilt.meta and the directory (spec 5.6, 5.7, 5.11) ----------
const entriesFor = () => (Object.keys(threads) as ThreadName[]).map((name) => {
  const msgs = built.filter((b) => b.thread === name).sort((a, b) => Number(a.seq - b.seq));
  return { thread_id: threads[name].id, prev_blob_id: threads[name].prev, term: termOf(name), first_seq: msgs[0].seq, last_seq: msgs.at(-1)!.seq, msg_ids: msgs.map((m) => m.msgId), slots: msgs.map(slotOf), ext: [] };
});
let threadEntries = entriesFor();

const tags: Uint8Array[] = [];
for (const b of built) {
  const t = threads[b.thread];
  tags.push(P.tag('thread', t.id));
  // A members thread with 9 or fewer members tags every member. Otherwise, and on an OU thread,
  // which keeps no member list, just the sender (spec 5.7).
  const tagged = t.scope === 'members' && t.members.length <= 9 ? t.members : [b.plain.from];
  for (const m of tagged) tags.push(P.tag('address', users[m].wallet.address));
  if (b.thread === 'ops') tags.push(P.tag('ou', ouLoash));
}
const bloom = P.bloom(tags, seed('filtersalt/42').subarray(0, 16));
const filter = { type: 'bloom', data: P.BloomFilter.serialize(bloom).toBytes() };

const meta = {
  gateway: gateway.id, quilt_seq: QUILT_SEQ, prev_blob_id: prevQuiltBlob,
  first_received_ms: BigInt(T0 + 350), last_received_ms: BigInt(T0 + 8 * 60_000 + 350), message_count: built.length, threads: threadEntries,
  filter, ext: [],
};
let metaRecord = P.encodeRecord('meta', meta);

// The directory in quilt 42 covers quilts up to 41, since a quilt can't name its own blob ID.
// A small gateway uses one bucket, so every thread is in quilt.dir.0.
const directory = {
  gateway: gateway.id, bucket: 0, bucket_count: DIR_BUCKETS, as_of_quilt_seq: QUILT_SEQ - 1n, prev_directory: seed('blob/27'),
  threads: [{ thread_id: threads.ops.id, last_blob_id: prevQuiltBlob, last_quilt_seq: 41n, term: 0, last_seq: 16n, ext: [] }], ext: [],
};
const dirRecord = P.encodeRecord('dir', directory);

// ---------- the quilt ----------
const others = () => {
  const o: { identifier: string; bytes: Uint8Array }[] = [];
  for (const b of built) for (const c of b.chunks) o.push({ identifier: c.name, bytes: c.record });
  o.push({ identifier: P.META_PATCH, bytes: metaRecord }, { identifier: P.dirPatchName(0), bytes: dirRecord });
  return o;
};
const planned = P.planPackedQuilt(built.map((b) => b.record), others());
if (!planned) throw new Error('the example does not fit one quilt');
packed = planned.packed;
threadEntries = entriesFor();
metaRecord = P.encodeRecord('meta', { ...meta, threads: threadEntries });
const patches = new Map<string, Uint8Array>([...planned.patches.filter((p) => p.identifier !== P.META_PATCH).map((p) => [p.identifier, p.bytes] as const), [P.META_PATCH, metaRecord]]);
const plan = P.planAt([...patches].map(([identifier, bytes]) => ({ identifier, bytes: bytes.length })), planned.plan.symbolSize)!;
if (!plan) throw new Error('quilt.meta changed size after slots were filled in');

// ---------- write outputs ----------
const outDir = new URL('./out/quilt-42/', import.meta.url).pathname;
rmSync(new URL('./out/', import.meta.url).pathname, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const [name, bytes] of patches) writeFileSync(outDir + name + '.bin', bytes);

// What a reader would get from Sui: GatewayCaps and Thread objects (spec 6.1, 6.2).
// A reader needs a cap's head, to check which gateway announced a quilt. This is after quilt 42.
const gatewayObjects = {
  [P.hex(gateway.id)]: { quilt_seq: '42', head: P.hex(thisQuiltBlob) },
  [P.hex(oldGateway.id)]: { quilt_seq: '310', head: P.hex(seed('blob/other/310')) },
};
const addedAt = String(T0 - 86400_000);
const threadGateways = (t: ThreadName) => threads[t].gateways.map((g) => ({ gateway: P.hex(g.gateway), started_at_ms: String(g.started_at_ms) }));

writeFileSync(new URL('./out/keys.json', import.meta.url), JSON.stringify({
  note: 'Test keys for this example only. In a real deployment DEKs come from Seal and never leave the client, and GatewayCaps and threads are read from Sui. quilt_announced_at_ms is QuiltSealed.announced_at_ms. Each member has the periods a members thread keeps on its Thread object. For the OU thread they stand in for the OU board, which a real client reads from Armature.',
  package_id: P.hex(PACKAGE_ID),
  quilt_blob_id: P.hex(thisQuiltBlob),
  quilt_announced_at_ms: String(ANNOUNCED_AT),
  gateways: gatewayObjects,
  threads: Object.fromEntries(Object.entries(threads).map(([n, t]) => [n, { thread_id: P.hex(t.id), dek_v0: P.hex(t.dek), members: t.members.map((m) => ({ address: P.hex(users[m].wallet.address), periods: [{ added_at_ms: addedAt, removed_at_ms: null }] })), gateways: threadGateways(n as ThreadName) }])),
  users: Object.fromEntries(Object.entries(users).map(([n, u]) => [n, P.hex(u.wallet.address)])),
}, null, 2) + '\n');

// JSON view: bytes as hex, long byte strings shortened, u64 as strings. Nested
// byte fields that hold BCS (envelope, auth, filter) are decoded too.
const show = (v: any): any => {
  if (v instanceof Uint8Array) return v.length > 48 ? `${P.hex(v.subarray(0, 24))}…(${v.length} bytes)` : P.hex(v);
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.every((x) => typeof x === 'number') && v.length ? show(new Uint8Array(v)) : v.map(show);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => k !== '$kind').map(([k, x]) => [k, show(x)]));
  return v;
};
const u8 = (x: Iterable<number>) => new Uint8Array(x);
function decoded(bytes: Uint8Array) {
  const r = P.decodeRecord(bytes);
  let value = r.value;
  if (r.type === 'message') {
    const env = P.Envelope.parse(u8(value.envelope));
    const sa = P.SessionAuth.parse(u8(env.auth.data));
    const auth = { type: env.auth.type, data: { delegation: P.Delegation.parse(u8(sa.delegation)), signature: sa.signature } };
    value = { ...value, envelope: { ...env, auth } };
  }
  // A pack holds encoded message records, each decoded in turn (spec 5.6).
  if (r.type === 'pack') value = { messages: value.messages.map((m: number[], index: number) => ({ index, record: decoded(u8(m)) })) };
  if (r.type === 'meta') value = { ...value, filter: { type: value.filter.type, data: P.BloomFilter.parse(u8(value.filter.data)) } };
  return show({ magic: '0x534d', format: P.RECORD_FORMAT, type: r.type, version: r.version, data: value });
}

const example = {
  about: 'One sealed quilt (quilt_seq 42) from the Voidwire Msg spec, Draft v0.5, shown as an object of objects. Generated by examples/generate.ts. Blob IDs and object IDs are placeholders, and the keys in out/keys.json are public test keys.',
  sui: {
    gateway_caps: {
      [P.hex(gateway.id)]: {
        type: 'voidwire_msg::gateway::GatewayCap', owner: P.hex(gateway.sealer.address),
        before: { quilt_seq: '41', head: P.hex(prevQuiltBlob), directory: P.hex(seed('blob/27')), dir_buckets: DIR_BUCKETS },
        after: { quilt_seq: '42', head: P.hex(thisQuiltBlob), directory: P.hex(thisQuiltBlob), dir_buckets: DIR_BUCKETS },
      },
      [P.hex(oldGateway.id)]: { type: 'voidwire_msg::gateway::GatewayCap', note: 'Another operator. The dm thread was homed here in term 0', ...gatewayObjects[P.hex(oldGateway.id)] },
    },
    threads: Object.fromEntries(Object.entries(threads).map(([n, t]) => [P.hex(t.id), {
      type: 'voidwire_msg::thread::Thread',
      label: n,
      scope: t.scope,
      scope_data: t.scopeData.length ? P.hex(t.scopeData) : '0x',
      // A members thread keeps its admins and every member's periods. An OU thread keeps neither:
      // its members are the OU's governance members, read from Armature (spec 6.1).
      admins: (t.scope === 'members' ? t.members : []).map((m) => P.hex(users[m].wallet.address)),
      members: Object.fromEntries((t.scope === 'members' ? t.members : []).map((m) => [P.hex(users[m].wallet.address), { name: m, periods: [{ added_at_ms: addedAt, removed_at_ms: null }], added_by: P.hex(users.alice.wallet.address) }])),
      member_count: t.scope === 'members' ? t.members.length : 0,
      ...(t.scope === 'ou' ? { ou_governance_members: t.members.map((m) => `${m} ${P.hex(users[m].wallet.address)}`) } : {}),
      keys: { 0: { encrypted_key: '<Seal ciphertext of the DEK, identity = thread_id ‖ u32_le(0)>', created_by: P.hex(users.alice.wallet.address), ou_epoch: t.scope === 'ou' ? '3' : null } },
      key_count: 1,
      rotation_due: false,
      gateways: threadGateways(n as ThreadName),
      current_term: termOf(n as ThreadName),
      directory_bucket: P.bucketOf(t.id, DIR_BUCKETS),
    }])),
    events: {
      QuiltSealed: show({
        gateway: gateway.id, package_version: 1n, blob_id: thisQuiltBlob, blob_object_id: seed('object/blob/42'), end_epoch: 72, announced_at_ms: BigInt(ANNOUNCED_AT), quilt_seq: QUILT_SEQ,
        prev_blob_id: prevQuiltBlob, dir_buckets: DIR_BUCKETS, meta_version: 1, first_received_ms: meta.first_received_ms, last_received_ms: meta.last_received_ms,
        message_count: built.length, filter_type: 'bloom', filter: filter.data, ext: new Uint8Array([0]),
      }),
    },
  },
  // What the gateway published on its feed once this quilt was announced (spec 7.2).
  // Each message's .msg item went out earlier, when it was accepted, with its position provisional.
  feed: Object.fromEntries((Object.keys(threads) as ThreadName[]).map((n) => [P.feedSubject(gateway.id, threads[n].id, 'sealed'), {
    blob_id: P.hex(thisQuiltBlob),
    tx_digest: '<certify and announce transaction>',
    messages: built.filter((b) => b.thread === n).map((b) => ({ msg_id: P.b64url(b.msgId), position: `${b.term}.${b.seq}`, quilt_patch_id: `<QuiltPatchId of ${P.packName(slotOf(b).pack)} in ${P.hex(thisQuiltBlob).slice(0, 10)}…>`, slot: slotOf(b) })),
  }])),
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
    messages: Object.fromEntries(built.filter((b) => b.thread === n).map((b) => [`${b.term}.${b.seq}`, { msg_id: P.b64url(b.msgId), ...b.plain, from: `${b.plain.from} ${P.hex(users[b.plain.from].wallet.address)}` }])),
  }])),
};
writeFileSync(new URL('./quilt-example.json', import.meta.url), JSON.stringify(example, null, 2) + '\n');

console.log(`quilt 42: ${patches.size} patches, symbol size ${plan.symbolSize}, ${plan.columnsUsed}/${P.COLS} columns, ${plan.units} units`);
for (const p of plan.layout) console.log(`  ${p.identifier.padEnd(26)} cols ${String(p.startCol).padStart(3)}..${String(p.endCol).padEnd(3)} ${p.bytes} B`);
