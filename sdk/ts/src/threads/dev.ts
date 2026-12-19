// Dev-mode threads: for a gateway running unanchored (no Move package, no Seal).
//
// Thread IDs are random 32-byte values, and DEKs live in a key-value store the
// app provides (localStorage in the demo). This store is shared by every
// account in the same browser, so access control here is SIMULATED: getKey
// refuses non-members, but anyone with the store can read every key. It exists
// so the whole send, receive and attachment flow runs before Move and Seal are
// on chain. Use the Sui backend for anything real.

import { type Bytes, fromHex, normalizeId, randomBytes, toHex } from '../bytes.ts';
import { newKey } from '../cipher.ts';
import { ThreadScope } from '../names.ts';
import { type CreateThreadInput, type KeyProvider, type MemberPeriod, type Membership, NoAccessError, type ThreadAdmin, type ThreadBackend, type ThreadInfo, type ThreadSource } from './types.ts';

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function memoryStore(): KeyValueStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

type DevThreadRecord = {
  threadId: string;
  label?: string;
  creator: string;
  admins: string[];
  /** address -> every period, oldest first. Entries are never deleted (6.1). */
  members: Record<string, MemberPeriod[]>;
  keys: string[]; // hex DEKs, by key version
  rotationDue?: boolean;
  gateways: { gateway: string; startedAtMs: number }[];
  createdAtMs: number;
};

const PREFIX = 'voidwire-msg/dev/';

const isCurrent = (periods?: MemberPeriod[]) => !!periods?.length && periods[periods.length - 1].removedAtMs === undefined;
const closePeriod = (periods: MemberPeriod[] | undefined, now: number) => {
  const last = periods?.at(-1);
  if (last && last.removedAtMs === undefined) last.removedAtMs = now;
};

/** The shared registry. Bind it to a user with `forUser`. */
export class DevThreadRegistry {
  constructor(readonly store: KeyValueStore = memoryStore()) {}

  #index(): string[] {
    return JSON.parse(this.store.getItem(PREFIX + 'threads') ?? '[]');
  }
  #read(threadId: string): DevThreadRecord | undefined {
    const raw = this.store.getItem(PREFIX + 'thread/' + normalizeId(threadId));
    if (!raw) return undefined;
    const r = JSON.parse(raw) as DevThreadRecord;
    // Records from before v0.5 kept one added_at_ms per member.
    for (const [a, v] of Object.entries(r.members)) if (typeof v === 'number') r.members[a] = [{ addedAtMs: v }];
    return r;
  }
  #write(r: DevThreadRecord) {
    this.store.setItem(PREFIX + 'thread/' + r.threadId, JSON.stringify(r));
    const idx = this.#index();
    if (!idx.includes(r.threadId)) this.store.setItem(PREFIX + 'threads', JSON.stringify([...idx, r.threadId]));
  }

  #info(r: DevThreadRecord): ThreadInfo {
    return {
      threadId: r.threadId,
      scope: ThreadScope.Members,
      scopeData: new Uint8Array(),
      creator: r.creator,
      admins: r.admins,
      memberCount: Object.values(r.members).filter(isCurrent).length,
      keyCount: r.keys.length,
      rotationDue: !!r.rotationDue,
      gateways: r.gateways,
      createdAtMs: r.createdAtMs,
      label: r.label,
    };
  }

  forUser(address: string): ThreadBackend {
    const me = normalizeId(address);
    const source: ThreadSource = {
      getThread: async (threadId) => {
        const r = this.#read(threadId);
        if (!r) throw new Error(`unknown dev thread ${threadId}`);
        return this.#info(r);
      },
      membership: async (thread, addr): Promise<Membership> => {
        const periods = this.#read(thread.threadId)?.members[normalizeId(addr)] ?? [];
        return { status: isCurrent(periods) ? 'member' : 'not-member', periods };
      },
      listMembers: async (thread) =>
        Object.entries(this.#read(thread.threadId)?.members ?? {})
          .filter(([, p]) => isCurrent(p))
          .map(([address, periods]) => ({ address, periods })),
    };
    const keys: KeyProvider = {
      getKey: async (thread, v): Promise<Bytes> => {
        const r = this.#read(thread.threadId);
        if (!r || !isCurrent(r.members[me])) throw new NoAccessError('not a member of this thread (dev mode, simulated Seal check)');
        const k = r.keys[v];
        if (!k) throw new NoAccessError(`no key version ${v}`);
        return fromHex(k);
      },
    };
    const admin: ThreadAdmin = {
      create: async (input: CreateThreadInput) => {
        // OU boards are checked on chain, which dev mode doesn't have (6.1).
        if (input.ous?.length) throw new Error('OU members need a members-ou thread on Sui: use the Sui backend (testnet mode)');
        const now = Date.now();
        // Admins are always members (6.1). The dev registry makes the creator an admin.
        const admins = [...new Set([me, ...(input.admins ?? []).map((a) => normalizeId(a))])];
        const members = Object.fromEntries([...new Set([...input.members.map((m) => normalizeId(m)), ...admins])].map((m): [string, MemberPeriod[]] => [m, [{ addedAtMs: now }]]));
        const r: DevThreadRecord = {
          threadId: '0x' + toHex(randomBytes(32)),
          label: input.label,
          creator: me,
          admins,
          members,
          keys: ['0x' + toHex(newKey())],
          gateways: [{ gateway: normalizeId(input.gateway), startedAtMs: now }],
          createdAtMs: now,
        };
        this.#write(r);
        return this.#info(r);
      },
      addMembers: async (threadId, addresses) => {
        const r = this.#mustAdmin(threadId, me);
        for (const a of addresses.map(normalizeId)) {
          // Someone who was a member before gets a new period.
          if (!isCurrent(r.members[a])) (r.members[a] ??= []).push({ addedAtMs: Date.now() });
        }
        this.#write(r);
      },
      removeMembers: async (threadId, addresses) => {
        const r = this.#mustAdmin(threadId, me);
        const gone = addresses.map(normalizeId);
        if (gone.includes(me)) throw new Error("you can't remove yourself, since you'd know the new key. Use leave.");
        const now = Date.now();
        for (const a of gone) closePeriod(r.members[a], now);
        r.admins = r.admins.filter((a) => !gone.includes(a));
        r.keys.push('0x' + toHex(newKey())); // removal always rotates (5.4)
        r.rotationDue = false;
        this.#write(r);
      },
      leave: async (threadId) => {
        const r = this.#read(threadId);
        if (!r || !isCurrent(r.members[me])) throw new Error('not a member of this thread');
        const others = Object.entries(r.members).filter(([a, p]) => a !== me && isCurrent(p));
        if (r.admins.length === 1 && r.admins[0] === me && others.length) throw new Error('the last admin must make someone else admin before leaving');
        closePeriod(r.members[me], Date.now());
        r.admins = r.admins.filter((a) => a !== me);
        r.rotationDue = true; // the next sender rotates first (5.4)
        this.#write(r);
      },
    };
    const prepareToSend = async (thread: ThreadInfo): Promise<ThreadInfo> => {
      const r = this.#read(thread.threadId);
      if (!r?.rotationDue) return thread;
      if (!isCurrent(r.members[me])) throw new NoAccessError('not a member of this thread');
      r.keys.push('0x' + toHex(newKey()));
      r.rotationDue = false;
      this.#write(r);
      return this.#info(r);
    };
    return {
      kind: 'dev',
      source,
      keys,
      admin,
      prepareToSend,
      listThreads: async () => this.#index().map((id) => this.#read(id)).filter((r): r is DevThreadRecord => !!r).map((r) => this.#info(r)),
    };
  }

  #mustAdmin(threadId: string, me: string) {
    const r = this.#read(threadId);
    if (!r) throw new Error(`unknown dev thread ${threadId}`);
    if (!r.admins.includes(me)) throw new Error('only an admin can change members');
    return r;
  }
}
