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
//
// An `ou-stake` thread (ADR 0001) belongs to a stake-voting OU: its members are
// the owners of the OU's delegates at the thread's threshold, and the boards of
// OUs that vote with an OU delegate there. Its ID is derived from the OU, a
// `min_power` and a name, so anyone finds it in one read. Membership is proved
// in the transaction that acts, with stake_member or stake_member_via, and Seal
// approves through seal_approve_ou_stake or seal_approve_ou_stake_via. Any key
// that isn't stale is valid: the SDK sends under the newest one it can open and
// rotates when that one goes stale, in the background during the grace.

import { bcs } from '@mysten/sui/bcs';
import { Transaction } from '@mysten/sui/transactions';
import { deriveObjectID, normalizeStructTag } from '@mysten/sui/utils';
import type { SessionAuthority, WalletSigner } from '../auth.ts';
import { createSealSessionDelegation } from '../auth.ts';
import { asBytes, type Bytes, concat, idBytes, normalizeId, randomBytes, toHex, u32le, utf8 } from '../bytes.ts';
import { blake2b256, domain } from '../hash.ts';
import { newKey } from '../cipher.ts';
import { isValidName, ThreadField, ThreadScope } from '../names.ts';
import {
  BindingLayout,
  delegateId,
  deriveOuStakeThreadId,
  gteBps,
  historyCovers,
  inStaleGrace,
  keyStaleness,
  type KeyStamp,
  ouStakeThreshold,
  parseDelegate,
  parseOuStakeScope,
  parseStakedOu,
  parseTotalStake,
  powerAt,
  type Stale,
  type StakedOu,
  type StakeObject,
  type StakingIds,
  totalStakeId,
  viaDelegate,
} from './ou-stake.ts';
import {
  attachedOus,
  type CreateThreadInput,
  type KeyProvider,
  type MemberPeriod,
  type Membership,
  NoAccessError,
  type OuAttachment,
  type OuCheck,
  type OuStakeRoute,
  type OuStakeStanding,
  type ListedMember,
  type SenderCheck,
  type SendPlan,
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
  // `ou-stake` threads (ADR 0001). Each takes the OU's staking coin as its type argument but rotate_key_ou_stake.
  stakeMember: 'thread::stake_member',
  stakeMemberVia: 'thread::stake_member_via',
  createOuStake: 'thread::create_ou_stake',
  rotateKeyOuStake: 'thread::rotate_key_ou_stake',
  setGatewayOuStake: 'thread::set_gateway_ou_stake',
  sealApproveOuStake: 'thread::seal_approve_ou_stake',
  sealApproveOuStakeVia: 'thread::seal_approve_ou_stake_via',
  threadType: 'thread::Thread',
  threadKeyType: 'thread::ThreadKey',
  scopedThreadKeyType: 'thread::ScopedThreadKey',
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
  // `ou-stake` threads (ADR 0001).
  EBadName: 23,
  ENotStaked: 24,
  EWrongCoin: 25,
  EWrongStakeScope: 26,
  ENotOwnDelegate: 27,
  ENotOuDelegate: 28,
  EWrongVoter: 29,
  EBelowThreshold: 30,
  ENotAccountDelegate: 31,
  EBelowProposerWeight: 32,
  ERotationLimit: 33,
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
  /** Armature's package, for `members-ou`, `ou` and `ou-stake` threads. */
  armature_package_id?: string | null;
  /** `armature_staking`'s original ID, for `ou-stake` threads. From the `ou-stake` publish on. */
  armature_staking_package_id?: string | null;
  /** `armature_proposals`'s original ID. From the `ou-stake` publish on. */
  armature_proposals_package_id?: string | null;
  /** Armature's shared `StakingRegistry`, for `ou-stake` threads. From the `ou-stake` publish on. */
  staking_registry_id?: string | null;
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
  /** Armature's package ID. Needed for `members-ou`, `ou` and `ou-stake` threads, to check OU boards, epochs and staking parameters (6.1). */
  armaturePackageId?: string;
  /**
   * `armature_staking`'s original ID, which defines `Delegate`, `TotalStake`
   * and the keys their IDs derive from. Needed for `ou-stake` threads (ADR 0001).
   */
  armatureStakingPackageId?: string;
  /**
   * `armature_proposals`'s original ID, as deployment.json records it. The SDK
   * doesn't need it: whether a bound delegate is an OU's is checked on chain,
   * by the thread package's `stake_member_via`.
   */
  armatureProposalsPackageId?: string;
  /** Armature's shared `StakingRegistry`, the parent of every delegate's and total's ID. Needed for `ou-stake` threads. */
  stakingRegistryId?: string;
  /**
   * `ou-stake` threads: the OU delegates through which `address` may be a
   * member of `ou`'s threads, tried in order after the address's own account
   * delegate. An OU delegate belongs to the OU that staked, which may be the
   * parent of the OU whose board the member sits on, so the SDK can't find it
   * alone: it comes from the app or an indexer (ADR 0001).
   */
  ouStakeDelegates?: (ou: string, address: string) => readonly string[] | Promise<readonly string[]>;
}

/** Options for suiThreads from a deployment.json. */
export function fromDeployment(
  d: Deployment,
): Pick<SuiThreadsOptions, 'packageId' | 'originalPackageId' | 'threadRegistryId' | 'seal' | 'armaturePackageId' | 'armatureStakingPackageId' | 'armatureProposalsPackageId' | 'stakingRegistryId'> {
  const servers = (d.seal?.key_servers ?? TESTNET_SEAL_SERVERS).map((s) => (typeof s === 'string' ? { objectId: s, weight: 1 } : s));
  return {
    packageId: d.package_id,
    originalPackageId: d.original_package_id,
    threadRegistryId: d.thread_registry_id ?? undefined,
    armaturePackageId: d.armature_package_id ?? undefined,
    armatureStakingPackageId: d.armature_staking_package_id ?? undefined,
    armatureProposalsPackageId: d.armature_proposals_package_id ?? undefined,
    stakingRegistryId: d.staking_registry_id ?? undefined,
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

/**
 * Creating or moving an `ou-stake` thread needs the caller's own account
 * delegate at the thread's threshold and at proposer weight: at least
 * `min_propose_bps` of the scope's total for this Sui epoch (ADR 0001,
 * Decisions 3 and 4). A member through an OU delegate can't.
 */
export class BelowProposerWeightError extends Error {
  readonly code = 'below_proposer_weight';
  constructor(
    readonly detail: { delegate: string; weight: bigint; threshold: bigint; total: bigint; minProposeBps: bigint },
    reason: string,
  ) {
    super(reason);
  }
}

/** How long a refused key version stays refused without asking again (getKey). */
const DENIED_TTL_MS = 30_000;
/** `ou-stake`: a stale key is sent under in the grace only if this much of it is left, so a gateway's clock doesn't refuse it. */
const GRACE_MARGIN_MS = 30_000;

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

  // ---------- `ou-stake` threads (ADR 0001) ----------
  //
  // The member set is fixed for a Sui epoch, since `power_at` reads the end of
  // the previous one, so delegate weights and the scope's TotalStake are
  // cached per epoch. The OU's `min_vote_power`, a bound delegate's voter and
  // the voter's board change at once, so those are cached for OU_CACHE_MS, as
  // `ou` boards are. A refresh of the thread drops them.

  const isOuStake = (t: ThreadInfo) => t.scope === ThreadScope.OuStake;
  const ouStakeOf = (t: ThreadInfo) => {
    if (!t.ouStake) throw new Error(`thread ${t.threadId} is not an ou-stake thread`);
    return t.ouStake;
  };
  const stakingIds = (): StakingIds => {
    if (!opts.armatureStakingPackageId || !opts.stakingRegistryId) {
      throw new Error('ou-stake threads need armatureStakingPackageId and stakingRegistryId (armature_staking_package_id and staking_registry_id in deployment.json)');
    }
    return { package: normalizeId(opts.armatureStakingPackageId), registry: normalizeId(opts.stakingRegistryId) };
  };
  const stakingType = (name: 'Delegate' | 'TotalStake', coin: string) => normalizeStructTag(`${stakingIds().package}::staking::${name}<${coin}>`);
  const sameType = (got: string | undefined, want: string) => {
    try {
      return !!got && normalizeStructTag(got) === want;
    } catch {
      return false;
    }
  };

  type SuiEpoch = { epoch: bigint; startMs: number; durationMs?: number };
  let epochCache: { at: number; v: Promise<SuiEpoch> } | undefined;
  /** Sui's current epoch and when it began. Re-read every OU_CACHE_MS, so an epoch change shows within that. */
  function currentEpoch(): Promise<SuiEpoch> {
    if (epochCache && Date.now() - epochCache.at <= OU_CACHE_MS) return epochCache.v;
    const c = opts.client;
    const v = (async () => {
      const get = typeof c.getCurrentSystemState === 'function' ? () => c.getCurrentSystemState() : typeof c.core?.getCurrentSystemState === 'function' ? () => c.core.getCurrentSystemState() : undefined;
      if (!get) throw new Error('ou-stake threads need a Sui client with getCurrentSystemState');
      const r = await get();
      const s = r.systemState ?? r;
      const durationMs = Number(s.parameters?.epochDurationMs ?? s.epochDurationMs);
      return { epoch: BigInt(s.epoch), startMs: Number(s.epochStartTimestampMs), durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : undefined };
    })();
    const entry = { at: Date.now(), v };
    v.catch(() => epochCache === entry && (epochCache = undefined));
    epochCache = entry;
    return v;
  }

  /** Caches a promise for `ttlMs`, or until it fails. */
  function cached<T>(map: Map<string, { at: number; v: Promise<T> }>, key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = map.get(key);
    if (hit && Date.now() - hit.at <= ttlMs) return hit.v;
    const entry = { at: Date.now(), v: load() };
    entry.v.catch(() => map.get(key) === entry && map.delete(key));
    map.set(key, entry);
    return entry.v;
  }

  const stakedCache = new Map<string, { at: number; v: Promise<StakedOu> }>();
  /** A stake-voting OU's coin, scope, `min_vote_power` and `min_propose_bps`, from its `governance`. */
  function stakedOu(ou: string): Promise<StakedOu> {
    const id = normalizeId(ou);
    return cached(stakedCache, id, OU_CACHE_MS, async () => {
      if (!opts.armaturePackageId) throw new Error('ou-stake threads need armaturePackageId (armature_package_id in deployment.json)');
      const want = normalizeStructTag(`${normalizeId(opts.armaturePackageId)}::ou::OU`);
      const res = await opts.client.getObject({ objectId: id, include: { content: true } });
      if (!sameType(res.object?.type, want)) throw new Error(`${id} is a ${res.object?.type ?? 'object of unknown type'}, not this deployment's Armature OU`);
      let s: StakedOu | undefined;
      try {
        s = parseStakedOu(res.object.content);
      } catch (e) {
        throw new Error(`couldn't read OU ${id}'s governance: ${(e as Error).message}`);
      }
      if (!s) throw new Error(`OU ${id} is governed by a board, not by stake, so it has no ou-stake threads`);
      return s;
    });
  }

  /** Per-epoch caches. Entries from earlier epochs are dropped as they pile up. */
  const delegateCache = new Map<string, { at: number; v: Promise<StakeObject | undefined> }>();
  const totalCache = new Map<string, { at: number; v: Promise<StakeObject | undefined> }>();
  const perEpoch = <T,>(map: Map<string, { at: number; v: Promise<T> }>, key: string, epoch: bigint, load: () => Promise<T>) => {
    if (map.size > 512) for (const k of map.keys()) if (!k.endsWith(`|${epoch}`)) map.delete(k);
    return cached(map, `${key}|${epoch}`, Number.POSITIVE_INFINITY, load);
  };

  /** A staking object by ID, or undefined if no object has it. An object of another type is an error. */
  async function readStakeObject(id: string, type: string, parse: (b: Uint8Array) => StakeObject): Promise<StakeObject | undefined> {
    let res: any;
    try {
      res = await opts.client.getObject({ objectId: id, include: { content: true } });
    } catch (e) {
      if (isNotFound(e)) return undefined;
      throw e;
    }
    if (!res.object?.content) return undefined;
    // Anyone can open the same staking scope under a worthless coin, so a delegate of another coin must not count.
    if (!sameType(res.object.type, type)) throw new Error(`${id} is a ${res.object.type ?? 'object of unknown type'}, not a ${type}`);
    return parse(res.object.content);
  }

  /** The `Delegate<coin>` with this ID as read in Sui epoch `epoch`: its weights for that epoch and earlier don't change during it. */
  const delegateAt = (id: string, coin: string, epoch: bigint) =>
    perEpoch(delegateCache, `${normalizeId(id)}|${coin}`, epoch, () => readStakeObject(normalizeId(id), stakingType('Delegate', coin), parseDelegate));

  /** The scope's `TotalStake`, as read in `epoch`. Its entries for earlier epochs are never rewritten. */
  const totalStakeAt = (s: StakedOu, epoch: bigint) => {
    const id = totalStakeId(stakingIds(), s.coin, s.scope);
    return perEpoch(totalCache, id, epoch, () => readStakeObject(id, stakingType('TotalStake', s.coin), parseTotalStake));
  };

  /** A bound delegate's binding, or undefined for an account delegate. Only the staking module can add fields to a Delegate. */
  async function readBinding(delegate: string): Promise<{ issuer: string; voter: string } | undefined> {
    let cursor: string | null = null;
    do {
      const page: any = await opts.client.listDynamicFields({ parentId: delegate, cursor, limit: 50, include: { value: true } });
      for (const f of page.dynamicFields) {
        if (/::staking::BindingKey$/.test(f.name?.type ?? '') && f.value?.bcs) {
          const b = BindingLayout.parse(f.value.bcs);
          return { issuer: b.issuer.name, voter: normalizeId(b.voter) };
        }
      }
      cursor = page.hasNextPage ? page.cursor : null;
    } while (cursor);
    return undefined;
  }

  /** Why a simulated call aborted: the code, when it was the thread module's own. */
  const threadAbortOf = (r: any): number | undefined => {
    const err = r?.FailedTransaction?.status?.error ?? r?.FailedTransaction?.effects?.status?.error;
    const module = err?.MoveAbort?.location?.module;
    return module === undefined || module === 'thread' ? abortCode(err) : undefined;
  };

  /** An OU delegate's route for `address`, as `stake_member_via` decides it on chain. Doesn't look at the weight. */
  type ViaCheck = { ok: true; voter: string } | { ok: false; voter?: string; code?: number; reason: string; notOuDelegate?: boolean };
  const viaCache = new Map<string, { at: number; v: Promise<ViaCheck> }>();
  function checkVia(s: StakedOu, delegate: string, address: string): Promise<ViaCheck> {
    const d = normalizeId(delegate);
    const who = normalizeId(address);
    return cached(viaCache, `${s.ou}|${d}|${who}`, OU_CACHE_MS, async (): Promise<ViaCheck> => {
      const binding = await readBinding(d);
      if (!binding) return { ok: false, reason: `${d} is an account delegate, not an OU delegate`, notOuDelegate: true };
      // stake_member_via checks the issuer is Armature's DelegationAuth, the voter, and the board.
      const tx = new Transaction();
      tx.setSender(who);
      tx.moveCall({ target: target(MOVE.stakeMemberVia), typeArguments: [s.coin], arguments: [tx.object(s.ou), tx.object(d), tx.object(binding.voter)] });
      const r = await opts.client.simulateTransaction({ transaction: tx, include: { commandResults: true } });
      if (r.$kind === 'Transaction') return { ok: true, voter: binding.voter };
      const code = threadAbortOf(r);
      const voter = binding.voter;
      if (code === ThreadAbort.ENotOuDelegate) return { ok: false, voter, code, reason: `${d} wasn't registered by Armature for an OU, so it admits nobody`, notOuDelegate: true };
      if (code === ThreadAbort.ENotGovernanceMember) return { ok: false, voter, code, reason: `not on the board of ${voter}, the OU that votes with delegate ${d}` };
      if (code === ThreadAbort.EWrongStakeScope || code === ThreadAbort.EWrongCoin) return { ok: false, voter, code, reason: `${d} isn't a delegate of the OU's staking scope and coin`, notOuDelegate: true };
      return { ok: false, voter, code, reason: `stake_member_via refused delegate ${d}${code === undefined ? '' : ` (abort ${code})`}` };
    });
  }

  /** The address to act as: the signed-in session's sender. */
  const me = () => {
    const a = opts.session()?.sender ?? opts.wallet?.address ?? opts.executor?.address;
    if (!a) throw new NoAccessError('not signed in');
    return normalizeId(a);
  };

  /**
   * How `address` is a member of an `ou-stake` thread in the current Sui epoch:
   * its own account delegate first, then the OU delegates `ouStakeDelegates`
   * names, in order (ADR 0001, Decision 1).
   */
  async function standing(t: ThreadInfo, address: string): Promise<OuStakeStanding> {
    const { ou, minPower } = ouStakeOf(t);
    const who = normalizeId(address);
    const [s, { epoch }] = await Promise.all([stakedOu(ou), currentEpoch()]);
    const threshold = ouStakeThreshold(s.minVotePower, minPower);
    const own = delegateId(stakingIds(), s.coin, s.scope, who);
    // Derived from the owner's address, so it's theirs and isn't bound: a bound delegate's owner is a hash.
    const d = await delegateAt(own, s.coin, epoch);
    const weight = d ? powerAt(d.history, epoch) : 0n;
    if (d && weight >= threshold) return { epoch, threshold, weight, route: { kind: 'account', delegate: own } };
    const reasons = [d ? `their delegate's weight this epoch, ${weight}, is below the thread's threshold, ${threshold}` : "they have no delegate in the OU's staking scope"];
    for (const raw of (await opts.ouStakeDelegates?.(ou, who)) ?? []) {
      const delegate = normalizeId(raw);
      let od: StakeObject | undefined;
      try {
        od = await delegateAt(delegate, s.coin, epoch);
      } catch (e) {
        reasons.push((e as Error).message);
        continue;
      }
      const w = od ? powerAt(od.history, epoch) : 0n;
      if (!od) reasons.push(`OU delegate ${delegate} doesn't exist`);
      else if (od.scope !== s.scope) reasons.push(`${delegate} isn't in the OU's staking scope`);
      else if (w < threshold) reasons.push(`OU delegate ${delegate}'s weight this epoch, ${w}, is below the threshold, ${threshold}`);
      else {
        const v = await checkVia(s, delegate, who);
        if (v.ok) return { epoch, threshold, weight: w, route: { kind: 'ou-delegate', delegate, votingOu: v.voter } };
        reasons.push(v.reason);
      }
    }
    return { epoch, threshold, weight, reason: reasons.join('; ') };
  }

  /** Forgets what changes at once: the OU's parameters, voters and boards, and the epoch. */
  const forgetOuStake = (ou: string) => {
    stakedCache.delete(normalizeId(ou));
    for (const k of viaCache.keys()) if (k.startsWith(`${normalizeId(ou)}|`)) viaCache.delete(k);
    epochCache = undefined;
  };

  /** What a key version records for the stale rules. Key versions never change. */
  const stampCache = new Map<string, Promise<KeyStamp | undefined>>();
  function keyStamp(t: ThreadInfo, v: number): Promise<KeyStamp | undefined> {
    const k = `${t.threadId}:${v}`;
    let p = stampCache.get(k);
    if (!p) {
      const loading = readKeyVersion(t, v).then((kv) => (kv.suiEpoch === undefined || kv.minPower === undefined ? undefined : { suiEpoch: kv.suiEpoch, threshold: kv.minPower }));
      loading.catch(() => stampCache.get(k) === loading && stampCache.delete(k));
      stampCache.set(k, loading);
      p = loading;
    }
    return p;
  }

  /**
   * The Sui epochs `atMs` may fall in, without a history source: the current
   * one exactly, or an estimate from the epoch length, give or take one.
   */
  function epochsAround(atMs: number, now: SuiEpoch): bigint[] {
    if (atMs >= now.startMs) return [now.epoch];
    if (!now.durationMs) return [];
    const est = now.epoch - BigInt(Math.ceil((now.startMs - atMs) / now.durationMs));
    return [est - 1n, est, est + 1n].filter((e) => e >= 0n && e < now.epoch);
  }

  /**
   * Whether `sender` was a member when it sent a message (ADR 0001, "Checking a
   * sender at a past time"): the weight of the delegate its `via` names, or of
   * its own account delegate, at the end of the epoch before the message's,
   * against the threshold the key version records. Through an OU delegate,
   * also the voter's board, known only now: as on an `ou` thread, someone on
   * it now counts as a member, and someone off it is unverified. A delegate
   * whose history no longer reaches that epoch needs staking events, so the
   * sender is unverified.
   */
  async function checkSender(t: ThreadInfo, sender: string, at: { atMs: number; epoch?: bigint; keyVersion: number; via?: string }): Promise<SenderCheck> {
    const unverified = (reason: string): SenderCheck => ({ status: 'unverified', reason });
    const nonMember = (reason: string): SenderCheck => ({ status: 'non-member', reason });
    if (!isOuStake(t)) return unverified(`checkSender is for ou-stake threads, not ${t.scope}`);
    const who = normalizeId(sender);
    try {
      const stamp = await keyStamp(t, at.keyVersion).catch((e) => {
        if (isNotFound(e)) return null;
        throw e;
      });
      if (stamp === null) return unverified(`the thread has no key version ${at.keyVersion}`);
      if (!stamp) return unverified(`key version ${at.keyVersion} records no threshold`);
      const [s, now] = await Promise.all([stakedOu(ouStakeOf(t).ou), currentEpoch()]);
      const epochs = at.epoch !== undefined ? [at.epoch] : epochsAround(at.atMs, now);
      if (!epochs.length) return unverified("couldn't map the message's time to a Sui epoch");
      const named = at.via === undefined ? undefined : normalizeId(at.via);
      const id = named ?? delegateId(stakingIds(), s.coin, s.scope, who);
      let d: StakeObject | undefined;
      try {
        d = await delegateAt(id, s.coin, now.epoch);
      } catch (e) {
        return named ? nonMember(`its via names ${id}, which isn't a delegate of the OU's coin`) : unverified((e as Error).message);
      }
      if (!d) return unverified(named ? `the delegate its via names, ${id}, doesn't exist now` : "the sender has no delegate in the OU's staking scope now");
      if (d.scope !== s.scope) return nonMember(`delegate ${id} isn't in the OU's staking scope`);
      if (!named && d.owner !== who) return nonMember(`delegate ${id} isn't the sender's`);
      const history = d.history;
      const fits = epochs.map((e) => (historyCovers(history, e) ? powerAt(history, e) >= stamp.threshold : undefined));
      if (fits.includes(undefined)) return unverified(`delegate ${id}'s history no longer reaches epoch ${epochs[0]}: checking needs staking events from an indexer`);
      if (fits.every((f) => f === false)) return nonMember(`delegate ${id}'s weight was below the threshold, ${stamp.threshold}, in epoch ${epochs.join(' or ')}`);
      if (!fits.every((f) => f === true)) return unverified(`the message's epoch is uncertain, and delegate ${id}'s weight crossed the threshold around then`);
      if (!named) return { status: 'member' };
      const v = await checkVia(s, id, who);
      if (v.ok) return { status: 'member', reason: `on the board of ${v.voter}, which votes with delegate ${id} now` };
      if (v.notOuDelegate) return nonMember(v.reason);
      // Off the voter's board now, or the voter changed since: either may have been otherwise then.
      return unverified(v.reason);
    } catch (e) {
      return unverified(`couldn't check the sender's stake: ${(e as Error).message}`);
    }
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
      if (t.scope === ThreadScope.OuStake) {
        // scope_data is BCS of OuStakeScope { ou, min_power } (ADR 0001).
        info.ouStake = parseOuStakeScope(info.scopeData);
        if (o.refresh) forgetOuStake(info.ouStake.ou);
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
      if (isOuStake(thread)) {
        // Fixed for the current Sui epoch. Earlier epochs depend on the weight then:
        // they're uncertain here, and a reader checks each message with checkSender (8.2).
        let stake: OuStakeStanding;
        let startMs: number;
        try {
          [stake, { startMs }] = await Promise.all([standing(thread, address), currentEpoch()]);
        } catch (e) {
          return { status: 'unknown', reason: `couldn't check the OU's stake: ${(e as Error).message}` };
        }
        const from = thread.createdAtMs ?? 0;
        const uncertain: MemberPeriod[] = from < startMs ? [{ addedAtMs: from, removedAtMs: startMs }] : [];
        return stake.route ? { status: 'member', periods: [{ addedAtMs: Math.max(from, startMs) }], uncertain, stake } : { status: 'not-member', periods: [], uncertain, stake };
      }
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
    checkSender,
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

  /**
   * `ou-stake`: seal_approve_ou_stake through the address's own account
   * delegate, or seal_approve_ou_stake_via through an OU delegate and its
   * voter. Seal checks membership now, for every key version (ADR 0001).
   */
  async function sealApproveOuStake(tx: Transaction, sealId: ReturnType<Transaction['pure']['vector']>, thread: ThreadInfo, address: string) {
    const s = await standing(thread, address);
    if (!s.route) throw new NoAccessError(`not a member of this ou-stake thread: ${s.reason}`);
    const staked = await stakedOu(ouStakeOf(thread).ou);
    const args = [sealId, tx.object(thread.threadId), tx.object(staked.ou), tx.object(s.route.delegate)];
    if (s.route.kind === 'account') tx.moveCall({ target: target(MOVE.sealApproveOuStake), typeArguments: [staked.coin], arguments: args });
    else tx.moveCall({ target: target(MOVE.sealApproveOuStakeVia), typeArguments: [staked.coin], arguments: [...args, tx.object(s.route.votingOu)] });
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
    if (isOuStake(thread)) await sealApproveOuStake(tx, sealId, thread, sessionKey.getAddress());
    else {
      // A `members-ou` thread: seal_approve for a listed address, else through an attached OU whose board they're on.
      // An `ou` thread: always through its OU (6.1).
      const via = isMembersOu(thread) || isOu(thread) ? await sealApprovalOu(thread, sessionKey.getAddress()) : undefined;
      if (via) tx.moveCall({ target: target(isOu(thread) ? MOVE.sealApproveOu : MOVE.sealApproveMembersOu), arguments: [sealId, tx.object(thread.threadId), tx.object(via)] });
      else tx.moveCall({ target: target(MOVE.sealApprove), arguments: [sealId, tx.object(thread.threadId)] });
    }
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

  // ---------- `ou-stake`: sending, rotating, creating and finding (ADR 0001) ----------

  /** A `StakeMember` for `route`, built in `tx`: the proof the `ou-stake` functions take. */
  function stakeMember(tx: Transaction, s: StakedOu, route: OuStakeRoute) {
    return route.kind === 'account'
      ? tx.moveCall({ target: target(MOVE.stakeMember), typeArguments: [s.coin], arguments: [tx.object(s.ou), tx.object(route.delegate)] })
      : tx.moveCall({ target: target(MOVE.stakeMemberVia), typeArguments: [s.coin], arguments: [tx.object(s.ou), tx.object(route.delegate), tx.object(route.votingOu)] });
  }

  /** Rotations under way, by thread: one at a time, shared by every send that needs it. */
  const rotating = new Map<string, Promise<ThreadInfo>>();

  /** rotate_key_ou_stake, proving membership through `route` in the same transaction. Returns the thread afterwards. */
  function rotateOuStake(t: ThreadInfo, route: OuStakeRoute): Promise<ThreadInfo> {
    const running = rotating.get(t.threadId);
    if (running) return running;
    const p = (async () => {
      const s = await stakedOu(ouStakeOf(t).ou);
      return addKey(t, (tx, version, enc) =>
        tx.moveCall({
          target: target(MOVE.rotateKeyOuStake),
          arguments: [tx.object(t.threadId), stakeMember(tx, s, route), tx.pure.u32(version), tx.pure.vector('u8', enc), tx.object.clock()],
        }),
      );
    })().finally(() => rotating.delete(t.threadId));
    rotating.set(t.threadId, p);
    return p;
  }

  /**
   * What to send under on an `ou-stake` thread (ADR 0001, Decision 2). Any key
   * that isn't stale is valid, so it's the newest key the sender can open,
   * skipping junk keys. If that key is stale, the sender rotates first, unless
   * the key is in its 5-minute grace: then the message goes under it and the
   * rotation runs in the background. A member through an OU delegate names it
   * in `via`.
   */
  async function prepareOuStake(thread: ThreadInfo, refused?: string): Promise<SendPlan> {
    let t = thread;
    // A gateway that refused a key as stale has started counting: no grace on the retry.
    let grace = refused !== 'stale_key';
    let limited = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const s = await standing(t, me());
      if (!s.route) throw new NoAccessError(`not a member of this ou-stake thread: ${s.reason}`);
      const route = s.route;
      const [now, staked] = await Promise.all([currentEpoch(), stakedOu(ouStakeOf(t).ou)]);
      const total = (await totalStakeAt(staked, now.epoch))?.history ?? [];
      const clock = { nowMs: Date.now() + GRACE_MARGIN_MS, nowEpoch: now.epoch, epochStartMs: now.startMs };
      let pick: { version: number; stale?: Stale } | undefined;
      for (let v = t.keyCount - 1; v >= 0 && !pick; v--) {
        const stamp = await keyStamp(t, v);
        const stale: Stale | undefined = stamp ? keyStaleness(stamp, now.epoch, s.threshold, total) : { rule: 'age', sinceEpoch: 0n };
        // Older keys are no fresher: stop at the first one that can't be sent under.
        if (stale && !(grace && inStaleGrace(stale, clock))) break;
        try {
          await keys.getKey(t, v);
          pick = { version: v, stale };
        } catch (e) {
          if (!(e instanceof BadKeyError)) throw e;
          (opts.onBadKey ?? ((b) => console.warn(b.message)))(e);
        }
      }
      const plan = (version: number): SendPlan => ({ thread: t, keyVersion: version, ext: route.kind === 'ou-delegate' ? [viaDelegate(route.delegate)] : [] });
      if (pick && !pick.stale) return plan(pick.version);
      if (pick) {
        // In the grace: send now, and rotate in the background. A failure shows at the next send, which rotates first.
        if (!rotating.has(t.threadId)) rotateOuStake(t, route).catch((e) => console.warn(`ou-stake: background rotation of ${t.threadId} failed: ${(e as Error).message}`));
        return plan(pick.version);
      }
      if (limited) {
        throw new Error(
          `the keys of ${t.threadId} you can open are stale, and the rotation limit stops you making another at this Sui epoch and threshold (ADR 0001). Another member can rotate, or try next epoch.`,
        );
      }
      try {
        t = await rotateOuStake(t, route);
      } catch (e) {
        // Another member's rotation landed first, or the rotation limit says this epoch's key was already made: re-read and look again.
        if (!(e instanceof MoveAbortError) || !(raced(e.code) || e.code === ThreadAbort.ERotationLimit) || attempt >= 2) throw e;
        limited = e.code === ThreadAbort.ERotationLimit;
        t = await source.getThread(t.threadId, { refresh: true });
        grace = false;
      }
    }
    throw new Error(`couldn't find or make a key to send under on ${t.threadId}`);
  }

  /** `create` for an `ou-stake` thread: stake_member, then create_ou_stake, in one transaction (ADR 0001, Decision 3). */
  async function createOuStake(registry: string, me: string, input: CreateThreadInput): Promise<ThreadInfo> {
    const { name, minPower = 0n } = input.ouStake!;
    const ou = normalizeId(input.ouStake!.ou);
    if (input.members.length || input.admins?.length || input.ous?.length || input.ou !== undefined || input.nonce !== undefined) {
      throw new Error("an ou-stake thread's members are its OU's delegates: pass no members, admins, ous, ou or nonce");
    }
    if (!isValidName(name)) throw new Error(`not a thread name: ${JSON.stringify(name)}. A name is [a-z0-9][a-z0-9._-]*, at most 64 bytes`);
    if (minPower < 0n || minPower >= 1n << 64n) throw new Error(`min_power ${minPower} isn't a u64`);
    const threadId = deriveOuStakeThreadId(registry, original, ou, minPower, name);
    const [s, { epoch }] = await Promise.all([stakedOu(ou), currentEpoch()]);
    const threshold = ouStakeThreshold(s.minVotePower, minPower);
    const delegate = delegateId(stakingIds(), s.coin, s.scope, me);
    const [d, total, existing] = await Promise.all([
      delegateAt(delegate, s.coin, epoch),
      totalStakeAt(s, epoch),
      opts.client.getObject({ objectId: threadId }).then(
        (r: any) => !!r.object,
        (e: unknown) => (isNotFound(e) ? false : Promise.reject(e)),
      ),
    ]);
    if (existing) throw new Error(`OU ${ou} already has the ou-stake thread "${name}" at min_power ${minPower}: ${threadId}. findOuStakeThread returns it.`);
    // Proposer weight: the caller's own account delegate at the threshold and at min_propose_bps of the total (Decision 4).
    const weight = d ? powerAt(d.history, epoch) : 0n;
    const totalWeight = total ? powerAt(total.history, epoch) : 0n;
    const detail = { delegate, weight, threshold, total: totalWeight, minProposeBps: s.minProposeBps };
    const bar = `Only the owner of an account delegate at the thread's threshold (${threshold}) holding at least ${s.minProposeBps} bps of the scope's total (${totalWeight}) this epoch can create an ou-stake thread; a member through an OU delegate can't.`;
    if (!d) throw new BelowProposerWeightError(detail, `${me} has no account delegate in OU ${ou}'s staking scope. ${bar}`);
    if (weight < threshold || !gteBps(weight, totalWeight, s.minProposeBps)) throw new BelowProposerWeightError(detail, `${me}'s delegate has ${weight} this epoch. ${bar}`);
    const dek = newKey();
    const enc = await encryptKey(threadId, 0, dek);
    const tx = new Transaction();
    const member = stakeMember(tx, s, { kind: 'account', delegate });
    tx.moveCall({
      target: target(MOVE.createOuStake),
      typeArguments: [s.coin],
      arguments: [
        tx.object(registry),
        member,
        tx.object(totalStakeId(stakingIds(), s.coin, s.scope)),
        tx.pure.string(name),
        tx.pure.u64(minPower),
        tx.pure.vector('u8', enc),
        tx.pure.id(normalizeId(input.gateway)),
        tx.object.clock(),
      ],
    });
    let created: { objectId: string; type?: string }[];
    try {
      ({ created } = await exec().execute(tx));
    } catch (e) {
      // The weights moved between the check and the transaction.
      if (e instanceof MoveAbortError && (e.code === ThreadAbort.EBelowProposerWeight || e.code === ThreadAbort.EBelowThreshold)) throw new BelowProposerWeightError(detail, `${e.message}. ${bar}`);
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

  /** The `ou-stake` thread `name` of `ou` at `minPower`, from its derived ID, or undefined if nobody has made it. */
  async function findOuStakeThread(ou: string, name: string, minPower = 0n): Promise<ThreadInfo | undefined> {
    if (!opts.threadRegistryId) throw new Error('finding threads needs threadRegistryId (thread_registry_id in deployment.json)');
    const threadId = deriveOuStakeThreadId(normalizeId(opts.threadRegistryId), original, ou, minPower, name);
    let t: ThreadInfo;
    try {
      t = await source.getThread(threadId, { refresh: true });
    } catch (e) {
      if (isNotFound(e)) return undefined;
      throw e;
    }
    // Only create_ou_stake makes a thread at this ID, so this always holds; a reader checks anyway.
    if (t.scope !== ThreadScope.OuStake || t.ouStake?.ou !== normalizeId(ou) || t.ouStake.minPower !== minPower) {
      throw new Error(`${threadId} isn't OU ${ou}'s ou-stake thread "${name}" at min_power ${minPower}`);
    }
    return t;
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

  async function prepareSend(thread: ThreadInfo, o: { refused?: string } = {}): Promise<SendPlan> {
    if (isOuStake(thread)) return prepareOuStake(thread, o.refused);
    const t = await rotateIfNeeded(thread.threadId, thread);
    return { thread: t, keyVersion: t.keyCount - 1, ext: [] };
  }

  const admin: ThreadAdmin = {
    async create(input: CreateThreadInput) {
      if (!opts.threadRegistryId) throw new Error('creating threads needs threadRegistryId (thread_registry_id in deployment.json)');
      const registry = normalizeId(opts.threadRegistryId);
      const ex = exec();
      const me = normalizeId(ex.address);
      if (input.ouStake !== undefined) return createOuStake(registry, me, input);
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
    // latest key won't open (5.4, 6.1, 8.1). On an `ou-stake` thread, when the newest key the sender
    // can open is stale (ADR 0001). This backend creates and sends to every scope.
    prepareToSend: (thread) => prepareSend(thread).then((p) => p.thread),
    prepareSend,
    describeOus,
    findOuThreads,
    findOuStakeThread,
  };
}
