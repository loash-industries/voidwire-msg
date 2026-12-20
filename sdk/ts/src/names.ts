// Names from spec/registry.md and frozen identifiers from spec Appendix B.

export const RECORD_MAGIC = 0x534d; // "SM"
export const RECORD_FORMAT = 1;

export const RecordType = { Pack: 'pack', Message: 'message', Chunk: 'chunk', Meta: 'meta', Dir: 'dir' } as const;
export const ContentKind = { Text: 'text', Edit: 'edit', Redact: 'redact', Reaction: 'reaction', ThreadMeta: 'thread-meta' } as const;
export const TextFormat = { Plain: 'plain', Markdown: 'markdown' } as const;
export const PrincipalType = { Address: 'address', Ou: 'ou' } as const;
export const AuthType = { SealSession: 'seal-session', Session: 'session', Wallet: 'wallet' } as const;
export const Cipher = { Aes256Gcm: 'aes-256-gcm' } as const;
export const Compression = { None: 'none', Zstd: 'zstd' } as const;
export const FilterType = { Bloom: 'bloom' } as const;
/** `ou-stake` is ADR 0001's scope for stake-voting OUs. The package that creates such threads isn't published yet. */
export const ThreadScope = { Members: 'members', Ou: 'ou', MembersOu: 'members-ou', OuStake: 'ou-stake' } as const;
/** Dynamic fields later package versions add to Thread (registry, "Move dynamic field names"). Keyed by std::string::String. */
export const ThreadField = { Ous: 'thread.ous', KeyOuEpochs: 'thread.key-ou-epochs' } as const;
export const SessionKeyScheme = { Ed25519: 'ed25519' } as const;

/** Wallet signature schemes by the flag byte of a serialized Sui signature (registry). */
export const WalletScheme: Record<number, string> = { 0x00: 'ed25519', 0x01: 'secp256k1', 0x02: 'secp256r1', 0x03: 'multisig', 0x05: 'zklogin', 0x06: 'passkey' };
/** The ones v1 accepts. `zklogin`, alone or in a multisig, is checked as Sui saw it in the message's epoch (5.2, ADR 0002). */
export const V1_WALLET_SCHEMES: readonly string[] = ['ed25519', 'secp256k1', 'secp256r1', 'multisig', 'zklogin', 'passkey'];

export type AuthTypeName = (typeof AuthType)[keyof typeof AuthType];
export type SessionAuthTypeName = typeof AuthType.SealSession | typeof AuthType.Session;

export const ENVELOPE_VERSION = 1;
export const DELEGATION_VERSION = 1;
export const SEAL_DELEGATION_VERSION = 1;
export const REQUEST_AUTH_VERSION = 1;
export const TEXT_VERSION = 1;

export const WS_SUBPROTOCOL = 'voidwire-msg.v1';
export const FEED_SUBJECT_PREFIX = 'voidwire-msg.v1.';
export const HEADER_AUTH = 'Quilt-Auth';
export const HEADER_UNITS = 'Quilt-Units';
export const API_PREFIX = '/v1/';
export const INFO_PROTOCOL = 'voidwire-msg';

export const DELEGATION_TEXT_FIRST_LINE = 'Voidwire Msg session';

/** Limits from spec Appendix A and 5.2. A gateway's /v1/info can lower or raise the gateway ones. */
export const Limits = {
  maxEnvelopeBytes: 16 * 1024,
  maxBundleBytes: 5_000_000,
  chunkBytes: 4 * 1024 * 1024,
  clockSkewMs: 5 * 60_000,
  requestAuthWindowMs: 60_000,
  maxSessionDelegationMs: 7 * 24 * 3600_000,
  maxSealTtlMin: 30,
} as const;

const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
/** A name picks a kind of thing (spec 5). Names with a dot are reverse-DNS and need no registration. */
export const isValidName = (s: string) => s.length <= 64 && NAME_RE.test(s);
