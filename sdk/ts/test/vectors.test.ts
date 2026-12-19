// Reads the example quilt in examples/out/quilt-42, which examples/generate.ts
// built independently of this SDK, and checks the SDK decodes, verifies,
// decrypts and orders it exactly as quilt-example.json says (spec Draft v0.5).

import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as B from '../src/bcs.ts';
import { asBytes, fromHex, normalizeId } from '../src/bytes.ts';
import { decryptAttachment } from '../src/attachments.ts';
import { bloomMayContain, tag } from '../src/filter.ts';
import { comparePositions } from '../src/position.ts';
import { readMessageRecord, readThreadEntry, type QuiltMessage, type ReadContext } from '../src/read.ts';
import { chunkName, decodePack, decodeRecord, encodePack, encodeRecordData, messageAt, META_PATCH, packName } from '../src/record.ts';
import { NoAccessError, type ThreadInfo, type ThreadSource, type KeyProvider } from '../src/threads/types.ts';

const ex = new URL('../../../examples/', import.meta.url);
const dir = new URL('out/quilt-42/', ex);
const keys = JSON.parse(readFileSync(new URL('out/keys.json', ex), 'utf8'));
const expected = JSON.parse(readFileSync(new URL('quilt-example.json', ex), 'utf8')).decrypted_threads;
const patch = (name: string) => new Uint8Array(readFileSync(new URL(`${name}.bin`, dir)));
const patchNames = readdirSync(dir).map((f) => f.replace(/\.bin$/, ''));
const announcedAtMs = Number(keys.quilt_announced_at_ms); // QuiltSealed.announced_at_ms
const DAY = 86_400_000;

function threadInfo(name: string): ThreadInfo {
  const t = keys.threads[name];
  return {
    threadId: t.thread_id,
    scope: 'members',
    scopeData: new Uint8Array(),
    admins: [],
    keyCount: 1,
    gateways: t.gateways.map((g: any) => ({ gateway: normalizeId(g.gateway), startedAtMs: Number(g.started_at_ms) })),
  };
}

const source: ThreadSource = {
  getThread: async () => {
    throw new Error('unused');
  },
  membership: async (thread, address) => {
    const name = Object.keys(keys.threads).find((n) => keys.threads[n].thread_id === thread.threadId)!;
    const m = keys.threads[name].members.find((x: any) => x.address === normalizeId(address));
    const periods = (m?.periods ?? []).map((p: any) => ({ addedAtMs: Number(p.added_at_ms), removedAtMs: p.removed_at_ms === null ? undefined : Number(p.removed_at_ms) }));
    return { status: periods.some((p: any) => p.removedAtMs === undefined) ? 'member' : 'not-member', periods };
  },
};

const ctx = (thread: ThreadInfo, allowed = true, extra: Partial<ReadContext> = {}): ReadContext => ({ thread, keys: keysFor(allowed), source, packageId: keys.package_id, ...extra });
const msgIdOf = (b64: string) => new Uint8Array(Buffer.from(b64, 'base64url'));

const keysFor = (allowed: boolean): KeyProvider => ({
  getKey: async (thread) => {
    if (!allowed) throw new NoAccessError('not a member');
    const name = Object.keys(keys.threads).find((n) => keys.threads[n].thread_id === thread.threadId)!;
    return fromHex(keys.threads[name].dek_v0);
  },
});

function entryOf(name: string) {
  const meta = decodeRecord(patch(META_PATCH));
  if (meta.kind !== 'known') throw new Error('meta');
  return meta.value.threads.find((e: any) => normalizeId(asBytes(e.thread_id)) === keys.threads[name].thread_id);
}

const fetchPack = async (pack: number) => patch(packName(pack));

// Messages live in packs: fetch each pack the thread entry names, take each message from its slot (5.6).
async function readThread(name: string, allowed = true, extra: Partial<ReadContext> = {}, entry = entryOf(name), packs = fetchPack): Promise<QuiltMessage[]> {
  const out = await readThreadEntry(entry, packs, { status: 'sealed', announcedAtMs }, ctx(threadInfo(name), allowed, extra));
  return out.sort(comparePositions);
}

/** The encoded message record for a msg_id, from its slot in its pack. */
function recordOf(msgIdB64: string) {
  for (const name of Object.keys(keys.threads)) {
    const e = entryOf(name);
    const i = e.msg_ids.findIndex((id: number[]) => Buffer.from(id).toString('base64url') === msgIdB64);
    if (i >= 0) return messageAt(patch(packName(e.slots[i].pack)), e.slots[i].index);
  }
  throw new Error(`no ${msgIdB64} in the quilt`);
}

describe('example quilt 42', () => {
  it('decodes every patch, with quilt.meta and quilt.dir.0 as known records', () => {
    expect(patchNames).toContain('quilt.meta');
    expect(patchNames).toContain('quilt.dir.0');
    for (const n of patchNames) {
      expect(n, 'patch names start with a letter or digit').toMatch(/^[A-Za-z0-9]/);
      const r = decodeRecord(patch(n));
      expect(r.kind, n).toBe('known');
    }
    const meta = decodeRecord(patch(META_PATCH));
    expect(meta.kind === 'known' && meta.value.quilt_seq).toBe('42');
  });

  it('packs all six messages into p0, with slots that match the feed', () => {
    expect(patchNames.filter((n) => /^p\d+$/.test(n))).toEqual(['p0']);
    expect(patchNames.some((n) => /^m[A-Za-z0-9_-]{22}$/.test(n)), 'no message has a patch of its own').toBe(false);
    expect(decodePack(patch('p0'))!.length).toBe(6);
    const feed = JSON.parse(readFileSync(new URL('quilt-example.json', ex), 'utf8')).feed;
    for (const name of ['ops', 'dm']) {
      const e = entryOf(name);
      expect(e.slots.length).toBe(e.msg_ids.length);
      const items = Object.entries<any>(feed).find(([k]) => k.endsWith(`.thread.${keys.threads[name].thread_id}.sealed`))![1].messages;
      expect(e.slots).toEqual(items.map((m: any) => m.slot));
      expect(e.msg_ids.map((id: number[]) => Buffer.from(id).toString('base64url'))).toEqual(items.map((m: any) => m.msg_id));
    }
  });

  it('has every member address and both threads in the bloom filter', () => {
    const meta = decodeRecord(patch(META_PATCH));
    if (meta.kind !== 'known') throw new Error('meta');
    const f = B.BloomFilter.parse(asBytes(meta.value.filter.data));
    const bloom = { k: f.k, salt: asBytes(f.salt), bits: asBytes(f.bits) };
    for (const u of Object.values<string>(keys.users)) expect(bloomMayContain(bloom, tag('address', u))).toBe(true);
    for (const t of Object.values<any>(keys.threads)) expect(bloomMayContain(bloom, tag('thread', t.thread_id))).toBe(true);
    expect(bloomMayContain(bloom, tag('address', '0x' + '42'.repeat(32)))).toBe(false);
  });

  for (const name of ['ops', 'dm']) {
    it(`reads thread ${name} as quilt-example.json does`, async () => {
      const want = expected[keys.threads[name].thread_id].messages;
      const got = await readThread(name);
      expect(got.map((m) => m.position)).toEqual(Object.keys(want));
      for (const m of got) {
        const w = want[m.position];
        expect(m.msgId).toBe(w.msg_id);
        expect(m.sender).toBe(w.from.split(' ')[1]);
        expect(m.createdAtMs).toBe(Date.parse(w.created_at));
        expect(m.replyTo).toBe(w.reply_to);
        expect(m.checks).toEqual({ signature: 'valid', membership: 'member', position: 'sealed' });
        expect(m.slot).toEqual(entryOf(name).slots[Number(m.seq - BigInt(entryOf(name).first_seq))]);
        if (w.kind === 'text') {
          expect(m.body.type).toBe('text');
          expect(m.body.type === 'text' && m.body.text).toBe(w.text);
        } else {
          // App-specific kind: shown in place as unsupported (spec 5.9).
          expect(m.body.type).toBe('unsupported');
        }
      }
    });
  }

  it('shows messages as locked, in place, to a reader without the key', async () => {
    const got = await readThread('ops', false);
    expect(got.map((m) => m.body.type)).toEqual(['locked', 'locked', 'locked', 'locked']);
    expect(got.every((m) => m.checks.signature === 'valid')).toBe(true);
  });

  it('downloads and verifies the route.png attachment', async () => {
    const msg = (await readThread('ops')).find((m) => m.position === '0.19')!;
    expect(msg.body.type === 'text' && msg.body.attachments).toEqual([{ index: 0, name: 'route.png', mime: 'image/png', size: 6000 }]);
    const ref = msg.internal!.attachmentRefs[0];
    const bytes = await decryptAttachment(msg.internal!.msgIdBytes, msg.internal!.envelopeChunks, ref, async (i) => patch(chunkName(msgIdOf(msg.msgId), i)));
    expect(bytes).toEqual(new Uint8Array(6000).map((_, i) => (i * 31 + 7) & 0xff));
  });

  it('rejects a swapped attachment chunk', async () => {
    const msg = (await readThread('ops')).find((m) => m.position === '0.19')!;
    const ref = msg.internal!.attachmentRefs[0];
    await expect(decryptAttachment(msg.internal!.msgIdBytes, msg.internal!.envelopeChunks, ref, async (i) => patch(chunkName(msgIdOf(msg.msgId), 1 - i)))).rejects.toThrow(/digest/);
  });

  it('marks a message whose stored gateway is not the thread\'s for that term', async () => {
    const thread = { ...threadInfo('dm'), gateways: [threadInfo('dm').gateways[0], { gateway: normalizeId('0x' + '11'.repeat(32)), startedAtMs: 0 }] };
    const m = await readMessageRecord(recordOf('W8qwg4q-t-WYrHqtVni2Vg'), { status: 'sealed', announcedAtMs }, ctx(thread));
    expect(m!.checks.position).toBe('mismatch');
  });

  it('shows an unknown message record inside a known pack as unsupported, in its place', async () => {
    const e = entryOf('ops');
    const pack = decodePack(patch('p0'))!;
    const target = e.slots[1].index; // ops 0.18
    const swapped = pack.map((r, i) => (i === target ? encodeRecordData('message', 2, new Uint8Array([1, 2, 3])) : r));
    const got = await readThread('ops', true, {}, e, async () => encodePack(swapped));
    expect(got.map((m) => m.position)).toEqual(['0.17', '0.18', '0.19', '0.20']);
    const odd = got[1];
    expect(odd.body).toEqual({ type: 'unsupported', reason: 'record message v2. Update the app.' });
    expect(odd.msgId).toBe('HZ49Ex5AhS4SCSI1_--nOg');
    expect(got.filter((m) => m !== odd).every((m) => m.body.type === 'text' || m.body.type === 'unsupported')).toBe(true);
    expect(got[0].body.type).toBe('text');
  });

  it('marks a message whose slot holds a different message than the entry lists', async () => {
    const e = entryOf('ops');
    const wrong = { ...e, slots: [e.slots[1], e.slots[0], ...e.slots.slice(2)] };
    const got = await readThread('ops', true, {}, wrong);
    expect(got.slice(0, 2).map((m) => m.checks.position)).toEqual(['mismatch', 'mismatch']);
    expect(got.slice(2).map((m) => m.checks.position)).toEqual(['sealed', 'sealed']);
  });

  it('shows a slot past the end of its pack as invalid, in its place', async () => {
    const e = entryOf('dm');
    const got = await readThread('dm', true, {}, { ...e, slots: [e.slots[0], { pack: 0, index: 99 }] });
    expect(got[1]).toMatchObject({ position: '1.2', msgId: 'suF5h_-BXd_lRB_B-P5m3w', body: { type: 'invalid' }, checks: { position: 'mismatch' } });
    expect(got[0].body.type).toBe('text');
  });

  it('refuses a session delegation made for another package', async () => {
    const got = await readThread('ops', true, { packageId: '0x' + '22'.repeat(32) });
    expect(got.every((m) => m.body.type === 'invalid' && /package/.test(m.body.reason))).toBe(true);
  });

  it('ignores a message accepted after its term closed', async () => {
    // dm's messages are in term 1. A term 2 that started long before they arrived closed term 1.
    const t = threadInfo('dm');
    const thread = { ...t, gateways: [...t.gateways, { gateway: normalizeId('0x' + '33'.repeat(32)), startedAtMs: Number(t.gateways[1].startedAtMs) + 1000 }] };
    const m = await readMessageRecord(recordOf('W8qwg4q-t-WYrHqtVni2Vg'), { status: 'sealed', announcedAtMs }, ctx(thread));
    expect(m!.checks.position).toBe('mismatch');
    expect(m!.body.type === 'invalid' && m!.body.reason).toMatch(/term 1 closed/);
  });

  it('checks the sender at the effective time when the quilt was announced late', async () => {
    // Announced 30 days after these messages arrived: the effective time is 29 days
    // later, by when the senders' delegations had expired.
    const late = (await readThread('ops')).at(-1)!.receivedAtMs + 30 * DAY;
    const got = await readThread('ops', true, {});
    const m = await readMessageRecord(recordOf(got[0].msgId), { status: 'sealed', announcedAtMs: late }, ctx(threadInfo('ops')));
    expect(m!.effectiveAtMs).toBe(late - DAY);
    expect(m!.checks.signature).toBe('unverified');
    // On time, the effective time is received_at_ms.
    expect(got[0].effectiveAtMs).toBe(got[0].receivedAtMs);
  });

  it('shows a sender as a non-member when their period had closed by the effective time', async () => {
    const got = await readThread('ops');
    const first = got[0];
    const closed: ThreadSource = {
      ...source,
      membership: async () => ({ status: 'member', periods: [{ addedAtMs: 0, removedAtMs: first.effectiveAtMs - 1 }, { addedAtMs: first.effectiveAtMs + 1 }] }),
    };
    const m = await readMessageRecord(recordOf(first.msgId), { status: 'sealed', announcedAtMs }, ctx(threadInfo('ops'), true, { source: closed }));
    expect(m!.checks.membership).toBe('non-member');
  });
});
