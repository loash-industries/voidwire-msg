// Threads on Sui with keys through Seal (spec 5.4, 6.1), against the shared
// Move package in move/ (module `thread`).
//
// Creation is one transaction. A thread's ID is a `sui::derived_object` ID under
// the package's shared ThreadRegistry, keyed by ThreadKey { creator, nonce }, so
// the client computes it first, Seal-encrypts key version 0 to
// thread_id ‖ u32_le(0), and passes that ciphertext to `create`.
//
// Keys live in Thread.keys: Table<u32, KeyVersion>. Every call that adds one
// names the version it adds (key_count), so of two racing rotations the second
// aborts with EWrongKeyVersion and that sender uses the first one's key.
//
// Members live in Thread.members: Table<address, MemberInfo>. Entries are never
// deleted and keep every membership period, so a reader checks a sender at a
// past time with one dynamic field read (8.2).
//
// A `members-ou` thread (package upgrade) also admits the boards of up to 8
// Armature OUs. They're in the dynamic field `thread.ous`, and each key
// version's OU epochs in `thread.key-ou-epochs`. Board membership and epochs
// come from one simulated call to armature::ou, so the SDK doesn't depend on
// Armature's internal layout. Calls that record epochs take an OuEpochs built in
// the same transaction: ou_epochs_new, then ou_epochs_add per attached OU (6.1).
//
// An `ou` thread belongs to one OU: its board are the members, and nobody else.
// Only a board member can create one, and it has no admins or listed members.
// The OU is the thread's `scope_data`, and each key version records the OU's
// `encrypt_epoch`, so a board removal makes the key stale. Calls pass the OU
// object: create_ou, rotate_key_ou and seal_approve_ou (6.1).

import { bcs } from '@mysten/sui/bcs';
import { Transaction } from '@mysten/sui/transactions';
import { deriveObjectID, normalizeStructTag } from '@mysten/sui/utils';
import type { SessionAuthority, WalletSigner } from '../auth.ts';
import { createSealSessionDelegation } from '../auth.ts';
import { asBytes, type Bytes, concat, idBytes, normalizeId, randomBytes, toHex, u32le, utf8 } from '../bytes.ts';
import { blake2b256, domain } from '../hash.ts';
import { newKey } from '../cipher.ts';
import { ThreadField, ThreadScope } from '../names.ts';
import {
  attachedOus,
  type CreateThreadInput,
  type KeyProvider,
  type MemberPeriod,
  type Membership,
  NoAccessError,
  type OuAttachment,
  type OuCheck,
  type ListedMember,
  type ThreadAdmin,
  type ThreadBackend,
  type ThreadInfo,
  type ThreadSource,
} from './types.ts';

/** Function and type names in the `thread` module. */
export const MOVE = {
  create: 'thread::create',
  addMembers: 'thread::add_members',
  removeMembers: 'thread::remove_members',
  leave: 'thread::leave',
  addAdmins: 'thread::add_admins',
  removeAdmins: 'thread::remove_admins',
  rotateKey: 'thread::rotate_key',
  setGateway: 'thread::set_gateway',
  sealApprove: 'thread::seal_approve',
  // `ou` threads (6.1).
  createOu: 'thread::create_ou',
  rotateKeyOu: 'thread::rotate_key_ou',
  sealApproveOu: 'thread::seal_approve_ou',
  // `members-ou` threads, added by a package upgrade (6.1).
  ouEpochsNew: 'thread::ou_epochs_new',
  ouEpochsAdd: 'thread::ou_epochs_add',
  createMembersOu: 'thread::create_members_ou',
  addOus: 'thread::add_ous',
  removeOus: 'thread::remove_ous',
  rotateKeyMembersOu: 'thread::rotate_key_members_ou',
  removeMembersMembersOu: 'thread::remove_members_members_ou',
  sealApproveMembersOu: 'thread::seal_approve_members_ou',
  threadType: 'thread::Thread',
  threadKeyType: 'thread::ThreadKey',
} as const;

/** The armature::ou functions this SDK calls, in simulation only. */
export const ARMATURE = { isGovernanceMember: 'ou::is_governance_member', encryptEpoch: 'ou::encrypt_epoch' } as const;

/** At most this many OUs are attached to a `members-ou` thread at once (6.1). */
export const MAX_THREAD_OUS = 8;

/** Abort codes of the `thread` module (move/README.md, "Interface"). 0, 1 and 14 are retired. */
export const ThreadAbort = {
  EWrongScope: 2,
  ENotAdmin: 3,
  ENotMember: 4,
  ENotGovernanceMember: 5,
  EWrongOU: 6,
  EWrongKeyVersion: 7,
  EBadKeyCiphertext: 8,
  ENoAdmin: 9,
  ESameGateway: 10,
  ENotAnAdmin: 11,
  ENoAccess: 12,
  EAdminNotMember: 13,
  ERemovesSelf: 15,
  ELastAdmin: 16,
  // `members-ou` threads (6.1).
  ENoOu: 17,
  ETooManyOus: 18,
  EDuplicateOu: 19,
  EWrongSender: 20,
  EOusMismatch: 21,
  EOuNotAttached: 22,
} as const;

const Address = bcs.Address;
const TableRef = (name: string) => bcs.struct(name, { id: Address, size: bcs.u64() });

/**
 * The Thread object's fields in Move declaration order (spec 6.1), for packages
 * whose `Thread` holds its fields (v0.5). From the versioned-body publish
 * (ADR 0003) the object is a `ThreadShellLayout` and the fields are in its
 * body, `ThreadV1Layout`.
 */
export const ThreadLayout = bcs.struct('Thread', {
  id: Address,
  version: bcs.u64(),
  creator: Address,
  scope: bcs.string(),
  scope_data: bcs.byteVector(),
  admins: bcs.struct('VecSet', { contents: bcs.vector(Address) }),
  members: TableRef('MembersTable'),
  member_count: bcs.u64(),
  keys: TableRef('KeysTable'),
  key_count: bcs.u32(),
  rotation_due: bcs.bool(),
  gateways: bcs.vector(bcs.struct('GatewayTerm', { gateway: Address, started_at_ms: bcs.u64() })),
  created_at_ms: bcs.u64(),
});
/** A versioned-body Thread (ADR 0003): its ID and a `sui::versioned::Versioned`. Always 72 bytes. */
export const ThreadShellLayout = bcs.struct('ThreadShell', {
  id: Address,
  inner: bcs.struct('Versioned', { id: Address, version: bcs.u64() }),
});
/** `ThreadV1`, a versioned-body Thread's body at body version 1: Thread's fields without `id`. */
export const ThreadV1Layout = bcs.struct('ThreadV1', {
  version: bcs.u64(),
  creator: Address,
  scope: bcs.string(),
  scope_data: bcs.byteVector(),
  admins: bcs.struct('VecSet', { contents: bcs.vector(Address) }),
  members: TableRef('MembersTable'),
  member_count: bcs.u64(),
  keys: TableRef('KeysTable'),
  key_count: bcs.u32(),
  rotation_due: bcs.bool(),
  gateways: bcs.vector(bcs.struct('GatewayTerm', { gateway: Address, started_at_ms: bcs.u64() })),
  created_at_ms: bcs.u64(),
});
const THREAD_SHELL_BYTES = 72;
export const MemberPeriodLayout = bcs.struct('MemberPeriod', { added_at_ms: bcs.u64(), removed_at_ms: bcs.option(bcs.u64()) });
export const MemberInfoLayout = bcs.struct('MemberInfo', { periods: bcs.vector(MemberPeriodLayout), added_by: Address });
/** A key version, from the "ou-stake" publish on (ADR 0001). */
export const KeyVersionLayout = bcs.struct('KeyVersion', {
  encrypted_key: bcs.byteVector(),
  created_at_ms: bcs.u64(),
  created_by: Address,
  ou_epoch: bcs.option(bcs.u64()),
  /** The Sui epoch it was created in. */
  sui_epoch: bcs.u64(),
  /** The thread's threshold when created. "ou-stake" scope only. */
  min_power: bcs.option(bcs.u64()),
});
/** A key version from a package before the "ou-stake" publish. Testnet runs one until then. */
export const KeyVersionLayoutV5 = bcs.struct('KeyVersionV5', {
  encrypted_key: bcs.byteVector(),
  created_at_ms: bcs.u64(),
  created_by: Address,
  ou_epoch: bcs.option(bcs.u64()),
});

/**
 * A key version in either layout. The thread object is the same in both, so
 * the key's bytes decide: the newer layout only appends fields, so reading
 * older bytes with it runs past the end and throws.
 */
export function parseKeyVersion(bytes: Uint8Array) {
  let k: { encrypted_key: number[] | Uint8Array; created_at_ms: string | number | bigint; created_by: string; ou_epoch: string | number | bigint | null; sui_epoch?: string | number | bigint; min_power?: string | number | bigint | null };
  try {
    k = KeyVersionLayout.parse(bytes);
  } catch {
    k = KeyVersionLayoutV5.parse(bytes);
  }
  return {
    encryptedKey: asBytes(k.encrypted_key),
    createdAtMs: Number(k.created_at_ms),
    createdBy: normalizeId(k.created_by),
    ouEpoch: k.ou_epoch == null ? undefined : BigInt(k.ou_epoch),
    /** Undefined from a package before the "ou-stake" publish. */
    suiEpoch: k.sui_epoch == null ? undefined : BigInt(k.sui_epoch),
    minPower: k.min_power == null ? undefined : BigInt(k.min_power),
  };
}
export const ThreadKeyLayout = bcs.struct('ThreadKey', { creator: Address, nonce: bcs.u64() });
const VecMap = <K, V>(name: string, key: K, value: V) => bcs.struct(name, { contents: bcs.vector(bcs.struct(`${name}Entry`, { key: key as any, value: value as any })) });
/** `thread.ous`: VecMap<ID, OuAttachment> (6.1). */
export const ThreadOusLayout = VecMap('ThreadOus', Address, bcs.struct('OuAttachment', { periods: bcs.vector(MemberPeriodLayout), added_by: Address }));
/** One version's entry in `thread.key-ou-epochs`: VecMap<ID, u64> (6.1). */
export const KeyOuEpochsLayout = VecMap('KeyOuEpochs', Address, bcs.u64());

/** Signs and executes a transaction, and reports the objects it created. */
export interface TxExecutor {
  readonly address: string;
  execute(tx: Transaction): Promise<{ digest: string; created: { objectId: string; type?: string }[] }>;
}

/** Thrown when a transaction fails. `code` is the Move abort code when it aborted. */
export class MoveAbortError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

function abortCode(err: any): number | undefined {
  const direct = err?.MoveAbort?.abortCode ?? err?.abortCode;
  if (direct !== undefined && /^\d+$/.test(String(direct))) return Number(direct);
  const s = JSON.stringify(err) + String(err?.message ?? '');
  const m = /abort[^0-9]{0,40}?code[^0-9]{0,8}(\d+)/i.exec(s) ?? /MoveAbort[^)]*?,\s*(\d+)\)/.exec(s);
  return m ? Number(m[1]) : undefined;
}

/** An executor for a local keypair (burner accounts, scripts). The account pays its own gas. */
export function keypairExecutor(keypair: { toSuiAddress(): string } & Record<string, any>, client: any): TxExecutor {
  return {
    address: keypair.toSuiAddress(),
    async execute(tx) {
      tx.setSenderIfNotSet(keypair.toSuiAddress());
      let res: any;
      try {
        res = await client.signAndExecuteTransaction({ transaction: tx, signer: keypair, include: { effects: true, objectTypes: true } });
      } catch (e: any) {
        // Building dry-runs the transaction to set its gas budget, so most aborts surface here, before execution.
        if (e?.executionError) throw new MoveAbortError(e.message, abortCode(e.executionError) ?? abortCode(e));
        throw e;
      }
      const t = res.Transaction ?? res.FailedTransaction;
      if (res.$kind !== 'Transaction' || t?.effects?.status?.success === false) {
        const error = t?.effects?.status?.error ?? t?.effects?.status;
        throw new MoveAbortError(`transaction failed: ${error?.message ?? JSON.stringify(error)}`, abortCode(error));
      }
      await client.waitForTransaction({ digest: t.digest });
      const created = (t.effects?.changedObjects ?? [])
        .filter((o: any) => o.idOperation === 'Created')
        .map((o: any) => ({ objectId: o.objectId, type: t.objectTypes?.[o.objectId] }));
      return { digest: t.digest, created };
    },
  };
}

export type SealServerConfig = { objectId: string; weight: number; apiKeyName?: string; apiKey?: string; aggregatorUrl?: string };

/** Mysten's open testnet key servers (spec/registry.md, "Seal key servers"). */
export const TESTNET_SEAL_SERVERS: SealServerConfig[] = [
  { objectId: '0x73d05d62c18d9374e3ea529e8e0ed6161da1a141a94d3f76ae3fe4e99356db75', weight: 1 },
  { objectId: '0xf5d14a81a982144ae441cd7d64b09027f116a468bd36e7eca494f750591623c8', weight: 1 },
];
/** Testnet threshold: 2 of 2 (registry). */
export const TESTNET_SEAL_THRESHOLD = 2;

/** The fields of deploy/<network>/deployment.json this SDK reads. */
export type Deployment = {
  network: string;
  package_id: string;
  original_package_id: string;
  /** The shared ThreadRegistry that thread IDs derive from. */
  thread_registry_id?: string | null;
  gateway_cap_id?: string | null;
  /** Armature's package, for `members-ou` threads. */
  armature_package_id?: string | null;
  seal?: { key_servers: (string | SealServerConfig)[]; threshold: number } | null;
};

export interface SuiThreadsOptions {
  /** A Sui client (SuiGrpcClient) on the network the package is on. */
  client: any;
  /** The package's current ID, for Move calls. */
  packageId: string;
  /** The package's original ID: Seal's namespace and the origin of its types. Defaults to packageId. */
  originalPackageId?: string;
  /** The shared ThreadRegistry that thread IDs derive from. Needed to create threads. */
  threadRegistryId?: string;
  /**
   * The Seal key servers new keys are encrypted to, and their threshold. Keys
   * encrypted to `pastServers` still open, since the registry keeps servers
   * taken off its list; a key naming any other server is refused (5.4).
   */
  seal: { servers: SealServerConfig[]; threshold: number; pastServers?: string[] };
  /** Signs thread transactions. Optional for read-only use. */
  executor?: TxExecutor;
  /** The signed-in session. A `seal-session` authority is reused for Seal; otherwise `wallet` signs a Seal session once. */
  session: () => SessionAuthority | undefined;
  wallet?: WalletSigner;
  /** Told when the latest key version won't decrypt, before the SDK rotates past it (5.4). Defaults to console.warn. */
  onBadKey?: (bad: BadKeyError) => void;
  /** Armature's package ID. Needed for `members-ou` threads, to check OU boards and epochs (6.1). */
  armaturePackageId?: string;
}

/** Options for suiThreads from a deployment.json. */
export function fromDeployment(d: Deployment): Pick<SuiThreadsOptions, 'packageId' | 'originalPackageId' | 'threadRegistryId' | 'seal' | 'armaturePackageId'> {
  const servers = (d.seal?.key_servers ?? TESTNET_SEAL_SERVERS).map((s) => (typeof s === 'string' ? { objectId: s, weight: 1 } : s));
  return {
    packageId: d.package_id,
    originalPackageId: d.original_package_id,
    threadRegistryId: d.thread_registry_id ?? undefined,
    armaturePackageId: d.armature_package_id ?? undefined,
    seal: { servers, threshold: d.seal?.threshold ?? TESTNET_SEAL_THRESHOLD },
  };
}

/** The Seal identity of one key version: thread_id ‖ u32_le(key_version), 36 bytes (5.4). */
export const sealIdentity = (threadId: string, keyVersion: number): Bytes => concat(idBytes(threadId), u32le(keyVersion));

/** The ID `create` gives a thread made by `creator` with `nonce`: thread::derive_thread_id (5.4). */
export function deriveThreadId(registryId: string, originalPackageId: string, creator: string, nonce: bigint): string {
  const key = ThreadKeyLayout.serialize({ creator: normalizeId(creator), nonce }).toBytes();
  return normalizeId(deriveObjectID(normalizeId(registryId), `${normalizeId(originalPackageId)}::${MOVE.threadKeyType}`, key));
}

/**
 * The nonce of an OU's `name` thread: blake2b("voidwire-msg/v1/ou-thread" ‖ ou ‖
 * name), its first 8 bytes as a little-endian u64. A board member who creates the
 * thread with it lets anyone find it with `findOuThreads(ou, board, nonce)`,
 * without an indexer. `name` tells apart threads of one OU, e.g. "social".
 */
export function ouThreadNonce(ou: string, name = 'default'): bigint {
  const h = blake2b256(domain('ou-thread'), idBytes(ou), utf8.encode(name));
  return new DataView(h.buffer, h.byteOffset, 8).getBigUint64(0, true);
}

/**
 * Aborts that mean another member's transaction landed first: a rotation took the
 * key version, or an admin changed the attached OUs. Re-read the thread and retry.
 */
const raced = (code?: number) => code === ThreadAbort.EWrongKeyVersion || code === ThreadAbort.EOusMismatch;

const randomNonce = () => new DataView(randomBytes(8).buffer).getBigUint64(0, true);

/**
 * A key version that won't open for a member: its Seal ciphertext doesn't
 * decrypt, or names key servers the registry never listed. The package checks
 * only the header, so a member can store such a key. The SDK rotates past it and
 * reports `createdBy` (5.4).
 */
export class BadKeyError extends Error {
  readonly code = 'bad_key';
  constructor(readonly threadId: string, readonly keyVersion: number, readonly createdBy: string, reason: string) {
    super(`key version ${keyVersion} of ${threadId}, made by ${createdBy}, won't open: ${reason}`);
  }
}

/** How long a refused key version stays refused without asking again (getKey). */
const DENIED_TTL_MS = 30_000;

export function suiThreads(opts: SuiThreadsOptions): ThreadBackend {
  const pkg = normalizeId(opts.packageId);
  const original = normalizeId(opts.originalPackageId ?? opts.packageId);
  const target = (fn: string) => `${pkg}::${fn}`;
  // Types keep the original package ID across upgrades. Anyone can publish a look-alike
  // `thread::Thread`, so the type must match exactly, never by suffix.
  const threadType = normalizeStructTag(`${original}::${MOVE.threadType}`);
  const isThreadType = (type?: string) => {
    try {
      return !!type && normalizeStructTag(type) === threadType;
    } catch {
      return false;
    }
  };
  const knownServers = new Set([...opts.seal.servers.map((s) => normalizeId(s.objectId)), ...(opts.seal.pastServers ?? []).map((s) => normalizeId(s))]);
  const cache = new Map<string, ThreadInfo>();
  const deks = new Map<string, Bytes>();
  /**
   * Key versions this reader was just refused, and lookups in flight. A reader
   * who isn't a member opens a page of history as one refusal per key
   * version, not one per message: each refusal costs Sui reads and a Seal
   * session. A refusal is kept for DENIED_TTL_MS, or until the thread is
   * read again with `refresh`.
   */
  const denied = new Map<string, { atMs: number; err: NoAccessError }>();
  const fetching = new Map<string, Promise<Bytes>>();
  const forgetDenied = (threadId: string) => {
    for (const k of denied.keys()) if (k.startsWith(`${threadId}:`)) denied.delete(k);
  };
  const sealClients = new Map<string, any>();
  let sealSession: { key: any; expiresAtMs: number } | undefined;

  /**
   * A Seal client for one set of key servers. New keys go to the registry's
   * current list; a key is opened with the servers its ciphertext names, since
   * Seal refuses a client whose servers don't match the ciphertext's.
   */
  async function seal(services?: string[]) {
    const configs = services
      ? [...new Set(services)].map((id) => ({ ...opts.seal.servers.find((c) => normalizeId(c.objectId) === id), objectId: id, weight: services.filter((x) => x === id).length }))
      : opts.seal.servers;
    const key = configs.map((c) => `${normalizeId(c.objectId)}*${c.weight}`).sort().join(',');
    let c = sealClients.get(key);
    if (!c) {
      const { SealClient } = await import('@mysten/seal');
      c = new SealClient({ suiClient: opts.client, serverConfigs: configs, verifyKeyServers: false });
      sealClients.set(key, c);
    }
    return c;
  }

  async function sealSessionKey() {
    const { SessionKey } = await import('@mysten/seal');
    const s = opts.session();
    if (s?.sealExport && s.expiresAtMs > Date.now() + 10_000) return SessionKey.import(s.sealExport as any, opts.client);
    if (sealSession && sealSession.expiresAtMs > Date.now() + 10_000) return sealSession.key;
    if (!opts.wallet) throw new NoAccessError('Seal needs a seal-session login, or a wallet to sign a Seal session');
    const a = await createSealSessionDelegation(opts.wallet, { packageId: original, suiClient: opts.client });
    const key = SessionKey.import(a.sealExport as any, opts.client);
    sealSession = { key, expiresAtMs: a.expiresAtMs };
    return key;
  }

  async function encryptKey(threadId: string, keyVersion: number, dek: Uint8Array): Promise<Bytes> {
    const { encryptedObject } = await (await seal()).encrypt({
      threshold: opts.seal.threshold,
      packageId: original,
      id: toHex(sealIdentity(threadId, keyVersion)),
      data: dek,
    });
    return asBytes(encryptedObject);
  }

  /** One key version from the keys table. */
  async function readKeyVersion(thread: ThreadInfo, v: number) {
    if (!thread.keysTableId) throw new Error('thread has no keys table');
    const r = await opts.client.getDynamicField({ parentId: thread.keysTableId, name: { type: 'u32', bcs: bcs.u32().serialize(v).toBytes() } });
    return parseKeyVersion(r.dynamicField.value.bcs);
  }

  const isNotFound = (e: unknown) => /not.?found|does not exist|NotFound/i.test(String((e as Error)?.message ?? e));
  const isMembersOu = (t: ThreadInfo) => t.scope === ThreadScope.MembersOu;
  const isOu = (t: ThreadInfo) => t.scope === ThreadScope.Ou;
  /** The OU of an `ou` thread. */
  const ouOf = (t: ThreadInfo): string => {
    if (!t.ou) throw new Error(`thread ${t.threadId} is not an ou thread`);
    return t.ou;
  };
  const fieldName = (name: string) => ({ type: '0x1::string::String', bcs: bcs.string().serialize(name).toBytes() });
  const periodsOf = (ps: any[]): MemberPeriod[] =>
    ps.map((p) => ({ addedAtMs: Number(p.added_at_ms), ...(p.removed_at_ms == null ? {} : { removedAtMs: Number(p.removed_at_ms) }) }));

  /** `thread.ous` and the `thread.key-ou-epochs` table of a `members-ou` thread (6.1). */
  async function readThreadOus(threadId: string): Promise<{ ous: OuAttachment[]; keyOuEpochsTableId: string }> {
    const [o, k] = await Promise.all([
      opts.client.getDynamicField({ parentId: threadId, name: fieldName(ThreadField.Ous) }),
      opts.client.getDynamicField({ parentId: threadId, name: fieldName(ThreadField.KeyOuEpochs) }),
    ]);
    const ous = ThreadOusLayout.parse(o.dynamicField.value.bcs).contents.map((e: any) => ({
      ou: normalizeId(e.key),
      periods: periodsOf(e.value.periods),
      addedBy: normalizeId(e.value.added_by),
    }));
    return { ous, keyOuEpochsTableId: normalizeId(TableRef('Table').parse(k.dynamicField.value.bcs).id) };
  }

  /** The OU epochs recorded for one key version. Empty if none were. */
  async function readKeyOuEpochs(t: ThreadInfo, v: number): Promise<Map<string, bigint>> {
    if (!t.keyOuEpochsTableId) return new Map();
    let r: any;
    try {
      r = await opts.client.getDynamicField({ parentId: t.keyOuEpochsTableId, name: { type: 'u32', bcs: bcs.u32().serialize(v).toBytes() } });
    } catch (e) {
      if (isNotFound(e)) return new Map();
      throw e;
    }
    return new Map(KeyOuEpochsLayout.parse(r.dynamicField.value.bcs).contents.map((e: any) => [normalizeId(e.key), BigInt(e.value)]));
  }

  // Board answers are cached briefly: gateways re-check on a similar timer (6.1).
  const OU_CACHE_MS = 10_000;
  const ouCache = new Map<string, { at: number; v: Promise<{ epoch: bigint; onBoard?: boolean }> }>();

  /**
   * Each OU's encrypt_epoch now and, given an address, whether it's on the OU's
   * board, from one simulated transaction. Nothing is executed.
   */
  async function ouStatus(ous: string[], address?: string): Promise<Map<string, { epoch: bigint; onBoard?: boolean }>> {
    const out = new Map<string, { epoch: bigint; onBoard?: boolean }>();
    const who = address ? normalizeId(address) : undefined;
    const key = (ou: string) => `${ou}|${who ?? ''}`;
    const missing = ous.map((o) => normalizeId(o)).filter((ou) => {
      const hit = ouCache.get(key(ou));
      return !hit || Date.now() - hit.at > OU_CACHE_MS;
    });
    if (missing.length) {
      if (!opts.armaturePackageId) throw new Error('members-ou threads need armaturePackageId (armature_package_id in deployment.json)');
      const arm = normalizeId(opts.armaturePackageId);
      const tx = new Transaction();
      tx.setSender(who ?? normalizeId('0x0'));
      for (const ou of missing) {
        tx.moveCall({ target: `${arm}::${ARMATURE.encryptEpoch}`, arguments: [tx.object(ou)] });
        if (who) tx.moveCall({ target: `${arm}::${ARMATURE.isGovernanceMember}`, arguments: [tx.object(ou), tx.pure.address(who)] });
      }
      const run = (async () => {
        const r = await opts.client.simulateTransaction({ transaction: tx, include: { commandResults: true } });
        if (r.$kind !== 'Transaction') throw new Error(`checking OUs failed: ${JSON.stringify(r.FailedTransaction?.effects?.status ?? r).slice(0, 300)}`);
        const res: any[] = r.commandResults ?? [];
        const step = who ? 2 : 1;
        return missing.map((_, i) => ({
          epoch: BigInt(bcs.u64().parse(res[i * step].returnValues[0].bcs)),
          ...(who ? { onBoard: bcs.bool().parse(res[i * step + 1].returnValues[0].bcs) } : {}),
        }));
      })();
      missing.forEach((ou, i) => {
        const v = run.then((all) => all[i]);
        v.catch(() => ouCache.delete(key(ou)));
        ouCache.set(key(ou), { at: Date.now(), v });
      });
    }
    for (const ou of ous.map((o) => normalizeId(o))) out.set(ou, await ouCache.get(key(ou))!.v);
    return out;
  }

  /**
   * Whether each ID is an OU of the pinned Armature package, by its exact type (6),
   * with its epoch and, given an address, whether that address is on its board.
   */
  async function describeOus(ous: string[], address?: string): Promise<OuCheck[]> {
    if (!opts.armaturePackageId) throw new Error('members-ou threads need armaturePackageId (armature_package_id in deployment.json)');
    const want = normalizeStructTag(`${normalizeId(opts.armaturePackageId)}::ou::OU`);
    const ids = ous.map((o) => normalizeId(o));
    const typed = await Promise.all(
      ids.map(async (ou): Promise<OuCheck | undefined> => {
        let type: string | undefined;
        try {
          type = (await opts.client.getObject({ objectId: ou })).object?.type;
        } catch (e) {
          return { ou, ok: false, reason: isNotFound(e) ? 'no such object on this network' : `couldn't read it: ${(e as Error).message}` };
        }
        let got: string | undefined;
        try {
          got = type && normalizeStructTag(type);
        } catch {}
        if (got === want) return undefined;
        if (type && /::ou::OU$/.test(type)) return { ou, ok: false, reason: `an OU of another Armature package (${type.split('::')[0].slice(0, 10)}…), not this deployment's` };
        return { ou, ok: false, reason: `not an Armature OU: it's a ${type ?? 'object of unknown type'}` };
      }),
    );
    const good = ids.filter((_, i) => !typed[i]);
    const status = good.length ? await ouStatus(good, address) : new Map();
    return ids.map((ou, i) => typed[i] ?? { ou, ok: true, epoch: status.get(ou)!.epoch, ...(address ? { onBoard: status.get(ou)!.onBoard } : {}) });
  }

  /** Refuses IDs that aren't the deployment's OUs, before any transaction is built. */
  async function assertOus(ous: string[]) {
    const bad = (await describeOus(ous)).filter((c): c is Extract<OuCheck, { ok: false }> => !c.ok);
    if (bad.length) throw new Error(bad.map((b) => `${b.ou}: ${b.reason}`).join('; '));
  }

  /** Builds an OuEpochs for these OUs in `tx`: ou_epochs_new, then one ou_epochs_add each (6.1). */
  function ouEpochs(tx: Transaction, ous: string[]) {
    const w = tx.moveCall({ target: target(MOVE.ouEpochsNew) });
    for (const ou of ous) tx.moveCall({ target: target(MOVE.ouEpochsAdd), arguments: [w, tx.object(normalizeId(ou))] });
    return w;
  }

  /** The address's own periods in Thread.members. */
  async function addressMembership(thread: ThreadInfo, address: string): Promise<Membership> {
    if (!thread.membersTableId) return { status: 'unknown', reason: 'no members table' };
    let r: any;
    try {
      r = await opts.client.getDynamicField({
        parentId: thread.membersTableId,
        name: { type: 'address', bcs: Address.serialize(normalizeId(address)).toBytes() },
      });
    } catch (e) {
      // Entries are never deleted (6.1), so no entry means they were never a member.
      if (isNotFound(e)) return { status: 'not-member', periods: [] };
      return { status: 'unknown', reason: String((e as Error).message ?? e) };
    }
    const periods = periodsOf(MemberInfoLayout.parse(r.dynamicField.value.bcs).periods);
    return { status: periods.some((p) => p.removedAtMs === undefined) ? 'member' : 'not-member', periods };
  }

  /**
   * A Thread object's fields. A versioned-body shell (ADR 0003) is exactly 72
   * bytes, shorter than any whole Thread, and its fields are read from its
   * body: a dynamic field of the shell's `Versioned`, named by the body version.
   */
  async function readThreadFields(id: string, content: Uint8Array) {
    if (content.length !== THREAD_SHELL_BYTES) return ThreadLayout.parse(content);
    const shell = ThreadShellLayout.parse(content);
    const bodyVersion = BigInt(shell.inner.version);
    if (bodyVersion !== 1n) throw new Error(`thread ${id} has body version ${bodyVersion}, which this SDK can't read`);
    const r = await opts.client.getDynamicField({ parentId: normalizeId(shell.inner.id), name: { type: 'u64', bcs: bcs.u64().serialize(bodyVersion).toBytes() } });
    return ThreadV1Layout.parse(r.dynamicField.value.bcs);
  }

  const source: ThreadSource = {
    async getThread(threadId, o = {}) {
      const id = normalizeId(threadId);
      if (!o.refresh && cache.has(id)) return cache.get(id)!;
      if (o.refresh) forgetDenied(id);
      const res = await opts.client.getObject({ objectId: id, include: { content: true } });
      if (!res.object?.content) throw new Error(`thread ${id} not found`);
      if (!isThreadType(res.object.type)) throw new Error(`${id} is a ${res.object.type ?? 'object of unknown type'}, not this package's ${threadType}`);
      const t = await readThreadFields(id, res.object.content);
      const info: ThreadInfo = {
        threadId: id,
        scope: t.scope,
        scopeData: asBytes(t.scope_data),
        creator: normalizeId(t.creator),
        admins: t.admins.contents.map((a: string) => normalizeId(a)),
        memberCount: Number(t.member_count),
        keyCount: t.key_count,
        rotationDue: t.rotation_due,
        keysTableId: normalizeId(t.keys.id),
        gateways: t.gateways.map((g: any) => ({ gateway: normalizeId(g.gateway), startedAtMs: Number(g.started_at_ms) })),
        createdAtMs: Number(t.created_at_ms),
        membersTableId: normalizeId(t.members.id),
        label: cache.get(id)?.label,
      };
      if (t.scope === ThreadScope.Ou) {
        // scope_data is the OU's ID, as object::id(ou).to_bytes() (6.1).
        if (info.scopeData.length !== 32) throw new Error(`ou thread ${id} has ${info.scopeData.length} bytes of scope_data, not an ID`);
        info.ou = normalizeId(info.scopeData);
        if (o.refresh) for (const k of ouCache.keys()) if (k.startsWith(`${info.ou}|`)) ouCache.delete(k);
      }
      if (t.scope === ThreadScope.MembersOu) {
        Object.assign(info, await readThreadOus(id));
        // A refresh re-reads boards and epochs too, e.g. after a gateway's stale_key (7.2).
        if (o.refresh) for (const ou of info.ous ?? []) for (const k of ouCache.keys()) if (k.startsWith(`${ou.ou}|`)) ouCache.delete(k);
      }
      cache.set(id, info);
      return info;
    },
    async membership(thread, address): Promise<Membership> {
      if (thread.scope === ThreadScope.Members) return addressMembership(thread, address);
      if (isOu(thread)) {
        // The board now, for the thread's whole life: tenures count roster versions, not time,
        // so someone not on the board now may have been earlier, and is uncertain (6.1, 8.2).
        const ou = ouOf(thread);
        let onBoard: boolean | undefined;
        try {
          onBoard = (await ouStatus([ou], address)).get(ou)?.onBoard;
        } catch (e) {
          return { status: 'unknown', reason: `couldn't check the OU board: ${(e as Error).message}` };
        }
        const life: MemberPeriod[] = [{ addedAtMs: thread.createdAtMs ?? 0 }];
        return onBoard ? { status: 'member', periods: life, via: ou } : { status: 'not-member', periods: [], uncertain: life };
      }
      if (!isMembersOu(thread)) return { status: 'unknown', reason: `scope ${thread.scope} needs an OU check` };
      // Listed address, or the board of an OU attached at the time (6.1, 8.2). Boards are known
      // only now: an OU whose board they aren't on now leaves its periods uncertain, not excluded.
      const direct = await addressMembership(thread, address);
      const ous = thread.ous ?? [];
      if (!ous.length) return direct;
      let board: Map<string, { onBoard?: boolean }>;
      try {
        board = await ouStatus(ous.map((o) => o.ou), address);
      } catch (e) {
        if (direct.status === 'member') return direct;
        return { status: 'unknown', reason: `couldn't check OU boards: ${(e as Error).message}` };
      }
      if (direct.status === 'unknown') return direct;
      const periods = [...direct.periods];
      const uncertain: MemberPeriod[] = [];
      let via: string | undefined;
      for (const o of ous) {
        if (board.get(o.ou)?.onBoard) {
          periods.push(...o.periods);
          if (!via && o.periods.some((p) => p.removedAtMs === undefined)) via = o.ou;
        } else uncertain.push(...o.periods);
      }
      return { status: direct.status === 'member' || via ? 'member' : 'not-member', periods, uncertain, via };
    },
    async listMembers(thread): Promise<ListedMember[]> {
      if (!thread.membersTableId) return [];
      const out: ListedMember[] = [];
      let cursor: string | null = null;
      do {
        const page: any = await opts.client.listDynamicFields({ parentId: thread.membersTableId, cursor, limit: 50, include: { value: true } });
        for (const f of page.dynamicFields) {
          const info = MemberInfoLayout.parse(f.value.bcs);
          const periods = periodsOf(info.periods);
          if (periods.at(-1)?.removedAtMs === undefined) out.push({ address: normalizeId(Address.parse(f.name.bcs)), periods, addedBy: normalizeId(info.added_by) });
        }
        cursor = page.hasNextPage ? page.cursor : null;
      } while (cursor);
      return out;
    },
  };

  /** The OU to approve through, or undefined to use seal_approve as a listed address. */
  async function sealApprovalOu(thread: ThreadInfo, address: string): Promise<string | undefined> {
    if (isOu(thread)) {
      const m = await source.membership(thread, address);
      if (m.status === 'member') return ouOf(thread);
      throw new NoAccessError(m.status === 'unknown' ? m.reason : 'not on the board of the thread\'s OU');
    }
    const direct = await addressMembership(thread, address);
    if (direct.status === 'member') return undefined;
    const m = await source.membership(thread, address);
    if (m.status === 'member' && m.via) return m.via;
    throw new NoAccessError('not a listed member, and not on the board of an attached OU');
  }

  const keys: KeyProvider = {
    async getKey(thread, v) {
      const cacheKey = `${thread.threadId}:${v}`;
      const hit = deks.get(cacheKey);
      if (hit) return hit;
      const no = denied.get(cacheKey);
      if (no && Date.now() - no.atMs < DENIED_TTL_MS) throw no.err;
      let p = fetching.get(cacheKey);
      if (!p) {
        p = fetchKey(thread, v, cacheKey)
          .catch((e) => {
            if (e instanceof NoAccessError) denied.set(cacheKey, { atMs: Date.now(), err: e });
            throw e;
          })
          .finally(() => fetching.delete(cacheKey));
        fetching.set(cacheKey, p);
      }
      return p;
    },
  };

  async function fetchKey(thread: ThreadInfo, v: number, cacheKey: string): Promise<Bytes> {
    if (v < 0 || v >= thread.keyCount) throw new NoAccessError(`thread has no key version ${v}`);
    const { encryptedKey, createdBy } = await readKeyVersion(thread, v);
    const bad = (reason: string) => new BadKeyError(thread.threadId, v, createdBy, reason);

    // Ask only servers the registry has listed (5.4).
    const S = await import('@mysten/seal');
    let services: string[];
    try {
      services = (S.EncryptedObject.parse(encryptedKey).services as [string, number][]).map(([id]) => normalizeId(id));
    } catch (e) {
      throw bad(`not a Seal ciphertext: ${(e as Error).message}`);
    }
    const unknown = services.filter((id) => !knownServers.has(id));
    if (unknown.length) throw bad(`encrypted to key servers the registry doesn't list: ${[...new Set(unknown)].join(', ')}`);

    const sessionKey = await sealSessionKey();
    const tx = new Transaction();
    const sealId = tx.pure.vector('u8', sealIdentity(thread.threadId, v));
    // A `members-ou` thread: seal_approve for a listed address, else through an attached OU whose board they're on.
    // An `ou` thread: always through its OU (6.1).
    const via = isMembersOu(thread) || isOu(thread) ? await sealApprovalOu(thread, sessionKey.getAddress()) : undefined;
    if (via) tx.moveCall({ target: target(isOu(thread) ? MOVE.sealApproveOu : MOVE.sealApproveMembersOu), arguments: [sealId, tx.object(thread.threadId), tx.object(via)] });
    else tx.moveCall({ target: target(MOVE.sealApprove), arguments: [sealId, tx.object(thread.threadId)] });
    const txBytes = await tx.build({ client: opts.client, onlyTransactionKind: true });
    let dek: Bytes;
    try {
      dek = asBytes(await (await seal(services)).decrypt({ data: encryptedKey, sessionKey, txBytes }));
    } catch (e) {
      if (e instanceof S.NoAccessError) throw new NoAccessError(`Seal refused the key: ${(e as Error).message}`);
      // The ciphertext itself is bad. Anything else, such as a key server being down, passes on as is: rotating wouldn't help.
      if (e instanceof S.InvalidCiphertextError || e instanceof S.DecryptionError || e instanceof S.InvalidThresholdError || e instanceof S.UnsupportedFeatureError) {
        throw bad((e as Error).message);
      }
      throw e;
    }
    if (dek.length !== 32) throw bad(`the key is ${dek.length} bytes, not 32`);
    deks.set(cacheKey, dek);
    denied.delete(cacheKey);
    return dek;
  }

  const exec = () => {
    if (!opts.executor) throw new Error('thread transactions need an executor');
    return opts.executor;
  };

  /** Adds key version `key_count` with `build`. Returns the thread as it is afterwards. */
  async function addKey(t: ThreadInfo, build: (tx: Transaction, version: number, encryptedKey: Bytes) => void) {
    const version = t.keyCount;
    const dek = newKey();
    const enc = await encryptKey(t.threadId, version, dek);
    const tx = new Transaction();
    build(tx, version, enc);
    await exec().execute(tx);
    deks.set(`${t.threadId}:${version}`, dek);
    return source.getThread(t.threadId, { refresh: true });
  }

  const rotateCall = (t: ThreadInfo) => (tx: Transaction, version: number, enc: Bytes) =>
    isOu(t)
      ? tx.moveCall({
          target: target(MOVE.rotateKeyOu),
          arguments: [tx.object(t.threadId), tx.object(ouOf(t)), tx.pure.u32(version), tx.pure.vector('u8', enc), tx.object.clock()],
        })
      : isMembersOu(t)
      ? tx.moveCall({
          target: target(MOVE.rotateKeyMembersOu),
          arguments: [tx.object(t.threadId), tx.pure.u32(version), ouEpochs(tx, attachedOus(t)), tx.pure.vector('u8', enc), tx.object.clock()],
        })
      : tx.moveCall({ target: target(MOVE.rotateKey), arguments: [tx.object(t.threadId), tx.pure.u32(version), tx.pure.vector('u8', enc), tx.object.clock()] });

  /** `members-ou`: an attached OU whose epoch passed, or was never recorded for, the latest key (6.1). */
  async function staleOu(t: ThreadInfo): Promise<string | undefined> {
    const ous = attachedOus(t);
    if (!ous.length) return undefined;
    const [recorded, now] = await Promise.all([readKeyOuEpochs(t, t.keyCount - 1), ouStatus(ous)]);
    for (const ou of ous) {
      const r = recorded.get(ou);
      if (r === undefined) return `OU ${ou} has no epoch recorded for the latest key`;
      if (now.get(ou)!.epoch > r) return `OU ${ou} removed board members`;
    }
    return undefined;
  }

  /** `ou`: the OU's epoch passed the one recorded for the latest key, or none was (6.1). */
  async function staleOuThread(t: ThreadInfo): Promise<string | undefined> {
    const ou = ouOf(t);
    const [{ ouEpoch }, now] = await Promise.all([readKeyVersion(t, t.keyCount - 1), ouStatus([ou])]);
    if (ouEpoch === undefined) return `OU ${ou} has no epoch recorded for the latest key`;
    if (now.get(ou)!.epoch > ouEpoch) return `OU ${ou} removed board members`;
    return undefined;
  }

  /** Why the thread needs a new key before anyone sends, or undefined if it doesn't (5.4, 8.1). */
  async function needsRotation(t: ThreadInfo): Promise<string | undefined> {
    if (t.keyCount === 0) return 'no key yet';
    if (t.rotationDue) return 'a member left';
    if (isMembersOu(t) || isOu(t)) {
      const stale = await (isOu(t) ? staleOuThread(t) : staleOu(t));
      if (stale) return stale;
    }
    try {
      await keys.getKey(t, t.keyCount - 1);
      return undefined;
    } catch (e) {
      if (!(e instanceof BadKeyError)) throw e;
      (opts.onBadKey ?? ((b) => console.warn(b.message)))(e);
      return 'the latest key is bad';
    }
  }

  /**
   * Rotates if the thread needs it. When another member's rotation lands first
   * (EWrongKeyVersion), re-reads the thread and uses their key if it's good (5.4).
   */
  async function rotateIfNeeded(threadId: string, t?: ThreadInfo): Promise<ThreadInfo> {
    for (let attempt = 0; ; attempt++) {
      t ??= await source.getThread(threadId, { refresh: true });
      if (!(await needsRotation(t))) return t;
      try {
        return await addKey(t, rotateCall(t));
      } catch (e) {
        if (attempt < 2 && e instanceof MoveAbortError && raced(e.code)) {
          t = undefined;
          continue;
        }
        throw e;
      }
    }
  }

  /** `create` for an `ou` thread: create_ou, with no admins or listed members (6.1). */
  async function createOu(registry: string, me: string, input: CreateThreadInput): Promise<ThreadInfo> {
    const ou = normalizeId(input.ou!);
    if (input.members.length || input.admins?.length || input.ous?.length) {
      throw new Error("an ou thread's members are its OU's board: pass no members, admins or ous");
    }
    const [check] = await describeOus([ou], me);
    if (!check.ok) throw new Error(check.reason);
    if (!check.onBoard) throw new Error(`only a board member of ${ou} can create its thread`);
    const nonce = input.nonce ?? randomNonce();
    const threadId = deriveThreadId(registry, original, me, nonce);
    const dek = newKey();
    const enc = await encryptKey(threadId, 0, dek);
    const tx = new Transaction();
    tx.moveCall({
      target: target(MOVE.createOu),
      arguments: [tx.object(registry), tx.pure.u64(nonce), tx.object(ou), tx.pure.vector('u8', enc), tx.pure.id(normalizeId(input.gateway)), tx.object.clock()],
    });
    const { created } = await exec().execute(tx);
    const made = created.find((o) => isThreadType(o.type));
    if (made && normalizeId(made.objectId) !== threadId) {
      throw new Error(`created thread ${made.objectId}, but derived ${threadId}: key 0 is encrypted to the wrong identity`);
    }
    deks.set(`${threadId}:0`, dek);
    const info = await source.getThread(threadId, { refresh: true });
    info.label = input.label;
    return info;
  }

  async function findOuThreads(ou: string, creators: string[], nonce: bigint): Promise<ThreadInfo[]> {
    if (!opts.threadRegistryId) throw new Error('finding threads needs threadRegistryId (thread_registry_id in deployment.json)');
    const registry = normalizeId(opts.threadRegistryId);
    const want = normalizeId(ou);
    const ids = [...new Set(creators.map((c) => deriveThreadId(registry, original, c, nonce)))];
    const found: ThreadInfo[] = [];
    // getObjects takes at most 50 IDs a call.
    for (let i = 0; i < ids.length; i += 50) {
      const { objects } = await opts.client.getObjects({ objectIds: ids.slice(i, i + 50) });
      const live = ids.slice(i, i + 50).filter((_, j) => !(objects[j] instanceof Error) && isThreadType((objects[j] as any)?.type));
      for (const id of live) {
        const t = await source.getThread(id, { refresh: true });
        if (t.scope === ThreadScope.Ou && t.ou === want) found.push(t);
      }
    }
    return found.sort((a, b) => (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0));
  }

  const admin: ThreadAdmin = {
    async create(input: CreateThreadInput) {
      if (!opts.threadRegistryId) throw new Error('creating threads needs threadRegistryId (thread_registry_id in deployment.json)');
      const registry = normalizeId(opts.threadRegistryId);
      const ex = exec();
      const me = normalizeId(ex.address);
      if (input.ou !== undefined) return createOu(registry, me, input);
      // The package adds nobody implicitly. A creator left out of `members` would know
      // key 0, so the thread would start with a rotation due. This SDK lists the
      // creator as a member and an admin, so the thread can be managed (6.1).
      const admins = [...new Set([me, ...(input.admins ?? []).map((a) => normalizeId(a))])];
      const members = [...new Set([me, ...admins, ...input.members.map((m) => normalizeId(m))])];
      const ous = [...new Set((input.ous ?? []).map((o) => normalizeId(o)))];
      if (ous.length > MAX_THREAD_OUS) throw new Error(`a thread takes at most ${MAX_THREAD_OUS} OUs, not ${ous.length}`);
      if (ous.length) await assertOus(ous);
      for (let attempt = 0; ; attempt++) {
        const nonce = input.nonce ?? randomNonce();
        const threadId = deriveThreadId(registry, original, me, nonce);
        const dek = newKey();
        const enc = await encryptKey(threadId, 0, dek);
        const tx = new Transaction();
        // With OUs it's a `members-ou` thread: the same arguments plus an OuEpochs before the key (6.1).
        tx.moveCall({
          target: target(ous.length ? MOVE.createMembersOu : MOVE.create),
          arguments: [
            tx.object(registry),
            tx.pure.u64(nonce),
            tx.pure.vector('address', admins),
            tx.pure.vector('address', members),
            ...(ous.length ? [ouEpochs(tx, ous)] : []),
            tx.pure.vector('u8', enc),
            tx.pure.id(normalizeId(input.gateway)),
            tx.object.clock(),
          ],
        });
        let created: { objectId: string; type?: string }[];
        try {
          ({ created } = await ex.execute(tx));
        } catch (e) {
          // A used nonce fails in derived_object::claim. Random u64s don't collide in practice; try one more.
          if (attempt === 0 && input.nonce === undefined && e instanceof MoveAbortError && /derived_object|claim/i.test(e.message)) continue;
          throw e;
        }
        const made = created.find((o) => isThreadType(o.type));
        if (made && normalizeId(made.objectId) !== threadId) {
          throw new Error(`created thread ${made.objectId}, but derived ${threadId}: key 0 is encrypted to the wrong identity`);
        }
        deks.set(`${threadId}:0`, dek);
        const info = await source.getThread(threadId, { refresh: true });
        info.label = input.label;
        return info;
      }
    },
    async addMembers(threadId, addresses) {
      const tx = new Transaction();
      tx.moveCall({ target: target(MOVE.addMembers), arguments: [tx.object(threadId), tx.pure.vector('address', addresses.map((a) => normalizeId(a))), tx.object.clock()] });
      await exec().execute(tx);
      await source.getThread(threadId, { refresh: true });
    },
    async removeMembers(threadId, addresses) {
      // Removal rotates in the same call (5.4). If a rotation races it, try again under the next version.
      // On a `members-ou` thread, remove_members_members_ou also records the attached OUs' epochs (6.1).
      const removeCall = (t: ThreadInfo) => (tx: Transaction, version: number, enc: Bytes) =>
        tx.moveCall({
          target: target(isMembersOu(t) ? MOVE.removeMembersMembersOu : MOVE.removeMembers),
          arguments: [
            tx.object(threadId),
            tx.pure.vector('address', addresses.map((a) => normalizeId(a))),
            tx.pure.u32(version),
            ...(isMembersOu(t) ? [ouEpochs(tx, attachedOus(t))] : []),
            tx.pure.vector('u8', enc),
            tx.object.clock(),
          ],
        });
      for (let attempt = 0; ; attempt++) {
        try {
          const t = await source.getThread(threadId, { refresh: true });
          await addKey(t, removeCall(t));
          return;
        } catch (e) {
          if (attempt < 2 && e instanceof MoveAbortError && raced(e.code)) continue;
          throw e;
        }
      }
    },
    async leave(threadId) {
      // Supplies no key, since the caller would know it. The next sender rotates (5.4).
      const tx = new Transaction();
      tx.moveCall({ target: target(MOVE.leave), arguments: [tx.object(threadId), tx.object.clock()] });
      await exec().execute(tx);
      for (const k of deks.keys()) if (k.startsWith(`${normalizeId(threadId)}:`)) deks.delete(k);
      forgetDenied(normalizeId(threadId));
      await source.getThread(threadId, { refresh: true });
    },
    async addAdmins(threadId, addresses) {
      const tx = new Transaction();
      tx.moveCall({ target: target(MOVE.addAdmins), arguments: [tx.object(threadId), tx.pure.vector('address', addresses.map((a) => normalizeId(a))), tx.object.clock()] });
      await exec().execute(tx);
      await source.getThread(threadId, { refresh: true });
    },
    async removeAdmins(threadId, addresses) {
      const tx = new Transaction();
      tx.moveCall({ target: target(MOVE.removeAdmins), arguments: [tx.object(threadId), tx.pure.vector('address', addresses.map((a) => normalizeId(a))), tx.object.clock()] });
      await exec().execute(tx);
      await source.getThread(threadId, { refresh: true });
    },
    async addOus(threadId, ous) {
      // New boards read history, so this doesn't rotate (6.1, 14.2).
      await assertOus(ous);
      const tx = new Transaction();
      tx.moveCall({ target: target(MOVE.addOus), arguments: [tx.object(threadId), ouEpochs(tx, ous), tx.object.clock()] });
      await exec().execute(tx);
      await source.getThread(threadId, { refresh: true });
    },
    async removeOus(threadId, ous) {
      // Detaches and rotates in one call. The OuEpochs covers the OUs that stay (6.1).
      const gone = new Set(ous.map((o) => normalizeId(o)));
      const removeCall = (t: ThreadInfo) => (tx: Transaction, version: number, enc: Bytes) =>
        tx.moveCall({
          target: target(MOVE.removeOus),
          arguments: [
            tx.object(threadId),
            tx.pure.vector('id', [...gone]),
            tx.pure.u32(version),
            ouEpochs(tx, attachedOus(t).filter((o) => !gone.has(o))),
            tx.pure.vector('u8', enc),
            tx.object.clock(),
          ],
        });
      for (let attempt = 0; ; attempt++) {
        try {
          const t = await source.getThread(threadId, { refresh: true });
          await addKey(t, removeCall(t));
          return;
        } catch (e) {
          if (attempt < 2 && e instanceof MoveAbortError && raced(e.code)) continue;
          throw e;
        }
      }
    },
  };

  return {
    kind: 'sui',
    source,
    keys,
    admin,
    // Rotates first when the thread has no key, a member left, an attached OU's epoch moved, or the
    // latest key won't open (5.4, 6.1, 8.1). This backend creates and sends to `members`, `ou` and `members-ou` threads.
    prepareToSend: (thread) => rotateIfNeeded(thread.threadId, thread),
    describeOus,
    findOuThreads,
  };
}
