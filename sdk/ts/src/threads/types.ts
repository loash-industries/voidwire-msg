// What the client needs to know about threads, and where it gets their keys.
// Two implementations: `sui.ts` reads Thread objects and fetches keys through
// Seal (the real protocol), and `dev.ts` keeps both on the client for working
// against a gateway in unanchored dev mode before the Move package is deployed.

import type { ExtensionValue } from '../bcs.ts';
import type { Bytes } from '../bytes.ts';

export type GatewayTerm = { gateway: string; startedAtMs: number };

export type ThreadInfo = {
  threadId: string;
  scope: string;
  scopeData: Bytes;
  creator?: string;
  admins: string[];
  memberCount?: number;
  /** Number of key versions. The latest is keyCount - 1, and senders always use it (5.4). */
  keyCount: number;
  /** A member left, so the next sender rotates first, and gateways refuse messages until then (5.4). */
  rotationDue?: boolean;
  /** The Table<u32, KeyVersion> holding Seal ciphertexts of each key version (Sui backend). */
  keysTableId?: string;
  /** Thread.gateways: one entry per term, newest last. The last one is the home gateway (5.12). */
  gateways: GatewayTerm[];
  createdAtMs?: number;
  membersTableId?: string;
  /** `members-ou` threads: every OU ever attached, with its attachment periods. Entries are never deleted (6.1). */
  ous?: OuAttachment[];
  /** `members-ou` threads: the Table<u32, VecMap<ID, u64>> of each key version's OU epochs (6.1). */
  keyOuEpochsTableId?: string;
  /** `ou` threads: the OU whose board are the members, from `scope_data` (6.1). */
  ou?: string;
  /**
   * `ou-stake` threads: the stake-voting OU and the thread's own `min_power`,
   * from `scope_data`. The threshold is the higher of this and the OU's
   * `min_vote_power` (ADR 0001).
   */
  ouStake?: { ou: string; minPower: bigint };
  /**
   * An app-side label. v1 has nowhere to store a thread name (the `thread-meta`
   * kind is reserved for phase 2), so this comes from the app, never the chain.
   */
  label?: string;
};

export const homeGateway = (t: ThreadInfo): GatewayTerm & { term: number } => {
  const term = t.gateways.length - 1;
  if (term < 0) throw new Error(`thread ${t.threadId} has no gateway`);
  return { ...t.gateways[term], term };
};

export const latestKeyVersion = (t: ThreadInfo): number => t.keyCount - 1;

/** One stretch of membership. Thread objects keep every one, oldest first (6.1). */
export type MemberPeriod = { addedAtMs: number; removedAtMs?: number };

/** An Armature OU attached to a `members-ou` thread: its board are members while a period is open (6.1). */
export type OuAttachment = { ou: string; periods: MemberPeriod[]; addedBy: string };

/** What the chain says about an ID offered as an OU: whether it is one of the deployment's Armature, and its board. */
export type OuCheck =
  | { ou: string; ok: true; epoch: bigint; /** Given an address: whether it's on the board now. */ onBoard?: boolean }
  | { ou: string; ok: false; reason: string };

/** The OUs attached now: those with an open period. */
export const attachedOus = (t: ThreadInfo): string[] => (t.ous ?? []).filter((o) => o.periods.some((p) => p.removedAtMs === undefined)).map((o) => o.ou);

/**
 * An address's membership: whether it's a member now, and every period it was
 * one, so a reader can check a sender at a message's effective time (5.5, 8.2).
 */
export type Membership =
  | {
      status: 'member' | 'not-member';
      periods: MemberPeriod[];
      /**
       * `members-ou` threads: times membership can't be checked from chain state.
       * These are attachment periods of OUs whose board the address isn't on now:
       * it may have sat on the board then. Armature counts board tenures in roster
       * versions, not time, so a reader shows such a sender as unverified (6.1, 8.2).
       */
      uncertain?: MemberPeriod[];
      /** `members-ou` threads: an attached OU whose board the address is on now. */
      via?: string;
      /**
       * `ou-stake` threads: how the address is a member in the current Sui
       * epoch, or why it isn't. Membership there is fixed per epoch, so
       * `periods` covers only the current one and earlier epochs are
       * `uncertain`: a reader checks a message with `checkSender` (8.2).
       */
      stake?: OuStakeStanding;
    }
  | { status: 'unknown'; reason: string };

/** A route into an `ou-stake` thread (ADR 0001, Decision 1). */
export type OuStakeRoute =
  /** The address's own account delegate. No `via` on its messages. It may create and move a thread at proposer weight. */
  | { kind: 'account'; delegate: string }
  /** An OU delegate whose voter, `votingOu`, has the address on its board. Its messages name `delegate` in `via`. */
  | { kind: 'ou-delegate'; delegate: string; votingOu: string };

/** An address's standing in an `ou-stake` thread in Sui epoch `epoch`. */
export type OuStakeStanding = {
  epoch: bigint;
  /** The thread's threshold now: the higher of the OU's `min_vote_power` and the thread's `min_power`. */
  threshold: bigint;
  /** The route it's a member through, if any. The account route comes first. */
  route?: OuStakeRoute;
  /** The route's delegate's weight for this epoch, or the account delegate's when there's no route. */
  weight: bigint;
  /** Why there's no route. */
  reason?: string;
};

/** What a reader knows about a message, to check its sender on an `ou-stake` thread (8.2). */
export type SenderCheckInput = {
  /** The message's effective time. */
  atMs: number;
  /** The Sui epoch holding `atMs`, if the reader could map it. */
  epoch?: bigint;
  /** The key version it was sent under: its recorded threshold is the one the sender had to reach. */
  keyVersion: number;
  /** The delegate its `via` extension names. Without one, the sender's own account delegate. */
  via?: string;
};

/** Whether a message's sender was a member when they sent it. `unverified` when the objects on chain can't say. */
export type SenderCheck = { status: 'member' | 'non-member' | 'unverified'; reason?: string };

/** What a sender signs under: the key version, and envelope extensions the scope asks for, such as `via` (5.2, ADR 0001). */
export type SendPlan = { thread: ThreadInfo; keyVersion: number; ext: ExtensionValue[] };

/** Was the address a member at `atMs`? Periods are half-open: added <= t < removed. */
export const memberAt = (periods: MemberPeriod[], atMs: number): boolean =>
  periods.some((p) => p.addedAtMs <= atMs && (p.removedAtMs === undefined || atMs < p.removedAtMs));

export interface ThreadSource {
  getThread(threadId: string, opts?: { refresh?: boolean }): Promise<ThreadInfo>;
  /** Membership now and its periods. Readers check the periods at a message's effective time (8.2). */
  membership(thread: ThreadInfo, address: string): Promise<Membership>;
  /** The listed addresses that are members now. OU boards aren't listed: they're checked live. */
  listMembers?(thread: ThreadInfo): Promise<ListedMember[]>;
  /**
   * `ou-stake` threads: whether `sender` was a member when it sent a message,
   * at the message's Sui epoch, through the route its `via` names (8.2).
   */
  checkSender?(thread: ThreadInfo, sender: string, at: SenderCheckInput): Promise<SenderCheck>;
}

export type ListedMember = { address: string; periods: MemberPeriod[]; addedBy?: string };

/** The user isn't allowed this thread's key: Seal refused, or they aren't a member. */
export class NoAccessError extends Error {
  readonly code = 'no_access';
}

export interface KeyProvider {
  /** The DEK for one key version. Throws NoAccessError when the user isn't allowed it. */
  getKey(thread: ThreadInfo, keyVersion: number): Promise<Bytes>;
}

export type CreateThreadInput = {
  /** Listed members. Empty for an `ou` thread. */
  members: string[];
  admins?: string[];
  /** The home gateway's ID: from /v1/info of the gateway URL the thread will publish to. */
  gateway: string;
  /** App-side label, see ThreadInfo.label. */
  label?: string;
  /**
   * Armature OUs whose boards are members too, checked live. Up to 8. Any makes
   * this a `members-ou` thread, which needs the upgraded package (6.1).
   */
  ous?: string[];
  /**
   * An Armature OU whose board are the members, and the only ones: an `ou`
   * thread, with no listed members or admins. The creator must be on the board
   * (6.1). Not with `members`, `admins` or `ous`.
   */
  ou?: string;
  /**
   * The nonce the thread ID derives from (5.4). Random by default. A fixed one,
   * such as `ouThreadNonce(ou)`, lets others find the thread from its creator.
   */
  nonce?: bigint;
  /**
   * An `ou-stake` thread of a stake-voting OU, found by `name` and
   * `minPower` (default 0: the OU's `min_vote_power` alone). Only the owner
   * of an account delegate at proposer weight can create one. Not with
   * `members`, `admins`, `ous`, `ou` or `nonce` (ADR 0001).
   */
  ouStake?: { ou: string; name: string; minPower?: bigint };
};

export interface ThreadAdmin {
  create(input: CreateThreadInput): Promise<ThreadInfo>;
  addMembers(threadId: string, addresses: string[]): Promise<void>;
  /** Closes their periods and rotates in the same step. Not for the caller: they `leave` (6.1). */
  removeMembers(threadId: string, addresses: string[]): Promise<void>;
  /** Closes the caller's period and marks a rotation due. Supplies no key, since the caller would know it (5.4). */
  leave?(threadId: string): Promise<void>;
  /** Makes current members admins (6.1). */
  addAdmins?(threadId: string, addresses: string[]): Promise<void>;
  /** Takes the admin role away. They stay members, and a thread with members keeps at least one admin (6.1). */
  removeAdmins?(threadId: string, addresses: string[]): Promise<void>;
  /** `members-ou` threads: attaches OUs, whose boards become members. Doesn't rotate (6.1). */
  addOus?(threadId: string, ous: string[]): Promise<void>;
  /** `members-ou` threads: detaches OUs and rotates in the same step. At least one OU stays (6.1). */
  removeOus?(threadId: string, ous: string[]): Promise<void>;
}

/** Everything the client needs for one signed-in user. */
export interface ThreadBackend {
  readonly kind: 'dev' | 'sui';
  readonly source: ThreadSource;
  readonly keys: KeyProvider;
  readonly admin?: ThreadAdmin;
  /** Threads this user can see. Dev mode lists its own registry; on Sui this needs an indexer, so the app tracks them. */
  listThreads?(): Promise<ThreadInfo[]>;
  /**
   * Called before signing. Rotates the key first when the latest version can't
   * be sent under: a rotation is due after a `leave`, an OU key is behind the OU's
   * epoch, or the latest key won't decrypt (5.4, 8.1, 8.3).
   */
  prepareToSend?(thread: ThreadInfo): Promise<ThreadInfo>;
  /**
   * As `prepareToSend`, and says which key version to send under and which
   * envelope extensions to add. On an `ou-stake` thread that's the newest key
   * the sender can open, and `via` for a member through an OU delegate.
   * `refused` is the gateway's code when this is a retry, such as `stale_key`.
   */
  prepareSend?(thread: ThreadInfo, opts?: { refused?: string }): Promise<SendPlan>;
  /** Checks IDs before attaching them as OUs: each must be exactly the deployment's `ou::OU` (6.1). */
  describeOus?(ous: string[], address?: string): Promise<OuCheck[]>;
  /**
   * `ou` threads made with `nonce`, by any of `creators`, oldest first. Thread
   * IDs derive from creator and nonce, so this reads those IDs and keeps the
   * `ou` threads of exactly this OU (5.4, 6.1).
   */
  findOuThreads?(ou: string, creators: string[], nonce: bigint): Promise<ThreadInfo[]>;
  /**
   * The `ou-stake` thread `name` of stake-voting OU `ou` at `minPower`, or
   * undefined if nobody has created it. Its ID is derived from those three,
   * so this is one read, with no roster and no indexer (ADR 0001).
   */
  findOuStakeThread?(ou: string, name: string, minPower?: bigint): Promise<ThreadInfo | undefined>;
}
