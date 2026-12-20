# Voidwire Msg: batched, encrypted messaging on Walrus and Sui

| | |
|---|---|
| Status | Draft v0.5 |
| Date | 2026-12-19 |
| Name | "Voidwire Msg" is a working name. The protocol identifiers in Appendix B are frozen at the end of M0 whatever the final name is |
| Deliverables | Protocol spec and registry, Rust relay server (the reference gateway), TypeScript client SDK, one shared Sui Move package. No license yet (14) |

## 1. Summary

Voidwire Msg is an open messaging protocol for Sui apps. It stores end-to-end encrypted messages on Walrus instead of on Sui. Clients encrypt and sign each message, then hand it to a gateway. A gateway is an independently run service with a message queue that relays messages live and publishes them to Walrus. Anyone can run one. Every gateway uses the same Move package, the same record formats and the same API, so a client built for one gateway works with all of them.

A gateway's only on-chain presence is a `GatewayCap` it mints for itself, with no permission needed. The cap's object ID is the gateway's ID. The cap points at the gateway's newest quilt, and only its holder can announce quilts under that ID. Endpoints, status and everything else about a gateway live off chain.

A gateway buffers messages and writes them to Walrus in batches called quilts, packing many messages into each patch. A quilt is sealed when it holds 24 MiB of messages, about 18,000, or when its oldest message has waited 12 hours.

When the gateway seals a quilt it emits one Sui event with the quilt's blob ID and a Bloom filter of every thread, address and Armature OU that appears in it. Indexers and clients use the filter to skip quilts that don't concern them, so nobody has to download everything.

The gateway pays all Sui gas and Walrus storage, and renews storage as its policy says, so users never need SUI or WAL. A gateway may charge API compute units for access. We run a free public gateway with low rate limits. Live delivery goes through the gateway over WebSockets, and Walrus is the archive.

Each thread has one home gateway at a time, recorded on its Thread object. The home gateway accepts and orders the thread's new messages. Thread admins can move a thread to another gateway, and its history stays readable. The home gateway only governs publishing. It publishes every message it accepts on a public feed, and later which quilt each one landed in, so any gateway, indexer or client can serve or read a thread, live or sealed.

Attachments ride in the same quilt as their message, as extra patches. Every patch holds one typed, versioned record. Every choice between kinds of thing is a string name, never a BCS or Move enum, so new record types, message kinds and options can be added without breaking clients that don't know them yet.

Each quilt's manifest points back to the gateway's previous quilt and to the previous quilt holding each thread. The `GatewayCap` points at the newest quilt and the newest thread directory. That lets anyone with the thread key rebuild a thread in order from Sui and Walrus alone, with every gateway offline.

With 1,800-character messages and one year of retention, the on-chain cost is about $0.76 per million messages at volume. A quiet gateway pays a floor of about $4 to $5 a year, because it seals two quilts a day however few messages they hold (11).

### 1.1 Changes in v0.5

These fix conflicts and gaps found in a review of v0.4. None of them changes what the protocol is for.

- A thread's ID is a Sui derived object ID, which the creator can compute before the transaction. So `create` takes key version 0 in the same transaction, though a key's Seal identity needs the thread's ID (5.4, 6.1).
- `leave` no longer supplies the next key, which the person leaving would know. It marks the thread `rotation_due`, and the next sender rotates first. Gateways refuse messages with `stale_key` while a rotation is due, or while an OU thread's key is behind the OU's `encrypt_epoch` (5.4, 6.1, 7.2).
- Key versions live in a Table, so a thread can't fill up its object by rotating. A rotation names the version it creates, and the package checks the Seal identity of the new ciphertext (5.4, 6.1).
- Admins can be added and removed. They're always members, and a thread keeps at least one while it has members (6.1).
- Members are never deleted. Each entry keeps its membership periods, so a reader checks membership at a past time from the Thread object, without events, and a sponsor's deposits can't be collected as rebates (6.1, 7.4, 8.2).
- `announce` reads the Sui clock and refuses deletable blobs. `QuiltSealed` carries `announced_at_ms` and `package_version`. Readers check each sender at the message's effective time, which a gateway can't set more than 24 hours before the announcement, and `max_wait_ms` is at most 23 hours (5.5, 5.8, 6.2, 7.1).
- An old term closes 5 minutes after the next one starts, so a gateway a thread has left can't keep adding to it (5.5, 5.12).
- The `QuiltSealed` event is the record that counts, and readers and indexers compare each `quilt.meta` with it (5.8). What a reader without events can't check is listed in one place (5.11).
- Sealed history items carry `blob_id` and `tx_digest`, so a reader can find the announcement and read `announced_at_ms` from Sui itself. Quilt summaries carry the two new event fields (7.2, 8.2).
- Wallet signature schemes are named. v1 accepts keypair, extension and zkLogin wallets. A zkLogin signature is checked as Sui saw it in the epoch of the message's effective time, through a Sui GraphQL service that keeps history (5.2, ADR 0002).
- The `session` delegation names the package, so it can't be used on another network (5.2).
- A gateway proves its URL with a statement signed by its cap's owner (7.2, 8).
- A `msg_id` is unique per gateway, and a resend is answered before the clock check (5.1, 7.2, 8.1).
- An oversize bundle closes the quilt that's filling first when that quilt holds the same thread, so a thread's messages in a quilt are always one run of `seq` (5.6, 7.3).
- Every envelope version starts with `version`, `gateway` and `msg_id`, so a reader can check the position of an envelope it can't read (5.9).
- Messages are packed, many to a patch, and a quilt grows to 24 MiB. That cuts the cost at volume from about $9.50 to about $0.76 per million messages. Each message's place is its pack and its index in the pack, in `ThreadEntry.slots` (5.6, 11).
- Patch names start with a letter or digit, as Walrus asks: `p<index>` for packs, `m` and the message ID for chunks, `quilt.meta` and `quilt.dir.<bucket>` (5.1, 5.6).
- Sender-claimed OU tags are gone. Nothing read them, and they published the sender's OU memberships. A message adds up to 11 tags (5.7).
- `/v1/sponsor` takes session auth (7.2, 7.4).
- The registry lists the Seal key servers every SDK encrypts to: Mysten Labs' two open servers on testnet. Content is at most 64 KiB once decompressed, and a dictionary at most 1 MiB (5.3, 5.4).
- The renewal policy `forever` is withdrawn, since its cost grows every year without limit. `until` takes its date in a separate field, and `none` is the default (7.6).
- A gateway burns a quilt's Blob object once its storage has expired, and gets most of its SUI deposit back (7.3, 7.6).
- Light clients are a non-goal for v1 (3).
- A new thread scope, `members-ou`, lets one thread admit listed addresses and the boards of up to 8 OUs at once, with board membership checked live. Its data is in dynamic fields, so `Thread`'s layout doesn't change (6.1).
- The public gateway's limits bound what all addresses together can cost: a daily cap per address, a global budget, API keys for apps, and sponsorship only for addresses that pass a check (7.7).
- End-to-end tests run on Sui testnet with Walrus testnet, or on localnet with mock packages (12).

### 1.2 Changes in v0.4

These follow the decisions recorded in 14.2.

- The `Gateway` object, `ShardHead` and shards are gone. A gateway mints a `GatewayCap` with no permission needed. The cap holds its newest quilt and its newest directory, and announcing a quilt takes the cap (6.2). Endpoints are off chain, and clients enter a gateway's URL, defaulting to the public gateway (8).
- Each gateway has one quilt chain. The thread directory is split into buckets by thread ID, so a reader fetches one small patch instead of a whole directory (5.11).
- Home gateways publish a public feed of every message they accept, and of the quilt each one lands in once sealed. Any gateway can follow it and serve live reads. Feed subjects follow NATS subject syntax (7.2).
- One wallet prompt at login. A gateway accepts the Seal session key's wallet signature as a delegation (auth type `seal-session`, 5.2).
- Thread scopes carry their parameters as bytes, so new scopes, such as one based on delegated voting power, can be added in a package upgrade (6.1).
- Readers check that the sender was a member when the message was received (8.2).
- A message and its attachments together are at most 5 MB by default, and the public gateway's 5 MB daily quota counts both (5.10, 7.7).
- `reply_to` moved from the encrypted content to the signed envelope, so anyone can build a thread's reply structure. Content and attachments stay private (5.2, 5.3).
- The registry of dot-free names lives in the shared spec repo (5.9).
- Receipts and receipt keys are gone. The gateway stores each message's position and receive time next to its envelope, and announcing the quilt with its cap is what vouches for them. Until then, a message's position is provisional (5.5).

### 1.3 Changes in v0.3

- Gateways are the unit of operation. Each one registers a `Gateway` object on Sui with its receipt keys, endpoints and shard heads. All gateways share one Move package. (Replaced in v0.4 by `GatewayCap`.)
- Threads name their home gateway, which is the only one that publishes for them. Ordering is by `(term, seq)`, and a thread can move between gateways. Reads aren't tied to the home gateway (5.12).
- No enums anywhere. Record types, content kinds, auth methods, principals, filters, scopes, ciphers and compression are string names (5, 5.9). Names come from a registry, and third parties use reverse-DNS names without asking anyone (spec/registry.md).
- Every struct that may grow ends in an `ext` list, and `StoredMessage` keeps the envelope and receipt as opaque bytes, so a reader can order a message whose envelope version it doesn't know (5.5, 5.9). (Receipts were removed in v0.4.)
- `~meta` and `~dir` have a frozen prefix, so a reader always follows the quilt chain, even across new versions (5.9). (Renamed `quilt.meta` and `quilt.dir` in v0.5.)
- Envelopes name their gateway, which stops a sealed envelope being replayed to another gateway (5.2).
- The API is fully specified: JSON conventions, request authentication, error codes, WebSocket frames, compute-unit pricing and capability discovery (7.2, 7.7).
- Compression dictionaries are named by their Walrus blob ID and hash instead of a number (5.3).

### 1.4 Changes in v0.2

- Every patch is a typed `Record` with versioning rules (5.6, 5.9).
- Message content is typed by kind, with a length-prefixed body so unknown kinds can be skipped (5.3).
- Attachments are in v1, stored as chunk patches in the same quilt as their message (5.10).
- `~meta` links quilts into a chain per shard and per thread. A `ShardHead` object on Sui and a daily directory make threads rebuildable from data alone. (Shards were removed in v0.4.)

### 1.5 Terms

| Term | Meaning |
|---|---|
| Gateway | A service run by one operator: ingest API, message queue, public feed, live delivery, sealer and publisher, and optionally a transaction sponsor and an indexer. Identified by the object ID of its `GatewayCap` |
| `GatewayCap` | The gateway's only on-chain object. Minted by the gateway itself, with no permission needed. Holds the head of its quilt chain, and announcing a quilt requires it (6.2) |
| Relay server | Our Rust implementation of a gateway (7.9) |
| Public gateway | The gateway we operate. Free, with low rate limits. The SDK's default |
| Home gateway | The gateway that accepts and orders a thread's new messages. The last entry in `Thread.gateways`. It governs publishing only. Reads can go through any gateway (5.12) |
| Term | The index of a home gateway in `Thread.gateways`. Starts at 0 and goes up by one on each move |
| Effective time | The time a reader checks a sealed message's sender against: its `received_at_ms`, or 24 hours before its quilt was announced if that is later (5.5) |
| Feed | A home gateway's public stream of the messages it accepts and the quilts they land in (7.2) |
| Indexer | Anyone who follows `QuiltSealed` events and serves quilt catalogs and search. May be part of a gateway or run separately |
| Package | The one Move package every gateway and client uses (6) |
| Package publisher | Us. We publish the package and hold its upgrade multisig (6.3) |
| Name | A lowercase string that picks a type, kind or option, as defined in 5 |

### 1.6 What's normative

Sections 5, 6, 7.1, 7.2 and 8.2 are the protocol. A gateway, indexer or client that follows them interoperates with every other one. In those sections "must", "should" and "may" carry their RFC 2119 meanings. Everything else describes our reference implementation and deployment, and other implementations may differ. Names and numbers that other implementations depend on are listed in [registry.md](registry.md) and in Appendix B.

## 2. Background

### 2.1 Why batch messages into Walrus quilts

Storing a message directly in a Sui object locks about 7,600 MIST of storage deposit per byte, so a 1,800-character message costs about 0.0165 SUI, and at 2.5 million messages a day that's millions of dollars a year. Walrus is far cheaper per byte, but only in bulk.

Walrus bills by encoded size in 1 MiB units, and every blob carries about 61 MiB of fixed metadata however small it is. A single message stored as its own blob costs the 63-unit minimum. A quilt packs many small files, called patches, into one blob, and each patch can still be read on its own through its QuiltPatchId. A quilt holds at most 666 patches, so Voidwire Msg packs many messages into each patch. A 24 MiB quilt of about 18,000 messages bills 174 units, against 63 for an empty one, which spreads the fixed cost thin.

Sui costs become per quilt too. Registering and certifying a blob costs about 0.0022 SUI whatever it holds.

## 3. Goals and non-goals

Goals:

- Users send and read messages without holding SUI or WAL. Gateways pay for everything.
- Content is end-to-end encrypted, so no gateway can read it.
- Messages are signed by the sender's Sui address, so no gateway can forge or alter them.
- Messages stay on Walrus for a configurable retention period (one year by default) and can be read without trusting any gateway.
- Indexers and clients can find the quilts relevant to a thread, address or Armature OU without downloading all of them.
- A thread can be rebuilt in order from Sui and Walrus alone, and readers can tell when a message is missing.
- Messages can carry file attachments, stored in the same quilt as the message.
- Every format can grow new types, kinds and fields without breaking clients that don't know them yet.
- Cost falls with volume: about $5 a year for a quiet gateway, and under $1 per million messages from about 40,000 messages a day up to at least 2.5 million a day.
- Anyone can run a gateway, without asking anyone. All gateways share one Move package, one record format and one API, and a thread can move to another gateway without losing its history.
- The spec, registry, relay server, SDK and Move package are all public. Licensing is undecided (14.2).

Non-goals for v1:

- Editing or deleting messages. Walrus data lives until its storage expires. The content kinds for edits, redactions and reactions are reserved for phase 2 (5.3).
- Forwarding an attachment to another thread without uploading it again.
- Hiding metadata from the home gateway. It sees who sends to which thread and when.
- Hiding senders, threads or reply structure from the public. In v1 the sender, thread, timing and which message each one replies to are public, and the feed exposes them as soon as a message is accepted. Only content and attachments are private. Private threads are phase 2.
- More than one gateway publishing for a thread at the same time. A thread can move between gateways (5.12), but one gateway orders it at a time. Reading has no such limit.
- Payments in the protocol. A gateway that charges sets up billing on its own terms (7.7).
- A gateway registry. Nothing on chain lists gateways or their endpoints. Apps default to the public gateway and let users enter another URL.
- Gateway bonds or slashing (14.2).
- Light clients. A client that won't tell an indexer which threads it follows has to download every quilt's filter, up to about 70 MB a day at 2.5 million messages. v1 expects clients to use an indexer, which learns their interests (7.5).

## 4. Architecture

```mermaid
flowchart LR
  subgraph Client
    SDK[TS SDK]
  end
  subgraph GW[Gateway, e.g. the relay server]
    ING[Ingest API]
    Q[(Message queue)]
    FEED[Public feed]
    LIVE[Live delivery]
    SEAL[Sealer and publisher]
    SPON[Sponsor endpoint]
    IDX[Indexer]
  end
  SDK -- signed envelopes --> ING --> Q
  Q --> FEED
  FEED --> LIVE -- WebSocket push --> SDK
  FEED -- follow --> OGW[Other gateways and indexers]
  Q --> SEAL -- slivers --> W[(Walrus storage nodes)]
  SEAL -- register, certify, announce with GatewayCap --> SUI[(Sui, shared package)]
  SEAL -- msg_id to quilt --> FEED
  SDK -- thread transactions --> SPON -- sponsored --> SUI
  SDK -- read Thread objects and GatewayCaps --> SUI
  SUI -- checkpoints --> IDX
  SDK -- history, search --> IDX
  SDK -- patch reads --> AGG[Walrus aggregator]
  SDK -- key requests --> KS[Seal key servers]
  KS -. seal_approve .-> SUI
```

| Component | Role |
|---|---|
| Move package | One deployment shared by every gateway. `GatewayCap`, Thread objects (membership, key history, home gateway), Seal access policy, `QuiltSealed` event |
| Gateway | Ingest, durable queue, public feed, live delivery, quilt sealing, renewal, gas and WAL treasury, optional transaction sponsorship and indexer. Many can exist, run by different operators |
| Indexer | Follows `QuiltSealed` events and gateway feeds, and serves quilt catalogs and filter search. Optional, and never trusted with content |
| TS SDK | Keys, encryption, signing, thread management, sending with an outbox, live and history reads, reads straight from Walrus |
| Walrus | Stores quilts for the retention period |
| Seal | Releases thread keys to current members |
| Armature | Optional. OU-scoped threads use `ou::is_governance_member` for access |

The Thread object names the home gateway's ID (`Thread.gateways`), and only the holder of the `GatewayCap` with that ID can announce quilts for it (6.2). Nothing on chain says where a gateway is. The SDK publishes through a gateway URL: the public gateway by default, or one the user enters, and it checks that the URL's `/v1/info` reports the thread's home gateway ID, with a proof signed by the cap's owner, before it sends (7.2). It can read from any gateway, indexer or straight from Walrus. No gateway has to know about any other.

### 4.1 Message lifecycle

1. The SDK reads the thread's home gateway from the Thread object. It encrypts each attachment with a new file key and splits it into chunk records. It compresses the content with zstd, encrypts it with the thread key and signs the envelope, which names the gateway and lists the chunk digests, with a session key the user's wallet has authorized.
2. It posts the envelope and its chunks to the home gateway as one bundle and keeps a copy in a local outbox.
3. The gateway checks the signature and the chunk digests, that it is the thread's home gateway and that the sender is a member. It assigns the thread's term and a sequence number within that term, commits the bundle to its queue and returns that position.
4. The gateway publishes the message on its feed. It and any gateway following the feed push it to subscribed members over WebSocket. Attachments come from the home gateway until the quilt is sealed.
5. When the queue is full, or its oldest message has waited 12 hours, the sealer builds a quilt with each bundle kept together, and stores it on Walrus. It then registers and certifies the quilt on Sui and, in the same transaction, announces it with its `GatewayCap`, which emits `QuiltSealed` and moves the cap's head to the new quilt.
6. The gateway publishes where each message landed, its pack's QuiltPatchId and its slot, on its feed. The SDK drops the message from the outbox.
7. The quilt stays readable until its storage end epoch. The gateway renews it as its retention policy says (7.6).

A message moves through `queued` (client outbox), `accepted` (the gateway answered 202, position provisional), `sealed` (has a QuiltPatchId, position final) and finally `expired`.

## 5. Protocol

Every struct is BCS-encoded. Hashes are BLAKE2b-256 unless stated otherwise. Domain separators are ASCII strings starting with `voidwire-msg/v1/`, and `‖` means concatenation. `Address` is 32 bytes, and holds either a Sui address or a Sui object ID.

Three rules apply to every struct in this section:

- **No enums.** Wherever a value can be one of several kinds of thing, the struct holds a name string and the kind's data as length-prefixed bytes, for example `Auth { type: String, data: Vec<u8> }`. A reader that doesn't know the name can still skip the bytes and read the rest. BCS enums are never used, because adding a variant changes how every value after it decodes, and Move enums can't gain variants in a package upgrade.
- **Names.** A name is the string that picks a kind of thing: a record type, content kind, extension, auth type, principal type, filter type, cipher, compression method, thread scope or renewal policy. Names never identify a thread, channel, message or gateway; those are object IDs and random IDs (5.1). A name matches `[a-z0-9][a-z0-9._-]*` and is at most 64 bytes. Names without a dot are shared by every implementation, defined in this spec and listed in [registry.md](registry.md), for example `text` or `bloom`. Anyone else uses a reverse-DNS name, for example `com.example.poll`, and needs no permission. A name's meaning never changes once published.
- **Extensions.** Structs that may grow end with `ext: Vec<Extension>`. New optional fields go there, so they never need a new version (5.9).

```rust
struct Extension {
    name: String,                // a name, as above
    critical: bool,              // a reader that doesn't know `name` must not use the object
    data: Vec<u8>,
}
```

### 5.1 Identifiers

| Name | Form | Notes |
|---|---|---|
| `thread_id` | 32-byte Sui object ID | The Thread object |
| `gateway` | 32-byte Sui object ID | The gateway's `GatewayCap` (6.2) |
| `msg_id` | 16 random bytes | Chosen by the client. Unique per gateway: a resend reuses the ID so the gateway can dedupe, and the gateway refuses an ID another sender has used (7.2). Written as base64url, 22 characters, in JSON and URLs |
| Pack identifier | "p" ‖ decimal pack index | A pack patch's name, for example `p0`. Messages live in packs and have no patches of their own (5.6) |
| Slot | `(pack: u16, index: u16)` | Where a sealed message is in its quilt: its pack, and its index in the pack (5.6) |
| Chunk identifier | "m" ‖ base64url(`msg_id`) ‖ "." ‖ decimal chunk index | An attachment chunk's patch name, for example `mAbC...xyz.3`. Walrus asks that a quilt identifier start with a letter or digit, and base64url can start with `-` or `_`, hence the prefix |
| `chunk_digest` | 32 bytes | blake2b of the chunk's encoded `Record`, listed in the signed envelope |
| `blob_id` | 32 bytes | A quilt's Walrus blob ID |
| `term` | u32 | Index into `Thread.gateways` (5.12) |
| Position | `(term, seq)` | A message's place in its thread. Written `term.seq` in JSON, for example `0.41` |
| Directory bucket | u16 | `u16_le(blake2b(thread_id)[0..2]) % bucket_count`, using the `bucket_count` of the directory being read (5.11) |
| Tag | 32 bytes | A principal's entry in the Bloom filter (5.7) |

### 5.2 Envelope

```rust
struct Envelope {
    version: u16,                // 1
    gateway: Address,            // the thread's home gateway when the client signed
    msg_id: [u8; 16],
    thread_id: Address,
    sender: Address,
    created_at_ms: u64,
    reply_to: Option<[u8; 16]>,  // msg_id of the message this replies to, in the same thread. Public
    key_version: u32,
    cipher: String,              // "aes-256-gcm"
    compression: String,         // "none" or "zstd"
    dict: Option<DictRef>,       // zstd dictionary, if one was used
    chunks: Vec<ChunkInfo>,      // every attachment chunk, in order. Empty if none
    ext: Vec<Extension>,         // signed, plaintext header extensions
    nonce: Vec<u8>,              // 12 bytes for aes-256-gcm
    ciphertext: Vec<u8>,         // cipher output, 16-byte tag included for aes-256-gcm
    auth: Auth,
}

struct ChunkInfo {
    size: u32,                   // encoded Record size in bytes
    digest: [u8; 32],            // chunk_digest
}

struct DictRef {
    blob_id: [u8; 32],           // Walrus blob holding the dictionary
    digest: [u8; 32],            // blake2b of the dictionary bytes
}

struct Auth {
    type: String,                // "seal-session", "session" or "wallet"
    data: Vec<u8>,               // BCS of SessionAuth or WalletAuth
}

struct SessionAuth {             // auth types "seal-session" and "session"
    delegation: Vec<u8>,         // BCS of SealDelegation or Delegation, matching the auth type
    signature: Vec<u8>,          // in the delegation's session key scheme
}

struct SealDelegation {          // auth type "seal-session": the Seal session key, reused
    version: u16,                // 1
    sender: Address,
    package_id: Address,         // the package named in Seal's message, the shared package's original ID
    creation_time_ms: u64,
    ttl_min: u16,
    session_key_scheme: String,  // "ed25519"
    session_public_key: Vec<u8>,
    wallet_signature: Vec<u8>,   // Sui personal-message signature over Seal's session key message
}

struct WalletAuth {              // signed directly by the sender's wallet
    signature: Vec<u8>,          // Sui serialized signature
}

struct Delegation {
    version: u16,                // 1
    sender: Address,
    package_id: Address,         // the shared package's original ID, as in SealDelegation
    session_key_scheme: String,  // "ed25519"
    session_public_key: Vec<u8>,
    expires_at_ms: u64,
    wallet_signature: Vec<u8>,   // Sui personal-message signature over the delegation text
}
```

The signing digest is `blake2b("voidwire-msg/v1/envelope" ‖ BCS(envelope without auth))`. A session key signs the digest with its scheme. A wallet signs it as a Sui personal message.

Wallets prompt for every signature, so signing each message with the wallet isn't usable in practice. Instead the wallet signs one delegation when the app connects, and a session key signs messages after that.

Seal needs a session key too, authorized by its own wallet-signed message. So that login takes one prompt, the default auth type is `seal-session`: the SDK creates the Seal session key, the wallet signs Seal's message once, and the same key and signature serve both Seal and every gateway. The verifier rebuilds Seal's exact message from the `SealDelegation` fields, in the format of the Seal SDK version the registry pins, and checks the wallet signature over it. It must also check that `package_id` is the shared package, so a Seal session key made for another app's package can't be used here. The delegation expires at `creation_time_ms + ttl_min` minutes. Seal caps that TTL, at 30 minutes in current SDKs, so the SDK renews it with one prompt when it runs out, and that renews both at once.

In `@mysten/seal` 1.5.4 the message is `Accessing keys of package <package_id, 0x-hex> for <ttl_min> mins from <creation time as YYYY-MM-DD HH:MM:SS> UTC, session key <session_public_key, base64>`, with the creation time cut to whole seconds. The TTL is 1 to 30 minutes, and the SDK's `export()` returns the session key's secret, so the key can sign envelopes. If a session key is created with an MVR name, Seal's message names the package by that name instead of its ID, and a verifier can't rebuild it from these fields. So the SDK never sets one. M0 pins the Seal SDK version in the registry and adds test vectors for the message.

Auth type `session` is a longer-lived delegation, up to 7 days, that is ours alone. An app that wants fewer prompts over a long session can use it, at the cost of a second prompt whenever it needs Seal. The wallet signs a readable text message so users can see what they're approving. The spec fixes the exact template so any verifier can rebuild it from the `Delegation` fields:

```
Voidwire Msg session
Version: <version>
Address: <sender, 0x-hex>
Package: <package_id, 0x-hex>
Session key: <session_key_scheme>:<session_public_key, base64>
Expires: <expires_at_ms as ISO 8601 UTC>
```

The text names the package, and the verifier checks that it's the shared package, as for `seal-session`. The package's ID differs on every network, so a delegation signed on testnet is refused on mainnet.

A delegation isn't tied to one gateway. It authorizes a key, and anything that key signs names its own audience: an envelope names its gateway, and a request names its gateway and path (7.2).

`wallet_signature` and `WalletAuth.signature` are serialized Sui signatures, and the first byte says which scheme made them. Each scheme has a name in the registry. v1 accepts the schemes keypair, browser-extension and zkLogin wallets use, and multisig made of them. A keypair scheme's signature can be checked from the signature alone, at any time, so a reader can verify a message years after it was sent. A zkLogin signature can't (below).

| Scheme | Status |
|---|---|
| `ed25519`, `secp256k1`, `secp256r1`, `passkey` | v1 |
| `zklogin` | v1, checked as Sui saw it in the epoch of the time it's checked at (below) |
| `multisig` | v1, when every key in it is of a scheme above. One holding a `zklogin` signature or key is checked as `zklogin` is |

A zkLogin signature holds a short-lived ephemeral key's signature, a zero-knowledge proof that an OAuth provider's token binds that key to the address, and `max_epoch`, the last Sui epoch the ephemeral key may sign in. Checking it needs the provider key it names, which Sui holds in `AuthenticatorState` (`0x7`), and the epoch. Sui adds provider keys during an epoch, and drops stale ones only in the epoch's last transaction. So the rule names an epoch (ADR 0002):

- A zkLogin signature counts at time `t` if Sui would have accepted it in the epoch `E` that contains `t`: `E` is at most `max_epoch`, `max_epoch` is at most `E + 30`, the provider key it names was in Sui's key set at `E`'s reference checkpoint, and the ephemeral signature, the proof and the address check as Sui checks them.
- `E` contains `t` when `t` is at or after `E`'s start and before the next epoch's start, by Sui's own epoch timestamps. `E`'s reference checkpoint is its second-to-last checkpoint, or the latest checkpoint while `E` is the current epoch. A past epoch's last checkpoint ends with the end-of-epoch transaction, which has already dropped the keys Sui drops for `E + 1`.
- For a delegation or `wallet` auth on an envelope, a reader takes `t` to be the message's effective time (5.5). A gateway takes `t` to be now.
- A multisig that holds a zkLogin signature or key is checked the same way, even when the zkLogin key didn't sign, and the limits on `max_epoch` apply to each zkLogin member that signed.

A wallet login is a zkLogin signature without its ephemeral signature: the proof and its inputs, `max_epoch` and the ephemeral public key. Every signature a wallet makes until its user logs in again shares it, so readers check one per login and epoch (8.2).

A zkLogin delegation is good until the first of:

- its own expiry
- the end of its `max_epoch`
- the end of the epoch in which Sui drops the provider key it names, which nobody can predict

Neither delegation format changes, since `max_epoch` is inside the wallet signature.

A gateway checks a zkLogin delegation live, and keeps the answer until the estimated end of the epoch it was checked in: that epoch's start plus the epoch length, which is never later than Sui ends it. From then on it checks again on every use, reading the epoch in the same query, until the node reports the next epoch. An answer for the old epoch covers that one request only. It answers `expired` when a zkLogin delegation it accepted in an earlier epoch no longer checks, and `bad_signature` when it has no record of accepting it. It checks each `wallet`-auth message live.

A gateway that takes zkLogin lists `zklogin` in `accepts.wallet_schemes` (7.2). One that doesn't refuses a `zklogin` signature, or a multisig holding one, with `unsupported`, in envelopes and in requests. The SDK sends a zkLogin session only to gateways that list it.

Rules:

- The encoded envelope is at most 16 KiB in v1. Chunks are separate records and don't count toward it.
- Every envelope version starts with `version`, `gateway` and `msg_id` in this layout, so a reader can place an envelope whose version it doesn't know (5.9).
- The signature covers `gateway`, so a sealed envelope can't be replayed to a different gateway.
- The signature covers `chunks`, so the gateway can't swap, drop or add a chunk without the bundle failing to verify.
- `reply_to` is plaintext, so gateways, indexers and anyone reading the feed can build a thread's reply structure without the thread key. Nobody checks that it names a real message: a reader that can't find the target in the thread shows the message as a reply to a missing message. If more than one message in the thread has that `msg_id` (5.5), the target is the one at the earliest position.
- `created_at_ms` must be within 5 minutes of the gateway's clock.
- A `session` delegation lasts at most 7 days. A `seal-session` delegation lasts as long as Seal allows.
- The gateway rejects expired delegations. Readers check that the delegation hadn't expired at `created_at_ms`, or at the message's effective time (5.5).
- A gateway rejects an envelope with an unknown `version`, `cipher`, `compression`, `Auth.type`, wallet signature scheme or critical `ext` entry, with `unsupported` (7.2). It advertises what it accepts in `/v1/info`.

### 5.3 Content, compression and encryption

The plaintext is BCS of:

```rust
struct Content {
    kind: String,                // "text", or an app kind like "com.example.poll"
    version: u16,                // layout version of `data` for this kind
    data: Vec<u8>,               // BCS of the kind's struct
    ext: Vec<Extension>,
}

struct Text {                    // kind "text", version 1
    format: String,              // "plain" or "markdown"
    text: String,                // UTF-8
    attachments: Vec<AttachmentRef>,
    mentions: Vec<Principal>,
}

struct AttachmentRef {
    first_chunk: u16,            // index into envelope.chunks
    chunk_count: u16,
    name: String,
    mime: String,
    size: u64,                   // plaintext bytes
    plaintext_hash: [u8; 32],    // blake2b of the whole file
    key: Vec<u8>,                // file key for the envelope's cipher, 32 bytes for aes-256-gcm
    ext: Vec<Extension>,         // for example image dimensions or a thumbnail, later
}

struct Principal {
    type: String,                // "address" or "ou"
    id: Vec<u8>,                 // 32 bytes for both
}
```

| Kind | Version | Struct | Status |
|---|---|---|---|
| `text` | 1 | `Text` | v1 |
| `edit` | 1 | `Edit { target: [u8; 16], text: String, attachments: Vec<AttachmentRef> }` | Reserved, phase 2 |
| `redact` | 1 | `Redact { target: [u8; 16] }` | Reserved, phase 2. Hides a message but can't erase it |
| `reaction` | 1 | `Reaction { target: [u8; 16], emoji: String, add: bool }` | Reserved, phase 2 |
| `thread-meta` | 1 | `ThreadMeta { name: Option<String>, topic: Option<String> }` | Reserved, phase 2. Advisory only, membership stays on the Thread object |
| Reverse-DNS names | Any | App-specific | Never assigned by this spec |

`data` is length-prefixed, so a client that doesn't know a kind, or a kind's version, can still read the rest of `Content`. It shows the message as unsupported and keeps it in its place in the thread. A reader that meets a mention with an unknown `Principal.type` ignores that mention.

If zstd output is smaller than the input, the SDK sends the compressed bytes and sets `compression` to `"zstd"`. Otherwise it's `"none"`. On 1,800-character English text we measured about 2.1× without a dictionary and about 3× with a trained one. Quilts fill by bytes (5.6), so at volume compression roughly halves the Walrus bill as well as everyone's bandwidth.

The SDK encrypts with the envelope's `cipher`. For `aes-256-gcm` that's the thread key for `key_version` and a random 12-byte nonce. The AAD is BCS of the header fields, `version` through `ext`, which binds the plaintext header to the ciphertext.

Compression always runs on one message at a time. If two messages shared a compression context, the length of one could leak the content of the other.

The `Content`, once decrypted and decompressed, is at most 64 KiB in v1. The gateway can't see it, so the SDK enforces the limit when it sends, and a reader enforces it when it reads: it stops decompressing at 64 KiB and shows the message as unsupported. Without the limit, a 16 KiB envelope could expand to gigabytes on every reader's device.

Dictionaries are trained on public text only. Each one is stored on Walrus and named in the envelope by its blob ID and its blake2b digest. Anyone may publish one, and a reader checks the digest before using it. A dictionary has to be stored at least as long as the messages that use it, and a reader that can't fetch it can't read those messages. The registry lists dictionaries the SDK knows about, and gateways that renew storage should renew the dictionaries their quilts use. A dictionary is at most 1 MiB. A reader refuses a larger one, and unless the app opts in it fetches only dictionaries the registry lists, so a sender can't make every reader download a blob of their choosing.

### 5.4 Thread keys

Each thread has a list of 32-byte data keys (DEKs). The Thread object stores each one Seal-encrypted, indexed by `key_version`. The Seal identity for a key is `thread_id ‖ u32_le(key_version)`. Seal key servers release key shares only when the thread's `seal_approve` succeeds, which requires current membership (6.1).

The identity needs the thread's ID, and key version 0 has to be encrypted before `create` runs. So a thread's ID is a Sui derived object ID (`sui::derived_object`). It's derived from the package's shared `ThreadRegistry` and the key `ThreadKey { creator, nonce }`, where `creator` is the transaction's sender and `nonce` is a random u64 the creator picks. The SDK computes the ID first, with `derive_address` or the TS SDK's `deriveObjectID`, encrypts the first DEK to `thread_id ‖ u32_le(0)`, and calls `create` with it in one transaction. The registry refuses a key that has been claimed before, so no two threads share an ID. The key includes the sender, so nobody can claim an ID another creator has computed.

A DEK is encrypted to the Seal key servers and threshold the registry lists for the network. Every SDK encrypts to that list, so a thread made in one app opens in another. To decrypt, a client asks the servers named in the ciphertext, and it refuses a key version whose servers the registry has never listed. On testnet the list is Mysten Labs' two open key servers, with a threshold of 2. Mainnet's list is chosen before launch (13).

The SDK encrypts DEKs with Seal's `Hmac256Ctr` mode or its default AES-256-GCM mode, as Seal allows. The package checks only the ciphertext's header (6.1), which is the same in both.

An admin who removes a member supplies a new key version in the same transaction. A member who leaves can't supply the next key, because they'd know it. So `leave` marks the thread `rotation_due`, and the next member to send rotates first. Senders always use the latest version, and the gateway refuses messages while a rotation is due (7.2). Quilts are public, so a removed member who cached an old DEK can still decrypt the messages that used it. Rotation makes sure no message sent afterwards uses a key they had.

OU-scoped threads also rotate when the OU's `encrypt_epoch` advances. Armature bumps that epoch whenever board members are removed. Each key version records the OU epoch it was created under, and the SDK won't send under a version whose epoch is stale. Instead it rotates first, which any current member can do. The gateway makes the same check, and refuses a message under a stale key with `stale_key`.

A rotation names the key version it creates. If two members rotate at once, the second transaction aborts, and that member's SDK uses the key the first one made. The package also checks that the new ciphertext's Seal identity is this thread and that version, so nobody can store a key under an identity the members can't ask Seal for. It can't check that the ciphertext decrypts. An SDK that can't decrypt the latest key version rotates again and reports who made the bad one.

Keys belong to the thread, not the gateway, so moving a thread to another gateway doesn't rotate anything.

An app can give an OU a thread that others find without an indexer. A board member creates it as an `ou` thread with the nonce `u64_le(blake2b("voidwire-msg/v1/ou-thread" ‖ ou_id ‖ utf8(name))[0..8])`, where `name` tells the OU's threads apart, such as `social`. Anyone can then derive the candidate IDs from the OU's board, current and former members alike, and read them in one batch. Only a board member can call `create_ou`, so only the OU's own board can make a thread that passes this check. A reader keeps only `ou` threads whose `scope_data` is this OU, and takes the oldest if more than one board member made one. Each creator can claim a given nonce once, so each has at most one such thread per name.

### 5.5 Stored messages and positions

```rust
struct StoredMessage {
    envelope: Vec<u8>,           // the Envelope's exact BCS bytes, as the client sent them
    gateway: Address,            // the gateway that accepted it
    term: u32,                   // the thread's term when the gateway accepted it
    seq: u64,                    // per thread and term, assigned by the gateway, starts at 1
    received_at_ms: u64,
    ext: Vec<Extension>,
}
```

Each message is one `StoredMessage`, wrapped in a `Record` and held in a pack (5.6). The envelope is kept as bytes, so a reader can order a message by its position even when it doesn't know the envelope's version.

Nothing signs the fields after `envelope` on their own. They're the gateway's word, and what backs that word is where they end up: only the holder of the `GatewayCap` can announce a quilt under the gateway's ID (6.2), so a sealed quilt's positions are vouched for by its gateway on chain. A reader accepts a stored message's position only when all of these hold:

- The quilt holding it was announced by `gateway`: a `QuiltSealed` event from that gateway names its blob ID, or the quilt is on that gateway's chain, walked back from `GatewayCap.head` (5.6). When the reader has the event, the quilt's `quilt.meta` agrees with it (5.8).
- `gateway` equals `Thread.gateways[term].gateway`, and equals `envelope.gateway`.
- `msg_id` in the envelope matches the quilt's `ThreadEntry` for the thread, which lists it at this `seq`: `msg_ids[i]` is the message at `first_seq + i`, and it sits at `slots[i]` (5.6). When the reader knows the envelope's version, `thread_id` in the envelope matches the entry too.
- `received_at_ms` is within the quilt's `first_received_ms` and `last_received_ms`. When the reader can read the envelope, it is also within 5 minutes of `created_at_ms`.
- The term was still open: if the thread has a later term, the message's effective time is at most 5 minutes after that term's `started_at_ms` (5.12).

Before sealing, the feed and the gateway API serve the same `StoredMessage`. The sender's signature already makes the content authentic, but the position and `received_at_ms` are provisional until the quilt is announced. A reader shows such a message as accepted. If a relayed feed and the sealed quilt disagree, the quilt wins.

`received_at_ms` is the gateway's word, and two checks lean on it: whether the sender was a member, and whether their delegation was still valid. What ties it to the chain is the announcement. `announce` reads the Sui clock, aborts if the quilt's `last_received_ms` is later than the clock, and records the clock in `QuiltSealed.announced_at_ms` (5.8). A conforming gateway announces every message within 24 hours of receiving it (7.1). So a reader takes each sealed message's effective time to be the later of:

- its `received_at_ms`
- its quilt's `announced_at_ms` minus 24 hours

For a gateway that seals on time, the effective time is `received_at_ms`. A gateway can't date a message after its announcement, or more than 24 hours before it. Readers check membership, delegation expiry and whether the term was open at the effective time, never at the bare `received_at_ms`. A quilt announced late moves its messages' effective times forward, and a message whose delegation had expired by then shows as unverified. That's the gateway failing its sealing duty, and the SDK reports it.

A message that isn't sealed yet has no announcement, so its effective time is its `received_at_ms`, provisional like its position.

A gateway's announcements form one chain (6.2). Two different messages at the same `(thread, term, seq)` in that chain are proof, on chain, that the gateway equivocated, and the SDK reports it.

A thread can hold the same `(sender, msg_id)` at two positions in different terms, when a sender resubmits to a new gateway a message the old one seals after all (5.12). A reader keeps the one at the earliest position and hides the other. Within one gateway a `msg_id` never repeats (7.2).

A gateway can accept a message and never seal it, and the sender holds no signed proof of acceptance. The SDK notices when a message isn't sealed within the gateway's `max_wait_ms` plus a grace period, resubmits it and reports the gateway (8.1). With no bonds (14.2), the remedy is reputation and moving the thread.

A typical stored message is about 1.4 KB with compression and about 2.4 KB without. That's about 160 bytes of header, 290 bytes of session auth, 55 bytes of position and 20 bytes of record framing, plus the ciphertext. A zkLogin sender's session auth is about 1.2 KB, since the delegation carries a zkLogin signature of about 970 bytes, so their typical stored message is about 2.3 KB (5.2). Messages are packed, so what a message costs is its bytes (5.6, 11). Each attachment adds about 36 bytes per chunk to the envelope and about 190 bytes to the content, plus the chunks themselves.

A thread is ordered by `(term, seq)`. `seq` is contiguous within a term, so a reader who sees 0.41 and 0.43 knows 0.42 exists and is missing.

### 5.6 Quilt layout

Every patch holds one BCS-encoded `Record`, with no patch tags. Tags would grow the quilt index, and the index is capped at 10 columns.

```rust
struct Record {
    magic: u16,                  // 0x534d, "SM"
    format: u8,                  // framing format, 1. Changes only if Record itself changes
    type: String,                // record type name
    version: u16,                // layout version of `data` for this type
    data: Vec<u8>,               // BCS of the type's struct
}
```

| Type | Version | Struct | Patch name |
|---|---|---|---|
| `pack` | 1 | `MessagePack`, below | `p` ‖ decimal pack index, for example `p0` |
| `message` | 1 | `StoredMessage` (5.5) | None. Each message is a record inside a pack |
| `chunk` | 1 | `AttachmentChunk` (5.10) | `m` ‖ base64url(`msg_id`) ‖ `.` ‖ index |
| `meta` | 1 | `QuiltMeta`, one per quilt | `quilt.meta` |
| `dir` | 1 | `Directory` (5.11), one per bucket | `quilt.dir.` ‖ decimal bucket, for example `quilt.dir.0` |

Walrus asks that a quilt identifier start with a letter or digit. Pack names start with `p`, chunk names with `m` and the two special names with `quilt.`, so no two kinds collide.

On mainnet the QuiltV1 grid is 334 rows by 667 columns. A column is 334 × the symbol size bytes wide, every column in a quilt has the same width, each patch takes whole columns, a quilt holds at most 666 patches, and the index takes at most 10 columns. The sealer plans quilts with the same column math as walrus-core.

```rust
struct MessagePack {             // type "pack", version 1, patch p<index>
    messages: Vec<Vec<u8>>,      // each an encoded `message` Record, in the order the gateway accepted them
}
```

Messages are packed. With one message per patch, the 666-patch limit would cap a quilt near 650 messages whatever their size, and leave most of each column empty. Instead the sealer puts messages into packs in the order the gateway accepted them. A pack holds as many whole message records as fit in one column or 16 KiB, whichever is larger. A record too big for that gets a pack of its own. Packs are numbered from 0. A message's slot is its pack and its index in the pack, and `ThreadEntry.slots` records it. Each message keeps its own `Record`, so type and version are still per message, and a reader skips one it doesn't know without losing the rest of the pack.

Reading one message means fetching its pack: a few KB in a small quilt, and up to about 40 KB in a full one. Fetching a page of a busy thread's history often takes fewer requests than before, because consecutive messages share packs.

The symbol size isn't fixed. Once the sealer has frozen a quilt's bundles, it picks the smallest symbol size at which every pack, chunk, `quilt.meta`, directory bucket and the index fit the grid, packing at that size. Packs widen with the columns, so a quilt bills for what it holds and little more: 63 units for a few messages, 71 for about 1,250 and 174 for a full quilt of about 18,000 (11).

A bundle is a message and all of its chunks, and it always lands in one quilt. Chunks are patches of their own, never packed. A quilt is full when the next bundle would take its bundles past `max_quilt_bytes`, 24 MiB by default, or its filter past 50,000 distinct tags (5.7). That bundle starts the next quilt. The byte and tag limits don't promise that a quilt fits the grid, since many small attachment chunks can pass 666 patches. So when the sealer freezes a quilt it plans it for real, and if it doesn't fit, it seals the longest run of bundles, in accepted order, that does. The rest start the next quilt.

The sealer takes bundles in the order the gateway accepted them. So a thread's messages in one quilt are always one unbroken run of `seq`, and the run carries on from the thread's previous quilt. A bundle bigger than `max_quilt_bytes` on its own, which only a gateway with a `max_bundle_bytes` that large allows, is sealed in a quilt of its own straight away. If the quilt that's filling already holds messages from the bundle's thread, the sealer closes that quilt first, so the run stays in order. Otherwise the filling quilt stays open (7.3).

```rust
struct QuiltMeta {               // type "meta", version 1
    // Link prefix: the same layout in every version (5.9)
    gateway: Address,
    quilt_seq: u64,              // per gateway, starts at 1
    prev_blob_id: Option<[u8; 32]>, // this gateway's previous quilt
    first_received_ms: u64,
    last_received_ms: u64,
    message_count: u32,
    threads: Vec<ThreadEntry>,
    // End of link prefix
    filter: Filter,
    ext: Vec<Extension>,
}

struct ThreadEntry {
    thread_id: Address,
    prev_blob_id: Option<[u8; 32]>, // previous quilt from this gateway that holds this thread
    term: u32,
    first_seq: u64,
    last_seq: u64,
    msg_ids: Vec<[u8; 16]>,     // this thread's messages in this quilt: msg_ids[i] is at first_seq + i
    slots: Vec<Slot>,            // slots[i] is where msg_ids[i] is
    ext: Vec<Extension>,
}

struct Slot {
    pack: u16,                   // the pack, patch p<pack>
    index: u16,                  // the message's index in MessagePack.messages
}

struct Filter {
    type: String,                // "bloom"
    data: Vec<u8>,               // BCS of the filter type's struct
}

struct BloomFilter {             // filter type "bloom"
    k: u8,                       // number of hash functions
    salt: [u8; 16],              // random per quilt
    bits: Vec<u8>,
}
```

A quilt holds messages from a single term of each thread. When a thread moves gateways, the old gateway's quilts end the old term and the new gateway's quilts start the new one (5.12).

Because each `quilt.meta` names the blob before it, a gateway's quilts form one hash-linked chain. A blob ID commits to the quilt's content, so nobody can change an earlier quilt or reorder the chain without changing every blob ID after it. The newest link is on Sui in `GatewayCap.head` (6.2).

A full quilt of about 18,000 messages across 4,500 threads has a `quilt.meta` of about 820 KiB: about 20 bytes a message and 95 bytes a thread in thread entries, and up to 102 KiB of filter.

### 5.7 Relevance filter

Each message adds up to 11 principals to its quilt's filter. The gateway derives every tag itself from the Thread object and the verified envelope, so a sender can't pollute the filter.

| Class | Principals for each message | Tag |
|---|---|---|
| Thread | The message's thread | `blake2b("voidwire-msg/v1/tag/thread" ‖ thread_id)` |
| Address | Every member if a `members` thread has 9 or fewer, otherwise just the sender. An `ou` thread keeps no member list, so just the sender. A `members-ou` thread: the sender, plus every address member if its address members and attached OUs number 9 or fewer together | `blake2b("voidwire-msg/v1/tag/address" ‖ address)` |
| OU | The thread's OU, if the thread is OU-scoped. Every attached OU, if the thread is `members-ou` | `blake2b("voidwire-msg/v1/tag/ou" ‖ ou_id)` |

The gateway builds a `bloom` filter like this:

- It inserts each distinct tag once. Call the number of distinct tags n.
- The filter has m = 16.7 × n bits, rounded up to a whole byte, and k = 12. That gives about a 1% chance that a reader testing 30 tags gets a false positive on any given quilt.
- For each tag it computes h = blake2b(salt ‖ tag). It reads h1 as a u64 from bytes 0 to 8 and h2 as a u64 from bytes 8 to 16, with the low bit set. Bit positions are (h1 + i × h2) mod m for i from 0 to k − 1.
- A quilt closes before its filter passes 50,000 distinct tags (5.6), which keeps the filter under about 102 KiB, inside what the announcing transaction can carry (5.8). Real quilts repeat threads and senders, so most stay well under it. If every message brought 11 new tags, a quilt would close at about 4,500 messages.

New filter types, such as binary fuse filters, which are about 15% smaller, get new names. A reader that meets a filter type it doesn't know treats the quilt as a possible match.

New principal types get their own tag class. The registry gives each one a domain separator `voidwire-msg/v1/tag/<type>` and the layout of its ID, so existing tags never change.

v1 tags are plain hashes, so anyone can test whether a given thread, address or OU appears in a quilt. Private threads in phase 2 switch to keyed tags.

### 5.8 QuiltSealed event

The gateway emits this event by calling `gateway::announce` with its `GatewayCap`, in the same PTB as `system::certify_blob`. The same call moves the cap's head to the new quilt (6.2).

```move
public struct QuiltSealed has copy, drop {
    gateway: ID,                 // the GatewayCap's ID
    package_version: u64,        // the package version whose `announce` ran (6.3)
    blob_id: u256,
    blob_object_id: ID,
    end_epoch: u32,
    announced_at_ms: u64,        // the Sui clock when `announce` ran
    quilt_seq: u64,
    prev_blob_id: Option<u256>,
    dir_buckets: u16,            // number of quilt.dir patches in this quilt, 0 if none
    meta_version: u16,
    first_received_ms: u64,
    last_received_ms: u64,
    message_count: u32,
    filter_type: String,
    filter: vector<u8>,          // BCS of the filter type's struct, as in Filter.data
    ext: vector<u8>,             // BCS of Vec<Extension>, empty in v1
}
```

`announce` takes `&Blob` and reads the blob ID, end epoch and certified epoch from it. It aborts if the blob isn't certified, so an event can't point at a blob that was never stored. It aborts if the blob is deletable, because its owner could then delete the quilt before its end epoch. It takes `gateway` from the cap's ID, so the event can't name a different gateway.

`announce` also reads the Sui clock. It aborts if `last_received_ms` is later than the clock or earlier than `first_received_ms`, and it records the clock in `announced_at_ms`. That's what ties a quilt's times to the chain, and readers build each message's effective time on it (5.5).

The event is the gateway's announcement, and it's the record that counts. `announce` can't read the quilt, so nothing on chain checks that `quilt.meta` says the same thing. A reader or indexer that has both compares `gateway`, `quilt_seq`, `prev_blob_id`, `first_received_ms`, `last_received_ms` and `message_count`. If any differ, it rejects the quilt and reports the gateway. The event and the patch together prove the gateway misbehaved.

A pure argument is capped at 16,384 bytes, so the filter goes in as up to 7 chunks. The PTB combines them with MakeMoveVec and the Move function concatenates them. A transaction is capped at 131,072 bytes, which leaves room for about 114 KB of filter, or roughly 55,000 tags.

Events don't add storage cost. On localnet, an event of up to 16 KB cost the 1,000-unit minimum, which is 0.0001 SUI at mainnet's reference gas price. A 112 KB event cost 2,260 units. M0 should re-check these numbers on testnet.

Anyone can mint a `GatewayCap` and announce quilts with it, so an event proves only that its gateway stored the quilt. Readers count a gateway's quilts for a thread only in the terms the Thread object names that gateway (5.5). Indexers may still keep an allowlist of gateways they index.

Events aren't part of live object state, and reading old ones takes an indexer or archive. The same data, apart from `announced_at_ms`, is in each quilt's `quilt.meta` patch, `GatewayCap.head` points at the newest quilt, and the gateway's sealer address owns Blob objects for all of its quilts. So the full index can be rebuilt from chain state and Walrus alone, within the limits listed in 5.11. A reader that wants to check one old announcement without walking the chain takes its transaction digest from an indexer and reads that transaction from a full node or archive that still has it.

### 5.9 Versioning

Every format here has to change over time without stranding old clients, old data or other people's gateways. These rules apply to every struct in sections 5 and 6.

Choices are names, not enums:

- Record types, content kinds, extensions, auth methods, principal types, filter types, ciphers, compression methods and thread scopes are all strings. New ones are added by publishing a new name. Nothing is ever renumbered.
- Every value chosen by a name is followed by length-prefixed bytes, so a reader that doesn't know the name skips exactly that value and keeps reading.

Versions are per object:

| Object | Where its version lives | A reader that doesn't know it |
|---|---|---|
| `Record` framing | `Record.format` | Skips the patch. This is expected never to change |
| Record body | `Record.version`, per type | Skips the record, except `meta` and `dir`, which it reads up to the end of their link prefix. A message record it doesn't know, inside a pack it does, is shown as unsupported in its place |
| `Envelope` | `Envelope.version`, the first field of its frozen prefix | Shows the message as unsupported, in its place, using its stored position and the prefix |
| `Delegation`, `SealDelegation` | Their `version` fields. `Delegation`'s is also in the signed text | Treats the message as unverifiable |
| Content kind | `Content.version`, per kind | Shows the message as unsupported, in its place |
| Request auth | `RequestAuth.version` (7.2) | Gateway answers `unsupported` |
| URL proof | `UrlProof.version` (7.2) | Doesn't publish to that URL |
| Move objects and events | Not versioned per object. See 6.3 | |

When to bump a version:

- Optional new fields go in `ext`, with `critical` false. No version change.
- A new field that a reader must understand to use the object correctly goes in `ext` with `critical` true. A reader that doesn't know it treats the object as unsupported, as in the table above. No version change.
- A version goes up only when the existing fields change layout or meaning.

Frozen prefixes keep the chain walkable:

- In every version of `meta`, the fields from `gateway` through `threads` keep the v1 layout, and so does `ThreadEntry`. A new version may only change what comes after `threads`. A reader that doesn't know the version decodes the prefix and keeps following both the gateway chain and the thread chain.
- In every version of `dir`, the fields from `gateway` through `threads` keep the v1 layout, and so does `DirectoryEntry`.
- In every version of `Envelope`, the first three fields are `version`, `gateway` and `msg_id`, in the v1 layout. A reader that doesn't know the version decodes just those, and runs the position checks in 5.5 with them. It takes the thread from the quilt's `ThreadEntry`.

Bytes are kept as produced:

- Signed and encrypted bytes are stored exactly as produced. `StoredMessage` holds the envelope as raw bytes. Readers verify those bytes and never re-encode before checking a signature or digest, so a newer BCS library can't break old messages.

Where names are kept:

- [registry.md](registry.md) lists every name without a dot, with its layout and the version that introduced it, and every frozen identifier. It lives in the shared spec repo, which will be public, and a new dot-free name is added by a pull request there that the repo's maintainers approve. Reverse-DNS names need no registration, and the registry may list well-known ones for discovery.
- Test vectors for each name and version live in `spec/vectors/`.

Private threads in phase 2 will need an envelope that hides `thread_id`, `sender` and `reply_to`. That's envelope version 2 under the same `message` record type. v1 readers show those messages as unsupported, and still order them by their stored position.

### 5.10 Attachments

An attachment is a file split into chunks. Each chunk is its own patch in the same quilt as the message that carries it.

```rust
struct AttachmentChunk {         // type "chunk", version 1
    msg_id: [u8; 16],
    index: u16,                  // position in envelope.chunks
    nonce: Vec<u8>,
    ciphertext: Vec<u8>,         // the envelope's cipher with the file key
}
```

The SDK sends an attachment like this:

1. It picks a random file key and hashes the plaintext file.
2. It splits the file into chunks of `chunk_bytes` (default 4 MiB) and encrypts each one with the file key, using the envelope's cipher. The AAD is `"voidwire-msg/v1/chunk" ‖ msg_id ‖ u16_le(index)`, so a chunk can't be moved to another message or position.
3. It encodes each chunk as a `Record`, hashes it to get its `chunk_digest` and lists the digests in `envelope.chunks`.
4. It puts the file key, name, MIME type, size, plaintext hash and chunk range in an `AttachmentRef` inside the encrypted content.

The file key sits inside the message's ciphertext, so only thread members can read the file. The gateway sees the number and sizes of chunks, but not names, types or content. Giving each file its own key also means a future forwarding feature can share one file without sharing the thread key.

When the gateway receives a bundle, it checks that every chunk's digest matches the signed `envelope.chunks` before it accepts the bundle. A reader checks the same digests after fetching, and checks the plaintext hash after decrypting.

Chunking doesn't change how many columns a file takes. It exists so clients can fetch and resume large files in parallel pieces, and so the gateway never holds a huge single upload in memory.

A whole bundle, the envelope plus every chunk, is at most `max_bundle_bytes`, advertised by each gateway. Our default is 5 MB, so a message and all its attachments fit in 5 MB together, and a file is at most two chunks. Bundle bytes count toward the byte quotas in 7.7.

### 5.11 Rebuilding a thread

Normally a reader never needs this section. The home gateway's feed publishes where every message lands, its pack's QuiltPatchId and its slot, as it's sealed, and indexers keep those mappings (7.2). This section is how a thread member rebuilds a thread's full history, in order, from Sui and Walrus alone, when no gateway or indexer is available. Nothing in it depends on any gateway's database or on an event archive, though a few checks are weaker without events, as listed at the end of this section. The reader needs the Thread object, for keys, membership and gateway history, the `GatewayCap` for each term, and the quilts.

Each quilt's `quilt.meta` holds a `ThreadEntry` for every thread it contains, and that entry points at the previous quilt from the same gateway holding the same thread. Following those pointers visits only quilts that hold the thread.

Once a day each gateway also writes a directory of where every thread it serves last appeared, so a reader doesn't have to walk the whole chain to find a thread that's been quiet for months. The directory is split into `bucket_count` patches by thread ID (5.1), all in one quilt. A reader fetches only the one bucket that holds its thread. A small gateway uses one bucket. A large one picks enough buckets to keep each patch small, for example 64 buckets for a million threads gives patches of about 1.1 MB.

```rust
struct Directory {               // type "dir", version 1, patch quilt.dir.<bucket>
    // Link prefix: the same layout in every version (5.9)
    gateway: Address,
    bucket: u16,
    bucket_count: u16,
    as_of_quilt_seq: u64,        // covers quilts up to and including this one
    prev_directory: Option<[u8; 32]>, // blob ID of the quilt holding the previous directory
    threads: Vec<DirectoryEntry>,
    // End of link prefix
    ext: Vec<Extension>,
}

struct DirectoryEntry {
    thread_id: Address,
    last_blob_id: [u8; 32],
    last_quilt_seq: u64,
    term: u32,
    last_seq: u64,
    ext: Vec<Extension>,
}
```

The directory goes through the sealer as one bundle of all its buckets. It rides in the next quilt like any bundle, 12,500 threads coming to about 900 KB, and only a directory bigger than `max_quilt_bytes` gets a quilt of its own. `announce` records which quilt holds it, and its bucket count, in `GatewayCap.directory` and `GatewayCap.dir_buckets`. A gateway can change its bucket count at any directory, and readers always use the count recorded with the directory they read.

To rebuild a thread:

1. Read the Thread object. `gateways` lists each term's gateway, newest last.
2. For the newest term, read that gateway's `GatewayCap`. It gives the newest quilt, the newest directory and its bucket count.
3. Walk back from the newest quilt through `prev_blob_id` until you reach the directory's `as_of_quilt_seq`. That covers at most about a day. Each quilt's thread entries say whether it holds the thread.
4. If the walk didn't find the thread, read the thread's bucket of the directory, `quilt.dir.<bucket>`, to get the last quilt that holds it.
5. From there, follow `ThreadEntry.prev_blob_id` backward. Collect `msg_ids` and `slots` until the pointer is empty, or the next quilt has expired.
6. Repeat steps 2 to 5 for each earlier term, with that term's gateway.
7. Fetch each pack that holds the thread's messages, and any chunk patches the reader wants, by QuiltPatchId, and take each message from its slot. Verify each message as in 8.2, and check that `thread_id` matches.
8. Order the messages by `(term, seq)`. A gap in `seq` within a term is a message that's missing, either still unsealed or dropped by the gateway.

A gateway writes `quilt.meta` and the directory, so it could leave things out of them. It can't forge or change messages, since each one is signed by its sender. The `seq` check catches omissions, because the last `seq` in the directory and on the feed show what should be there, and a sender whose message never seals resubmits it.

History only reaches back as far as the quilts that haven't expired. When the walk reaches an expired quilt, that term's history ends there. A shut-down gateway's quilts stay readable until they expire, and longer if their Blobs are handed on and renewed (7.6).

A reader working from Sui and Walrus alone has no `QuiltSealed` events. It can still rebuild and verify a thread, but two checks are weaker:

- It can't compare a `quilt.meta` with its announcement (5.8). It checks the head against the cap, and takes each earlier link from `prev_blob_id`, which is the gateway's word.
- It has no `announced_at_ms`. For the effective time (5.5) it uses the start of the Walrus epoch in the `certified_epoch` of the quilt's Blob object instead. That's never later than the announcement, so it's a looser floor, by up to one Walrus epoch.

A zkLogin sender also needs a source of Sui's history for the message's epoch (5.2). A reader with none shows those messages as unverified.

Membership needs no events on a `members` thread, because the Thread object keeps every member's periods (6.1). On an `ou` thread it needs the OU's events once the sender has left the board.

### 5.12 Home gateways and terms

Each thread has exactly one home gateway at a time. That gateway is the only one that accepts messages for the thread, and it alone assigns `seq`. Having one sequencer is what keeps `seq` contiguous, so readers can tell when a message is missing.

The home gateway governs publishing only: accepting a message, assigning its `seq` and sealing it. Reading isn't tied to it:

- The home gateway publishes every message it accepts on its public feed, and where each one lands once it's sealed (7.2). Any gateway or indexer may follow the feed and serve any thread, unsealed messages included. Only members can decrypt it.
- A client can also read straight from Walrus with no gateway at all (5.11).
- Readers check which gateway accepted and announced a message (5.5), never which one served it.

`Thread.gateways` is the thread's gateway history. The last entry is the home gateway, and its index is the current term. The thread's creator picks the first gateway. The SDK defaults to the gateway at the URL it's configured with, which is the public gateway unless the user entered another.

A thread names a gateway by ID, and nothing on chain checks that the ID belongs to a `GatewayCap` when the thread is created. A thread that names an ID nobody holds a cap for can't publish, and its admins move it. The gateway claims the thread by accepting its messages and announcing quilts with the cap whose ID the thread names.

A gateway must:

- reject an envelope whose `gateway` isn't itself, with `wrong_gateway`
- reject messages for a thread whose home gateway isn't itself, with `wrong_gateway`, and include the current home gateway's ID in the error, and its URL if it knows one
- start `seq` at 1 in each term it serves, and keep it contiguous

Moving a thread:

1. An admin, or a governance member for an OU-scoped thread, calls `thread::set_gateway` (6.1). That appends a new term and emits `GatewayChanged`.
2. The old gateway stops accepting the thread when it sees the event. It still seals everything it has already accepted, in the old term. The old term closes 5 minutes after the new term's `started_at_ms`. A message the old gateway accepts inside those 5 minutes keeps the old term, and sorts before every message of the new term. One whose effective time (5.5) is later doesn't count, and readers ignore it.
3. The SDK sees the change through the Thread object or the old gateway's `wrong_gateway` error. It needs a URL for the new gateway: one it already knows, the one in the error, or one the user enters. It re-signs any outbox message the old gateway hasn't accepted, naming the new gateway and keeping the same `msg_id`, and sends it there. A message the old gateway accepted is re-sent only if it isn't sealed in time (8.1), or if the old gateway took it after the old term closed.
4. The new gateway starts at seq 1 in the new term.

Gateway status isn't on chain, so moving away from a gateway that shut down is up to the thread's admins, as for any other move. No gateway can hold a thread hostage, since history lives on Walrus and the keys live on Sui. Apps should make both people admins of a direct message, so either can move it. The price is that either can also remove the other (6.1).

The last `seq` of an old term isn't recorded on chain. A reader learns it from the old gateway's feed, its last `ThreadEntry` or its directory. The term does close at a known time, though, and an effective time is never more than 24 hours before the announcement. So a quilt announced more than 24 hours and 5 minutes after the next term started can't add to the old one. A sender whose accepted message never seals in the old term resubmits it to the new gateway. If the old gateway seals it after all, the thread holds it twice, and readers keep the earlier one (5.5).

## 6. Move package

There is one package, published once and shared by every gateway and client. Its modules are `gateway`, `thread` and `version`. Thread objects, `GatewayCap`s, Seal key identities and the `QuiltSealed` event type all depend on the package, so a thread works with every gateway only because they all use this one.

The package holds as little about gateways as it can: a `GatewayCap` per gateway, and the gateway's ID in each thread's history. There is no registry, status or endpoint on chain.

The package uses no enums. Every choice is a `String` checked against the names the current package version allows, as in 5.9.

Anyone can publish a package with a module named `thread` and a struct named `Thread`, or an event named `QuiltSealed`. So gateways, indexers and readers must match every object and event type by its full type, package ID included, and never by module and struct name alone. Sui gives a type the ID of the package version that first defined it. For the types in the first release, such as `Thread`, `GatewayCap`, `ThreadRegistry`, `QuiltSealed` and the thread events, that's the shared package's original ID. A type added by a later upgrade carries the ID of the version that added it, and the registry lists it. The same goes for other packages' types: an OU is checked against Armature's ID for its `OU` type, and a Blob against Walrus's ID for `Blob`. A `QuiltSealed` event from any other package is ignored, so nobody can fake an announcement.

### 6.1 thread

```move
public struct ThreadRegistry has key {
    id: UID,                     // one shared object, made when the package is published. Parent of every Thread's ID
    version: u64,                // package version gate (6.3). `create` and `create_ou` abort unless it's current
}

public struct ThreadKey has copy, drop, store {
    creator: address,            // the transaction's sender
    nonce: u64,                  // random, picked by the creator
}

public struct Thread has key {
    id: UID,                     // derived from the ThreadRegistry and a ThreadKey (5.4)
    inner: Versioned,            // sui::versioned. The body: ThreadV1 at body version 1 (6.3)
}

public struct ThreadV1 has store {
    version: u64,                // package version gate (6.3)
    creator: address,
    scope: String,               // "members" or "ou"
    scope_data: vector<u8>,      // BCS of the scope's parameters. Empty for "members", the OU's ID for "ou"
    admins: VecSet<address>,     // always members. Empty for "ou"
    members: Table<address, MemberInfo>, // everyone who has ever been a member. Entries are never deleted
    member_count: u64,           // current members
    keys: Table<u32, KeyVersion>, // one entry per key version, so the object stays small however often it rotates
    key_count: u32,              // the next key version. At least 1, since create adds version 0
    rotation_due: bool,          // set when a member leaves, cleared by the next rotation
    gateways: vector<GatewayTerm>, // home gateway history. The last entry is current, its index is the term
    created_at_ms: u64,
}

public struct MemberInfo has store {
    periods: vector<MemberPeriod>, // every stretch of membership, oldest first
    added_by: address,           // who added them most recently
}

public struct MemberPeriod has store, copy, drop {
    added_at_ms: u64,
    removed_at_ms: Option<u64>,  // none while they're still a member
}

public struct KeyVersion has store {
    encrypted_key: vector<u8>,   // Seal ciphertext of the DEK
    created_at_ms: u64,
    created_by: address,
    ou_epoch: Option<u64>,       // OU encrypt_epoch when created, OU scope only
}

public struct GatewayTerm has store, copy, drop {
    gateway: ID,                 // a GatewayCap's ID
    started_at_ms: u64,
}
```

A Thread is a shell around a versioned body (ADR 0003), so its fields can change after the freeze without a new package (6.3). A reader fetches the Thread, then the body: a dynamic field of `inner`'s UID, named by `inner.version` as a `u64`. Dynamic fields keyed by registry names, such as `thread.ous`, stay on the Thread's own UID, so a reader finds them from the thread's ID.

| Function | Caller | Effect |
|---|---|---|
| `create(registry, nonce, admins, members, encrypted_key, gateway, clock)` | Anyone | Creates and shares a `members` Thread, with the ID derived from `ThreadKey { sender, nonce }`, key version 0 and term 0 at `gateway` (5.4). Aborts if that key was claimed before, if there's no admin or an admin who isn't a member, or if the key's Seal identity isn't `thread_id ‖ u32_le(0)` |
| `create_ou(registry, nonce, ou, encrypted_key, gateway, clock)` | OU governance member | The same for an `ou` Thread, with no admins or members, and records the OU's current `encrypt_epoch` on key version 0 |
| `add_members(thread, addresses)` | Admin | Adds members without rotating. Someone who was a member before gets a new period |
| `remove_members(thread, addresses, expected_version, new_encrypted_key)` | Admin | Closes those members' periods and rotates in one call. Aborts if the caller is one of them, since they'd know the new key. They use `leave` |
| `leave(thread)` | Member | Closes the caller's period and sets `rotation_due`. Aborts if the caller is the last admin and other members remain |
| `add_admins(thread, addresses)` | Admin | Makes members admins |
| `remove_admins(thread, addresses)` | Admin | Takes the admin role away. Aborts if it would leave no admin |
| `rotate_key(thread, expected_version, new_encrypted_key)` | Member | Appends key version `expected_version` and clears `rotation_due`. Aborts unless `expected_version` equals `key_count`, and unless the ciphertext's Seal identity is this thread and that version |
| `rotate_key_ou(thread, ou, expected_version, new_encrypted_key)` | OU member | The same, and records the OU's current `encrypt_epoch` |
| `set_gateway(thread, next, clock)` | Admin | Appends a term at `next`. Aborts if `next` is already the home gateway |
| `set_gateway_ou(thread, ou, next, clock)` | OU governance member | Same, for OU-scoped threads |
| `seal_approve(id, thread)` | Seal key servers | Aborts unless the caller is a current member and `id` names one of this thread's key versions |
| `seal_approve_ou(id, thread, ou)` | Seal key servers | Same check for OU scope, using `ou::is_governance_member(ou, caller)` |

Scopes are how a thread decides who its members are, and they're meant to grow. Each scope is a name with its parameters as bytes in `scope_data`, and has its own approve function and membership check. v1 has three:

| Scope | `scope_data` | Member when |
|---|---|---|
| `members` | Empty | The address has an open period in `members` |
| `ou` | The OU's ID | `ou::is_governance_member(ou, caller)`. Board-governed OUs only |
| `members-ou` | Empty | The address has an open period in `members`, or `ou::is_governance_member` holds for an OU attached to the thread. Up to 8 OUs, board-governed only. Below |

A later package version adds a scope by adding a create function and an approve function for it. Existing threads keep their scope and never change behaviour. The first planned addition is a scope for OUs governed by delegated voting, where a member is anyone whose voting power, their own plus what's delegated to them, is at least a threshold the OU sets. It needs Armature to expose voting power and that threshold on chain, so its name and `scope_data` are fixed when it's added. Gateways and readers that meet a scope they don't know treat the thread's membership as unverifiable, and gateways refuse its messages with `unsupported`.

The module emits these events. Gateways follow them to keep their membership caches fresh, to know when a rotation is due and to notice when a thread moves.

```move
public struct ThreadCreated has copy, drop { thread_id: ID, creator: address, scope: String, scope_data: vector<u8>, admins: vector<address>, gateway: ID, created_at_ms: u64 }
public struct MembersChanged has copy, drop { thread_id: ID, added: vector<address>, removed: vector<address>, by: address, member_count: u64, rotation_due: bool, at_ms: u64 }
public struct AdminsChanged has copy, drop { thread_id: ID, added: vector<address>, removed: vector<address>, by: address, at_ms: u64 }
public struct KeyRotated has copy, drop { thread_id: ID, key_version: u32, ou_epoch: Option<u64>, by: address, at_ms: u64 }
public struct GatewayChanged has copy, drop { thread_id: ID, term: u32, gateway: ID, previous: ID, by: address, started_at_ms: u64 }
```

`MembersChanged` is also emitted for a thread's first members, and `rotation_due` is the thread's flag after the change. `AdminsChanged` is also emitted when a member who is removed or leaves loses the admin role. `KeyRotated` is also emitted for key version 0.

A `members` thread's creator is a member only if `members` lists them, so an app can create a thread for others. The creator encrypted key version 0 and knows it, so a thread whose creator isn't a member starts with `rotation_due` set, and the first member to send replaces the key, as after a `leave`. The `MembersChanged` event at creation carries the flag.

After an upgrade, anyone can call `migrate_registry`, as for a Thread (6.3). Until then `create` aborts, so an old package version can't make threads under old rules.

Admins are always members of a `members` thread, and such a thread keeps at least one admin while it has members. Removing a member who is an admin takes them out of `admins` too. An `ou` thread has no admins, and the OU's governance members manage it. Only an admin can make another admin, so a thread whose one admin loses their key can't be managed again. Apps should give every thread at least two.

In a direct message both people are admins (5.12). Either can remove the other, and Seal then refuses the removed person every key version, history included. What they had already decrypted stays with them.

`create`, `create_ou`, `rotate_key`, `rotate_key_ou` and `remove_members` read the header of the new Seal ciphertext: its `EncryptedObject` version, package ID and identity. They abort unless the version is 0, the package is this package's original ID and the identity is `thread_id ‖ u32_le(<the new version>)`, with ciphertext after it. They read the header themselves rather than with Seal's Move `parse_encrypted_object`, which accepts only Seal's `Hmac256Ctr` mode, so the package doesn't depend on the Seal package or restrict the mode (5.4). They can't tell whether the ciphertext decrypts.

Threads are shared objects, so membership changes go through consensus. So does `create`, because it claims the thread's ID on the one shared `ThreadRegistry`. Thread creation is rare next to messages, and Sui handles one shared object at far more than the rates quotas allow (7.7). Messages never touch the Thread object, so that's not a bottleneck.

Seal checks current membership, so a removed member loses access to every key version, including history they could read before. New members can read all earlier history, by design (14.2).

A member's entry is never deleted. Removing them closes their current period, and adding them again opens a new one. So the Thread object itself says whether an address was a member at a past time, and a reader needs no events to check a sender (8.2). It also means nothing in this module frees storage, so a user can't collect the rebate on a deposit a sponsor paid (7.4).

OU scope depends on Armature's `ou::is_governance_member` and `ou::encrypt_epoch`. `is_governance_member` is always false on staked OUs, so a staked OU can't scope a thread. The package links one Armature package, and an `OU` argument must be of that package's type (6). A package upgrade can move to a newer version of the same Armature package, but not to a separate one. If Armature is ever published again as a new package, OUs made there can't scope threads in this package until a new Voidwire Msg package is published against it, and threads scoped to the old OUs stay with the old package.

Board membership means what Armature's `ou::is_governance_member` returns. Seal and the package call that function. A gateway or reader may instead compute the same answer from the OU's data. On testnet today, the sender is a key in `ou.governance.members`, and the last of their tenures has no `left` time. If Armature changes the function, that data rule follows it.

Tenures count Armature roster versions, not time: `roster_version` goes up by one on every board change, and a tenure runs from the version at which the member joined until the one at which they left. So the OU object alone says who was on the board at each version, but not when. To check a sender at a past time, a reader needs the time of each roster version, from the OU's transaction history through an indexer or archive. A reader without one checks the board now, and shows a message whose sender has since left the board as unverified, not as from a non-member.

A board change or an `encrypt_epoch` bump doesn't touch the Thread object, so a gateway learns of it only when it next reads the OU. A gateway reads each OU it relies on at least every `ou_refresh_ms`, and re-checks a board's members when its `roster_version` has changed, which it advertises in `/v1/info` (default 10 seconds), and re-checks live subscriptions on the same timer. Until then a removed board member can still send and subscribe through that gateway, and `stale_key` comes late. Seal checks the board live, so keys stop at once, and readers check membership at each message's effective time (8.2), so such a message shows as from a non-member.

#### Scope `members-ou`

A `members-ou` thread is one community open to listed addresses and to the boards of up to 8 Armature OUs at once. A sender is a member if they have an open period in `members`, or if they're on the board of an OU attached to the thread right now. Board membership is checked live, as on an `ou` thread, so someone who joins or leaves an attached OU's board gains or loses access without any change to the thread.

Its data lives in dynamic fields named in the registry (6.3), so `Thread` has the same layout in every scope, and a published package could gain the scope in a compatible upgrade:

- `admins`, `members`, `member_count`, `keys`, `key_count`, `rotation_due` and `gateways` work as on a `members` thread. Only admins manage the thread, including which OUs are attached. An attached OU's board can read and send, but not manage.
- `scope_data` is empty. The attached OUs are in the dynamic field `thread.ous`, and change only through `OusChanged` events.
- Each key version's OU epochs are in the dynamic field `thread.key-ou-epochs`, keyed by version. `KeyVersion.ou_epoch` is none.

```move
public struct OuAttachment has store, copy, drop {
    periods: vector<MemberPeriod>, // every stretch the OU was attached, oldest first
    added_by: address,           // who attached it most recently
}
// thread.ous: VecMap<ID, OuAttachment>. At most 8 open at once and 32 in all. Entries are never deleted
// thread.key-ou-epochs: Table<u32, VecMap<ID, u64>>. For each key version, every attached OU's
//   encrypt_epoch when the version was made, or when the OU was attached, if later

public struct OuEpochs has drop {     // built and used in one transaction. Can't be stored
    sender: address,
    entries: VecMap<ID, OuEpoch>,
}

public struct OuEpoch has copy, drop, store {
    encrypt_epoch: u64,
    sender_on_board: bool,       // ou::is_governance_member(ou, sender)
}
```

Move can't take a list of OU references, so a transaction builds an `OuEpochs` first: one `ou_epochs_add` call per OU, then the function that consumes it. Only this module can make one, and it can't outlive the transaction, so its values are current.

| Function | Caller | Effect |
|---|---|---|
| `ou_epochs_new(ctx)` | Anyone | Starts an `OuEpochs` for the sender |
| `ou_epochs_add(epochs, ou, ctx)` | Anyone | Records the OU's ID, its current `encrypt_epoch` and whether the sender is on its board. Aborts on a second entry for the same OU, or if the sender isn't the one `epochs` was started for |
| `create_members_ou(registry, nonce, admins, members, epochs, encrypted_key, gateway, clock)` | Anyone | As `create`, with the OUs in `epochs` attached and their epochs recorded for key version 0. Aborts with no OU or more than 8. If the creator is neither in `members` nor on the board of an attached OU, the thread starts with `rotation_due` set |
| `add_ous(thread, epochs, clock)` | Admin | Attaches the OUs in `epochs`, or opens a new period for one attached before, and records their epochs for the current key version. Doesn't rotate, since new members read history (14.2) |
| `remove_ous(thread, ous, expected_version, epochs, new_encrypted_key, clock)` | Admin | Closes those OUs' periods and rotates in one call, as `remove_members` does. `epochs` covers exactly the OUs still attached. Aborts if it would leave no OU |
| `rotate_key_members_ou(thread, expected_version, epochs, new_encrypted_key, clock)` | Member, by address or through an OU in `epochs` | As `rotate_key`, and records the epochs for the new version. Aborts unless `epochs` covers exactly the attached OUs |
| `remove_members_members_ou(thread, addresses, expected_version, epochs, new_encrypted_key, clock)` | Admin | As `remove_members`, with the epochs for the new version |
| `seal_approve_members_ou(id, thread, ou)` | Seal key servers | Aborts unless `ou` is attached, the caller is on its board, and `id` names one of the thread's key versions |

`add_members`, `leave`, `add_admins`, `remove_admins`, `set_gateway` and `seal_approve` work on `members-ou` threads as on `members` ones. `rotate_key` and `remove_members` abort on them, because they can't record the OU epochs. A member through an OU has no period in `members`, so `leave` doesn't apply to them. They leave by leaving the OU's board.

`add_ous` skips an OU that's already attached, and records epochs, against the current key version, only for the OUs it attaches. `KeyOuEpochsSet` lists just those. `remove_ous` with an empty list is a plain rotation and emits no `OusChanged`.

A `members-ou` thread always has an OU attached, so it always has members through that OU's board. So the last admin can't `leave` it, and can't be removed with `remove_members_members_ou`; they add another admin first. Without that rule, a thread could lose its last admin while boards still use it, and nobody could then move it off a gateway that shuts down (5.12).

A `members-ou` thread's key is stale when `rotation_due` is set, or when an attached OU's current `encrypt_epoch` is greater than the one recorded for the latest key version, or none is recorded. Armature advances the epoch when it removes board members, so their removal from any attached OU's board forces a rotation, as on an `ou` thread. The SDK rotates first, and the gateway refuses a stale key with `stale_key` (7.2).

The SDK asks Seal for a key through `seal_approve` if the user is in `members`, and otherwise through `seal_approve_members_ou` with an attached OU whose board they're on.

`OusChanged { thread_id, added: vector<ID>, removed: vector<ID>, by, rotation_due, at_ms }` is emitted whenever the attached OUs change, at creation too. `KeyOuEpochsSet { thread_id, key_version, ous: vector<ID>, epochs: vector<u64> }` is emitted whenever epochs are recorded for a key version, beside `KeyRotated`, whose `ou_epoch` is none.

On testnet the scope shipped in the package's first publish, not in an upgrade. That publish links the Armature package the live OUs belong to, which an upgrade couldn't have switched to (6.1, above). So M0's check that Seal identities survive an upgrade (6.3) is still to be run.

Creating a thread and adding members both lock a storage deposit. Our estimate is 0.01 to 0.02 SUI per thread, about 0.001 SUI per member and about 0.004 SUI per key version, to be measured in M0. Nothing is deleted, so these deposits stay locked. Any gateway may sponsor these transactions, and users may also pay for them themselves. Nothing in the package requires a sponsor.

### 6.2 gateway

A gateway's only on-chain object is its `GatewayCap`. Anyone mints one, for themselves, with no permission or registry. Its object ID is the gateway's ID everywhere in the protocol: in `Thread.gateways`, envelopes, stored messages, `quilt.meta` and events.

```move
public struct GatewayCap has key {
    id: UID,                     // the gateway's ID
    version: u64,                // package version gate (6.3)
    quilt_seq: u64,              // the newest announced quilt's quilt_seq, 0 before the first
    head: Option<u256>,          // blob ID of the newest quilt
    directory: Option<u256>,     // blob ID of the quilt holding the newest directory
    dir_buckets: u16,            // bucket count of that directory
    created_at_ms: u64,
}
```

| Function | Caller | Effect |
|---|---|---|
| `mint(clock)` | Anyone | Creates a `GatewayCap` and transfers it to the caller |
| `transfer(cap, to)` | Cap holder | Moves the cap, and so the gateway, to another address. Emits `GatewayTransferred` |
| `announce(cap, blob, ...)` | Cap holder | Announces a quilt, emits `QuiltSealed` and moves the head (below) |

```move
public fun announce(
    cap: &mut GatewayCap,
    blob: &Blob,
    quilt_seq: u64,
    prev_blob_id: Option<u256>,
    dir_buckets: u16,
    meta_version: u16,
    first_received_ms: u64,
    last_received_ms: u64,
    message_count: u32,
    filter_type: String,
    filter_chunks: vector<vector<u8>>,
    ext: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
)
```

`announce` aborts unless `prev_blob_id` equals `cap.head` and `quilt_seq` is `cap.quilt_seq + 1`, so the head only moves forward one link at a time. It also aborts if the blob isn't certified or is deletable, or if the quilt's times don't fit the clock (5.8). If `dir_buckets` is above zero, the quilt holds a directory and the cap records it. It depends on the Walrus package for the `Blob` type and its `blob_id`, `end_epoch`, `certified_epoch` and `is_deletable` accessors.

The cap has `key` but not `store`. It can't be wrapped inside another object, so anyone can always read it by ID to find a gateway's head. It moves only through `gateway::transfer`.

The cap is an owned object, so only its holder can use it and nothing else contends for it. The announcement still goes through consensus, because the same transaction calls `certify_blob` on Walrus's shared System object and reads the clock. Rewriting the cap in each certify transaction should cost almost nothing, because the old copy's storage deposit is refunded at 99.99%. M0 should measure it. Each gateway has one chain, so its announcements run one after another. At 2.5 million messages a day that's one about every 10 minutes, far within what one transaction at a time can do. An operator who needs more can run more than one gateway.

The address holding the cap signs every announcement, so it's a hot key and belongs in a KMS (7.4). The same address signs the gateway's URL proof (7.2). Whoever holds the cap speaks for the gateway, so a stolen cap can announce quilts with false positions for that gateway's threads. It still can't forge a message, and any reordering shows up as equivocation in the chain (9).

Minting is open. A cap can only announce its own quilts, and readers count them only for threads whose Thread object names it, so a hostile gateway can't affect any thread that didn't choose it. The gas cost is the only spam control. Indexers may index every gateway or only an allowlist.

The module emits `GatewayMinted { gateway, owner, created_at_ms }`, `GatewayTransferred { gateway, from, to }` and `QuiltSealed` (5.8).

Moving the cap doesn't move the Blob objects, which the old address still owns. Renewing or burning a quilt needs its Blob object (7.6), so an operator who moves a cap transfers its Blob objects to the same address.

### 6.3 version and upgrades

The package starts upgradeable. We publish it, and its `UpgradeCap` is held by our multisig. Because every gateway depends on it, the upgrade policy is part of the protocol:

- Upgrades use Sui's `compatible` policy. Public functions, structs and events keep their signatures. A move to `additive` or to an immutable package is our decision, announced like an upgrade.
- An upgrade is announced at least 14 days ahead with its changelog, except for security fixes.
- A Thread's body, `GatewayCap` and `ThreadRegistry` have a `version` field. Mutating functions abort unless the object's version equals the package's current `VERSION`. After an upgrade, anyone can call `migrate` on a Thread, and the holder on a cap, to bump it. This stops callers using old package versions to get around new rules, as Armature does.
- That gate binds threads, which anyone can migrate. A cap is owned, so only its holder can migrate it, and a holder who doesn't can keep announcing through the old version. So `QuiltSealed` carries the `package_version` that announced it, and the registry lists the oldest version readers still accept.
- Read-only checks, including `seal_approve`, don't check the version, so keys stay available while objects migrate. For the same reason they read every Thread body layout the package has published, so a thread nobody has migrated keeps working.
- Struct and event layouts can't change in a compatible upgrade. New fields on an object go in dynamic fields keyed by registry names, for example `thread.retention`. The key's type is `std::string::String`, holding the name, so a reader finds the field from the name alone. A new event layout is a new event type, for example `QuiltSealedV2`, and indexers follow both.
- A Thread's own fields can change anyway, because they're a versioned body (6.1, ADR 0003). A package version that changes them adds `ThreadV2`, and `migrate` moves a thread's body to it. The body version counts layouts and is separate from the `version` gate, which counts rules. Small additions still go in dynamic fields.
- New names, such as a new thread scope, are added by making the new package version accept them. Old objects keep their values.

Seal key identities are namespaced by the package. M0 has to confirm that upgrades keep the namespace stable, so that keys made under one package version stay available under the next.

## 7. Gateways

This section covers what every gateway does (7.1 and 7.2, normative) and how our relay server does it (7.3 onward).

### 7.1 Gateway roles and conformance

A gateway offers some of these roles, and lists the ones it offers in `/v1/info`:

| Role | Endpoints | Required |
|---|---|---|
| `ingest` | `POST /v1/messages`, `GET /v1/messages/{msg_id}`, unsealed chunks, `GET /v1/feed` | Yes, for the threads homed here. This is the only role tied to the home gateway |
| `live` | `GET /v1/stream`, `GET /v1/threads/{thread_id}/messages` | Yes. Must cover threads homed here. May cover any other thread, from other gateways' feeds or from sealed quilts |
| `seal` | None. Writes quilts and announces them | Yes |
| `sponsor` | `POST /v1/sponsor` | No |
| `index` | `GET /v1/quilts`, `POST /v1/search` | No. Indexers that aren't gateways offer only this role |

Only publishing is tied to the home gateway. A gateway's read endpoints may answer for any thread it follows, under its own limits and pricing.

A conforming gateway must:

- hold its `GatewayCap`, serve its API at a URL it gives out off chain, and prove that URL in `/v1/info` with a signature from its cap's owner (7.2)
- check every submission as in 7.2, and accept messages only for threads whose home gateway it is (5.12)
- never refuse a read with `wrong_gateway`, which is a publishing error. A read for a thread homed elsewhere returns what the gateway has, and says whether that includes unsealed messages (7.2)
- assign `seq` contiguous per thread and term
- publish every message it accepts on its feed, in `seq` order per thread, and then each one's pack and slot once it's sealed (7.2)
- advertise a `max_wait_ms` of at most 23 hours, and seal every accepted message within it, plus a grace period of one hour, in quilts laid out as in 5.6. That keeps every message inside the 24 hours readers allow between receipt and announcement (5.5)
- store every quilt as a permanent blob, and announce it with its cap as in 5.8, so its chain stays unbroken
- write a directory at least every `directory_interval_ms` it advertises
- keep its quilts stored for at least the `retention_epochs` it advertises, and renew them as its `renewal` policy says (7.6)
- give the same answers to the same request whether or not the caller pays, apart from limits and `402` (7.7)

A gateway may charge for its API, require sign-up, rate limit, allowlist senders, refuse to sponsor, and refuse new threads. It may not accept a message and then fail to seal it. The conformance suite tests this, and a sender's SDK reports it (5.5).

Conformance is checked by a public test suite that runs the test vectors and drives a gateway's API (12).

### 7.2 API

All paths are under the gateway's base URL, which the gateway gives out off chain. The same API is served by every gateway, so the SDK talks to any of them the same way. Publishing goes to the thread's home gateway. Reads can go to any gateway.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/v1/messages` | Envelope signature | Submit one bundle (an envelope and its chunks) and get its position back |
| GET | `/v1/messages/{msg_id}` | None | Status: accepted, or sealed with QuiltPatchId, blob ID and transaction digest |
| GET | `/v1/messages/{msg_id}/chunks/{index}` | None | An unsealed chunk, from the home gateway. Sealed chunks come from Walrus. Chunks are encrypted, like everything on the feed |
| GET | `/v1/threads/{thread_id}/messages` | Session | Recent messages by position. Members and non-members alike: a non-member gets records they can't decrypt |
| GET | `/v1/stream` | Member, in the first frame | WebSocket. Subscribe to threads and receive messages and seal notices. Works for any thread on any gateway that offers it |
| GET | `/v1/feed` | None | WebSocket. The gateway's public feed, and any feeds it relays (below) |
| GET | `/v1/quilts` | None | Catalog of sealed quilts with their meta, by gateway and `quilt_seq` |
| POST | `/v1/search` | None | Quilts whose filter matches any of the given tags |
| POST | `/v1/sponsor` | Session | Sponsor a thread transaction |
| GET | `/v1/info` | None | Gateway ID, roles, accepted formats, limits, pricing |

Any endpoint may also require `Authorization: Bearer <key>` for billing (7.7). That's separate from the protocol auth in the table.

#### JSON conventions

- Request and response bodies are JSON, except chunk uploads (below).
- BCS values and other byte strings are base64url without padding. Addresses and object IDs are `0x` hex. Blob IDs and QuiltPatchIds use Walrus's own base64url form.
- u64 values are decimal strings. Positions are `"term.seq"` strings.
- Clients and gateways ignore JSON fields they don't know.

#### Request authentication

Endpoints marked Member or Session take a `Quilt-Auth` header holding base64url BCS of the struct below. Session auth proves who is calling. Member auth also checks that the caller is a current member of the thread in the path. Everything a gateway serves is already public through feeds and Walrus, so Member auth isn't there for secrecy. It lets gateways apply per-user quotas and billing, and stops them streaming to people outside a thread. A gateway may waive it.

Thread history takes Session auth, not Member. Its records are encrypted and signed, and what they show in the clear, sender, `reply_to`, sizes and position, the feed and sealed quilts already publish. So an app can show someone outside a thread its shape, who wrote, when, and what replies to what, with every message locked (8.2), and the reader learns nothing they couldn't read from Walrus. A gateway may still require Member auth here, as a limit.

```rust
struct RequestAuth {
    version: u16,                // 1
    gateway: Address,            // the gateway being called
    method: String,              // "GET", "POST"
    path: String,                // path and query, exactly as sent
    body_digest: [u8; 32],       // blake2b of the body, or of the empty string
    issued_at_ms: u64,
    auth_type: String,           // "seal-session" or "session", as in Auth.type (5.2)
    delegation: Vec<u8>,         // BCS of SealDelegation or Delegation
    signature: Vec<u8>,          // session key over blake2b("voidwire-msg/v1/request" ‖ BCS(version through issued_at_ms))
}
```

The gateway checks the delegation (5.2), that `gateway` is itself, that `method`, `path` and `body_digest` match the request, that `issued_at_ms` is within 60 seconds of its clock, and for Member auth that the sender is a current member of the thread in the path. The domain separator differs from every other signed object, so a request signature can never be passed off as an envelope signature, or the other way round. Gateways don't keep nonces. Replaying a read within 60 seconds only returns the same data again.

#### Submitting a message

A submission looks like this:

```json
{ "envelope": "<base64url BCS Envelope>" }
```

A message with attachments goes as `multipart/form-data`. The first part is the JSON above, and each following part is one encoded chunk `Record`, in `envelope.chunks` order. The gateway streams chunks to disk as they arrive and only answers once it has every one.

A 202 response, or a 409 with code `duplicate`, carries the message's provisional position:

```json
{ "msg_id": "...", "position": "0.41", "received_at_ms": "1766084400350" }
```

The gateway checks each submission in this order:

1. Decode the envelope and check its version, cipher, compression, auth type, critical extensions and size, that the whole bundle is within `max_bundle_bytes`, and that `envelope.gateway` is this gateway.
2. Look up `msg_id`. If the gateway already holds these exact envelope bytes, answer 409 `duplicate` with the original position and stop. This comes before the clock check, so resending an old envelope still returns its position.
3. Check that `created_at_ms` is within 5 minutes of the gateway's clock.
4. Verify the signature, and the delegation if there is one, with its wallet signature checked by scheme (5.2). Then check every chunk against its digest in `envelope.chunks`.
5. If the gateway has already accepted this `msg_id` in a different envelope, stop. From the same sender it's a re-signed resend: answer 409 `duplicate` with the original position, and keep the first envelope. From another sender, answer 409 `msg_id_taken`.
6. Check that this gateway is the thread's home gateway.
7. Check that the sender is a current member of the thread, under the thread's scope (6.1). For an OU's board, the gateway's view may be up to `ou_refresh_ms` old (6.1). A scope the gateway doesn't know gets `unsupported`. This uses a membership cache fed by Thread events, with an object read on a miss.
8. Check that `key_version` is the thread's latest, that no rotation is due and, on an `ou` thread, that the key's `ou_epoch` is the OU's current `encrypt_epoch`. On a `members-ou` thread, check that no attached OU's `encrypt_epoch` has passed the one recorded for the key (6.1). If not, answer `stale_key`. The previous version is allowed for 60 seconds after a rotation to cover races.
9. Apply quotas and billing.
10. Assign `seq` in the current term and commit the `StoredMessage` durably. Only then respond, and publish the message on the feed.

A gateway's view of a Thread can trail the chain by a moment, so it waits up to about 3 seconds for its view to catch up before it answers `not_member` for a thread it can't find, or `stale_key` for a `key_version` one above the latest it knows. Without the wait, a client that sends just after creating a thread or rotating its key gets refused and may rotate again.

A gateway remembers every `msg_id` it has accepted for at least 7 days after it seals the message, so a late resend still gets `duplicate`. Because it never accepts a `msg_id` twice, no two patches in a quilt share a name.

#### Other responses

`GET /v1/messages/{msg_id}`:

```json
{
  "status": "sealed",
  "position": "0.41",
  "record": "<base64url BCS Record>",
  "sealed": { "blob_id": "...", "quilt_patch_id": "<the pack's>", "slot": { "pack": 3, "index": 12 }, "tx_digest": "...", "end_epoch": "72" }
}
```

`sealed` is absent while the status is `accepted`.

`GET /v1/threads/{thread_id}/messages?before=0.41&limit=50` returns messages before a position, newest first, and `after=` pages forward:

```json
{
  "messages": [
    { "record": "<base64url BCS Record>", "status": "sealed", "blob_id": "...", "quilt_patch_id": "...", "slot": { "pack": 3, "index": 12 }, "tx_digest": "..." }
  ],
  "includes_unsealed": true,
  "next": "0.12"
}
```

`quilt_patch_id` is the pack's, and `slot` is where the message is in it. A sealed item also carries its quilt's `blob_id` and the `tx_digest` of the announcement, so the reader can read the `QuiltSealed` event from Sui itself and take `announced_at_ms` from it (5.5). An accepted item has neither.

Adding `reply_to=<msg_id>` returns only the replies to that message, oldest first, so a client can load one reply chain without the whole thread. Any gateway or indexer that serves a thread can answer it, because `reply_to` is in the plaintext envelope.

`includes_unsealed` is true on the thread's home gateway, and on any gateway that follows the home gateway's feed and is caught up with it. Otherwise it's false, and the client knows the newest few hours may be missing. `next` is absent at the start of what the gateway holds. Older history comes from Walrus.

`GET /v1/quilts?gateway=0x...&after_seq=40&limit=100` and `POST /v1/search` return quilt summaries. A search body is `{ "tags": ["<base64url>"], "from_ms": "...", "to_ms": "...", "cursor": "..." }`.

```json
{
  "quilts": [{
    "gateway": "0x...", "package_version": "1", "blob_id": "...", "quilt_seq": "42",
    "prev_blob_id": "...", "end_epoch": "72", "announced_at_ms": "...", "dir_buckets": 1, "meta_version": 1,
    "first_received_ms": "...", "last_received_ms": "...", "message_count": 6,
    "filter": { "type": "bloom", "data": "<base64url>" }, "tx_digest": "..."
  }],
  "next": "<cursor>"
}
```

An indexer that isn't a gateway serves these two endpoints with summaries from every gateway it follows.

A quilt has a summary only once its `QuiltSealed` event exists, so every field above is always present. A quilt that is stored but not announced isn't sealed: it isn't listed here or on the feed, and its messages stay `accepted` (4.1).

`POST /v1/sponsor` takes `{ "sender": "0x...", "tx_kind": "<base64 TransactionKind>" }` and returns `{ "tx_bytes": "<base64>", "sponsor_signature": "<base64>" }`.

#### /v1/info

```json
{
  "protocol": "voidwire-msg",
  "api_versions": [1],
  "gateway": "0x<GatewayCap ID>",
  "proof": { "version": 1, "url": "https://gateway.example", "issued_at_ms": "1797620400000", "signature": "<base64url Sui signature by the cap's owner>" },
  "package": { "original_id": "0x...", "current_id": "0x...", "version": "1" },
  "roles": ["ingest", "live", "seal", "sponsor", "index"],
  "accepts": {
    "envelope_versions": [1],
    "auth": ["seal-session", "session", "wallet"],
    "wallet_schemes": ["ed25519", "secp256k1", "secp256r1", "multisig", "zklogin", "passkey"],
    "scopes": ["members", "ou", "members-ou"],
    "ciphers": ["aes-256-gcm"],
    "compression": ["none", "zstd"],
    "request_auth_versions": [1]
  },
  "writes": {
    "record_types": { "pack": [1], "message": [1], "chunk": [1], "meta": [1], "dir": [1] },
    "filter_types": ["bloom"]
  },
  "feed": { "ws": "wss://gateway.example/v1/feed", "nats": "nats://feed.gateway.example:4222", "retention_ms": "50400000", "relays": ["0x..."] },
  "ou_refresh_ms": "10000",
  "sealing": { "max_wait_ms": "43200000", "max_quilt_bytes": "25165824", "directory_interval_ms": "86400000", "dir_buckets": 1, "retention_epochs": 26, "renewal": "none" },
  "limits": { "max_envelope_bytes": 16384, "max_bundle_bytes": "5000000", "chunk_bytes": 4194304, "clock_skew_ms": "300000" },
  "pricing": { "model": "free", "unit": "cu" },
  "rate_limits": { "messages_per_minute_per_address": 30, "messages_per_day_per_address": 500, "bytes_per_day_per_address": "5000000" }
}
```

A client reads `accepts` before it sends and `writes` to know what it may meet when reading. `accepts.wallet_schemes` covers request auth as well as envelopes, since both carry the delegation: a gateway that doesn't list `zklogin` refuses a zkLogin user's live stream and history as well as their messages (5.2). `feed.relays` lists the other gateways whose feeds this one follows. When `sealing.renewal` is `until`, `sealing.renewal_until` holds the date (7.6). Fields not listed here may be added, and clients ignore ones they don't know.

`/v1/info` is how a client learns which gateway a URL belongs to. Nothing on chain links IDs to URLs, so the gateway proves the link itself. `proof` is a statement signed by the address that owns the `GatewayCap`:

```rust
struct UrlProof {
    version: u16,                // 1
    gateway: Address,
    url: String,                 // the base URL: lowercase scheme and host, no trailing slash
    issued_at_ms: u64,
}
```

The owner signs `blake2b("voidwire-msg/v1/gateway-url" ‖ BCS(UrlProof))` as a Sui personal message. Before the SDK publishes to a URL, it reads the cap's owner from Sui and checks four things: the signature is that address's, `gateway` is the thread's home gateway, `url` is the URL it called, and `issued_at_ms` is at most 7 days old. A gateway signs a new proof at least that often, and again when its cap moves to another address. The proof is signed with a keypair scheme, or a multisig of them, and the SDK refuses one that holds zkLogin: a zkLogin signature lapses at its `max_epoch`, and a gateway signs new proofs unattended (5.2).

Without the proof, a URL could claim another gateway's ID. It couldn't announce quilts with that gateway's cap, but it could take messages and sit on them, and the sender's SDK would only notice when they failed to seal, up to a day later.

#### Errors

Errors use the HTTP status below and a body like `{ "error": { "code": "wrong_gateway", "message": "...", "home_gateway": "0x...", "home_gateway_url": "https://..." } }`. Codes are names and new ones may be added. A client treats an unknown code by its HTTP status.

| Status | Code | Meaning |
|---|---|---|
| 202 | | Accepted, provisional position in the body |
| 400 | `malformed` | Can't decode the envelope or request |
| 400 | `bad_chunk` | A chunk is missing or doesn't match its digest |
| 400 | `unsupported` | Unknown version, cipher, compression, auth type, wallet signature scheme, thread scope or critical extension |
| 401 | `bad_signature` | Bad envelope or request signature |
| 401 | `expired` | Expired delegation, a zkLogin delegation that has lapsed since the gateway accepted it (5.2), or a timestamp outside the allowed window |
| 402 | `payment_required` | The gateway needs a key or credit for this request (7.7) |
| 403 | `not_member` | The sender isn't a member of the thread |
| 403 | `not_allowed` | The gateway's own allowlist or policy refused the sender |
| 409 | `duplicate` | Already accepted. The body carries the original position, so resends are safe |
| 409 | `msg_id_taken` | Another sender has already used this `msg_id` on this gateway. The sender picks a new one |
| 409 | `wrong_gateway` | Publishing only. The envelope names another gateway, or the thread's home is elsewhere. `home_gateway` gives its ID, and `home_gateway_url` its URL if known. Never returned for reads |
| 413 | `too_large` | Envelope or bundle too large |
| 422 | `stale_key` | Stale key version, a rotation is due, or an OU thread's key is behind the OU's epoch. The sender rotates first (5.4) |
| 429 | `rate_limited` | Quota exceeded. `Retry-After` says when to try again |
| 503 | `paused` | The gateway isn't accepting messages right now |

#### WebSocket

`/v1/stream` uses the subprotocol `voidwire-msg.v1`. Frames are JSON text, each with an `op`. Browsers can't set headers on a WebSocket, so the client authenticates in its first frame, which must arrive within 10 seconds.

| Direction | Frame | Meaning |
|---|---|---|
| Client | `{ "op": "auth", "auth": "<base64url RequestAuth for GET /v1/stream>" }` | Must be first |
| Client | `{ "op": "subscribe", "threads": [{ "thread_id": "0x...", "after": "0.40" }] }` | Sends anything after the position, then live messages. The gateway checks membership per thread. Any gateway may accept a subscription for any thread |
| Client | `{ "op": "unsubscribe", "threads": ["0x..."] }` | |
| Client | `{ "op": "ping", "id": "..." }` | |
| Gateway | `{ "op": "message", "thread_id": "0x...", "position": "0.41", "status": "accepted", "record": "<base64url Record>" }` | A new message, as soon as it's accepted. A gateway that only has the thread from sealed quilts sends it once sealed, with `status` `sealed` and the `blob_id`, `quilt_patch_id`, `slot` and `tx_digest` a sealed history item has |
| Gateway | `{ "op": "sealed", "blob_id": "...", "tx_digest": "...", "messages": [{ "msg_id": "...", "quilt_patch_id": "...", "slot": { "pack": 3, "index": 12 } }] }` | Messages from subscribed threads were sealed. `quilt_patch_id` is the pack's |
| Gateway | `{ "op": "thread", "thread_id": "0x...", "event": "gateway_changed" }` | The thread changed. Events are `members_changed`, `key_rotated` and `gateway_changed` |
| Gateway | `{ "op": "error", "code": "...", "message": "...", "thread_id": "0x..." }` | Same codes as HTTP. With `thread_id`, the gateway has ended that thread's subscription and sends nothing more for it, for example `not_member` when a re-check finds the subscriber has left |
| Gateway | `{ "op": "pong", "id": "..." }` | |

The gateway re-checks each live subscription's membership, for every scope, whenever it learns of a membership change, and at least every `ou_refresh_ms` for OU boards (6.1). A subscriber who is no longer a member gets an error frame with the thread's ID, which ends that subscription.

Both sides ignore frames with an `op` they don't know.

#### Feed

Every gateway publishes a public feed of what it does as a home gateway. Other gateways and indexers follow it, so they can serve live and unsealed messages for threads homed elsewhere, and readers learn which quilt each message landed in without walking the chain. Everything on the feed is already encrypted and signed. What it exposes is metadata, the same metadata sealing would make public anyway, up to `max_wait` sooner.

Feed items are addressed by subjects in NATS subject syntax: tokens separated by `.`, with `*` matching one token and `>` matching all remaining tokens. Gateway and thread IDs appear as `0x` hex.

| Subject | Payload | Published when |
|---|---|---|
| `voidwire-msg.v1.<gateway>.thread.<thread_id>.msg` | `{ "position": "0.41", "record": "<base64url Record>", "chunks": [<sizes>] }` | The gateway accepts a message. In `seq` order per thread |
| `voidwire-msg.v1.<gateway>.thread.<thread_id>.sealed` | `{ "blob_id": "...", "tx_digest": "...", "messages": [{ "msg_id": "...", "position": "0.41", "quilt_patch_id": "...", "slot": { "pack": 3, "index": 12 } }] }` | A quilt holding this thread's messages is certified and announced |
| `voidwire-msg.v1.<gateway>.quilt` | A quilt summary, as in `/v1/quilts` | Any quilt is announced |

A follower subscribes to `voidwire-msg.v1.<gateway>.>` for one gateway's whole feed, or `voidwire-msg.v1.*.thread.<thread_id>.>` for one thread wherever it's homed. Subjects for new item types may be added, and followers ignore ones they don't know.

`/v1/feed` serves it over WebSocket with the subprotocol `voidwire-msg.v1`, and needs no auth:

| Direction | Frame | Meaning |
|---|---|---|
| Client | `{ "op": "subscribe", "subjects": ["voidwire-msg.v1.0x....>"], "after": "<cursor>" }` | Sends every item after the cursor, then live items. Without `after`, starts live |
| Client | `{ "op": "unsubscribe", "subjects": ["..."] }` | |
| Gateway | `{ "op": "item", "subject": "...", "cursor": "<cursor>", "data": { ... } }` | One feed item |
| Gateway | `{ "op": "error", "code": "...", "message": "..." }` | For example `rate_limited`, or `cursor_expired` when `after` is older than the gateway keeps |

A gateway keeps its feed for at least `feed.retention_ms`, which must cover `max_wait_ms` plus the one-hour grace, so a follower that reconnects can always catch up on every unsealed message. A gateway may also serve the same subjects and payloads from a NATS server, and lists its URL as `feed.nats` in `/v1/info`. A gateway that relays another gateway's feed serves those subjects unchanged, so a client can't tell. It doesn't need to for content, which the sender signed. Positions from any feed are provisional until the quilt is announced (5.5).

### 7.3 Queues and sealing

There's one queue per gateway, and one quilt chain. A quilt is sealed when any of these happens:

- the next bundle would take it past `max_quilt_bytes`, or its filter past 50,000 tags (5.6)
- the oldest message has waited `max_wait` (default 12 hours, at most 23)
- an operator drains the queue

A bundle bigger than `max_quilt_bytes` is sealed on its own straight away (5.6). If the quilt that's filling already holds messages from the same thread, the sealer closes that quilt first, so the thread's run of `seq` stays in order. Otherwise the filling quilt stays open.

Quilts are chained, so the sealer finishes `encoded` for one quilt before it freezes the next. That's when the next quilt learns `prev_blob_id`. Registering and storing can overlap across quilts, but the certify and `announce` transactions run in chain order, because the cap's head only moves one link at a time. So a quilt stuck before `certified` holds up the rest, and alerts should fire on it.

Every `directory_interval` (default 24 hours) the sealer adds a directory bundle, one `quilt.dir.<bucket>` patch per bucket, to the next quilt (5.11).

v0.3 split each gateway into shards, each with its own queue and on-chain head. v0.4 drops them. Shards let a gateway announce in parallel and kept directories small, but one owned cap announces fast enough for any single gateway's volume (6.2), and directory buckets keep lookups small without splitting the queue. The cost is that every quilt mixes all of a gateway's threads, which readers already handle with filters and per-thread pointers.

The sealing state machine is stored durably so a crash at any step can resume safely:

| State | Reached when | On retry |
|---|---|---|
| `frozen` | The message set is fixed and `quilt_seq` assigned | Nothing to redo |
| `encoded` | Quilt bytes are built and the blob ID computed | Rebuilding from the frozen set gives the same blob ID |
| `registered` | `register_blob` has executed and the Blob object ID is saved | Look up the saved digest before resubmitting |
| `stored` | Slivers are on a quorum of storage nodes and confirmations are collected | Re-upload missing slivers |
| `certified` | The `certify_blob` + `announce` PTB has executed | Look up the saved digest before resubmitting |
| `done` | `sealed` items are on the feed and the live cache is updated | Nothing to redo |

The sealer registers each blob as a permanent blob for `retention_epochs`, which defaults to 26. `announce` refuses a deletable one (5.8).

It keeps each Blob object while the quilt is stored, because extending storage needs it and it's the on-chain catalog of live quilts. Once the quilt's end epoch has passed, the data is gone and the Blob object serves no purpose, so the sealer burns it. That returns most of its storage deposit, about 0.002 SUI a quilt, which is most of `register_blob`'s gas (M0 measures how much). Without burning, that SUI stays locked for good: about 2,900 SUI a year at 2.5 million messages a day. The quilt chain and `QuiltSealed` events don't depend on the Blob object, so burning loses nothing a reader needs.

The gateway uploads straight to storage nodes with the Walrus client. Gateways short on bandwidth can use a Walrus upload relay instead. Walrus erasure-codes each quilt into slivers, one primary and one secondary for each of its 1,000 shards, and the uploader sends each storage node the slivers for the shards it holds. Slivers come to about 4.7 times the quilt's size: a full quilt is 24 MiB of data, at symbol size 118, and about 118 MB of slivers. At 2.5 million messages a day, about 140 quilts, a gateway pushes about 16 GB a day of slivers, plus each blob's metadata to every node. Through an upload relay it sends only the quilts, about 3.5 GB a day, and the relay does the encoding and the fan-out.

### 7.4 Treasury and sponsorship

The relay server uses two keys. The sealer key holds the `GatewayCap`, pays WAL and gas for quilts, owns the Blob objects and signs the URL proof (7.2). A sponsor key pays gas for users' thread transactions. The ingest service holds no key. The sealer key signs every announcement, so unlike v0.3's offline operator key it's online, and it lives in a KMS.

- A pool of gas coins lets several transactions run at once.
- Alerts fire on SUI and WAL balances and on daily spend.
- `/v1/sponsor` takes transaction-kind bytes with session auth (7.2). The authenticated sender must be the transaction's sender, so quotas count against the right address. It checks that every command calls only the package's `thread` functions (MakeMoveVec and pure inputs are also allowed), then sets the gas data, signs as sponsor and returns the bytes for the user to sign. It enforces per-address quotas and a daily spend cap.
- Nothing in the `thread` module deletes storage (6.1). So a user can't have a deposit sponsored and then collect its rebate in a transaction they pay for themselves.
- Sponsorship isn't tied to the home gateway. Each gateway chooses which thread transactions it sponsors. The public gateway sponsors any call to the package's `thread` functions, within its quotas.
- Signing goes through a trait. Development uses keys from a file or environment, and production uses a KMS.

### 7.5 Indexer

The indexer follows checkpoints over gRPC. It keeps `QuiltSealed` events from every gateway it indexes, along with Thread and `gateway` module events. By default the relay server indexes every gateway that announces a quilt, and operators can restrict that to an allowlist. It also follows those gateways' feeds, which give it each message's QuiltPatchId without reading `quilt.meta`.

When events aren't available, it backfills from chain state. For each `GatewayCap` it reads the head and walks the `prev_blob_id` chain through each quilt's `quilt.meta` patch. The Blob objects owned by each cap holder's address are a second catalog it can check the chain against.

It stores quilt meta, filters and message locations, and serves `/v1/quilts` and `/v1/search`. It can also cache the patches it has read. It compares each `quilt.meta` with its event and flags any quilt where they differ (5.8).

Searching someone else's indexer tells them which tags you're interested in. Clients that care can download a gateway's quilt filters and test them locally.

### 7.6 Retention

Each gateway advertises its retention in `/v1/info`. Our default is 26 epochs, about one year. Walrus lets you prepay at most 53 epochs, about two years.

Renewal is the gateway's job. Users never renew anything themselves. Each gateway picks a renewal policy and advertises it in `/v1/info`:

| Policy | Meaning |
|---|---|
| `none` | Quilts expire after `retention_epochs` |
| `until` | The gateway renews quilts until the date it gives in `sealing.renewal_until` |
| `paid` | The gateway renews a quilt while any thread in it has paid for longer retention, off protocol (7.7) |

Renewing extends each Blob before it expires and pays for storage again. Each extra year costs about 94% of the original WAL, with no second write fee. A quilt mixes many threads, so a gateway can't renew one thread alone. Under `paid`, every thread in a renewed quilt keeps its messages too. A gateway that sells a lot of long retention can seal paying threads into their own quilts.

Extending a Blob needs the Blob object, so only its owner, the gateway, can renew it. A gateway that shuts down should keep renewing until its quilts' current end epochs pass, and then either transfer its Blob objects to another operator or wrap them as Walrus shared blobs, which anyone can fund.

We don't use Walrus storage pools in v1.

### 7.7 Abuse controls, quotas and pricing

Sending is free for users, so limits matter. The relay server has:

- per-address message and byte quotas, per-thread rate limits, and a global daily spend budget
- thread creation quotas and a sponsorship spend cap
- an optional allowlist, for example membership of any Armature OU or tribe
- the 16 KiB envelope limit
- `max_bundle_bytes` per message, attachments included, and every bundle byte counted toward the daily byte quota

A gateway may charge for its API in compute units. The protocol doesn't move money. It only standardizes how a gateway tells clients what it charges and when they've run out:

- `/v1/info` has a `pricing` object. `model` is `free`, `metered` or `subscription`. A metered gateway lists units per request and per KiB for each endpoint, its free allowance if any, how it identifies the payer (`api_key`, `address` or both) and a sign-up URL.
- Paid requests carry `Authorization: Bearer <key>`. A gateway that bills by address uses the envelope sender or the `RequestAuth` sender instead.
- Every response carries `Quilt-Units` with the units charged, and `RateLimit-Policy` and `RateLimit` headers in the IETF HTTP RateLimit format.
- Out of allowance gives `402 payment_required`. Too fast gives `429 rate_limited` with `Retry-After`.
- A gateway charges before it accepts a message, never after. Sealing an accepted message is never conditional on payment.

Reading history straight from Walrus and Sui never touches a gateway, so users can always read their own history without paying any gateway. Users who don't want to pay a gateway can move their threads to one that's free (5.12), or pay their own gas for thread transactions.

The public gateway is free. Addresses cost nothing to make, so its limits have to bound what all of them together can cost, not just each one:

- Each address may send 30 messages a minute in bursts, and at most 500 messages and 5 MB a day. The 5 MB covers messages and attachments together, so one full-size attachment uses a whole day's quota. An address at its caps costs us about $0.002 a day at the rates in 11.
- A global daily budget caps what the gateway spends on quilts and sponsorship. Once it's spent, the gateway refuses free traffic with 429 `rate_limited`, starting with the addresses with the least history, so a flood of new addresses can't push the bill past the budget.
- Apps can sign up for an API key. A key's quota is larger, shared by the app's users, and the app deals with its own users' abuse. An address calling without a key gets the per-address limits above.
- It sponsors thread transactions only for addresses that pass a cheap check: some on-chain history, a minimum SUI balance it doesn't spend, or membership of an Armature OU or tribe. Within that, at most 10 new threads a day per address, under a daily sponsorship cap. A thread's deposits are never refunded (6.1), and at about $0.01 a thread, creation is the costliest thing to abuse.

That's deliberate: heavy senders pay a gateway or run their own.

### 7.8 Operations

Metrics:

- queue depth and oldest message age
- feed followers, and feed lag
- seal latency per state
- quilts per day, units per quilt and messages per quilt
- SUI and WAL spent, and balances
- ingest rate, and rejects by reason
- sponsor spend
- compute units charged, by endpoint

The server has health and readiness endpoints, structured logs and tracing.

Several ingest instances can run behind a load balancer. Only one sealer works at a time, enforced with a Postgres advisory lock. `seq` assignment per thread is serialized the same way.

2.5 million messages a day averages about 29 messages a second. Each ingest instance should handle at least 300 a second to cover peaks. At that volume the sealer finishes a 24 MiB quilt about every 10 minutes.

### 7.9 Reference implementation

The relay server is written in Rust with tokio and axum, and stores its state in Postgres through tokio-postgres. It's one binary. Its roles, `ingest`, `live`, `seal` and `index`, can run together or be split across machines that share one database. One sealer runs at a time, under a Postgres advisory lock. [crates/server/README.md](../crates/server/README.md) lists what it implements and what it doesn't yet.

```
crates/
  protocol/   BCS types, records, digests, tags, Bloom filter, quilt planner. No I/O.
  chain/      Sui and Walrus adapters: Sui GraphQL, transaction building and signing, the Walrus publisher.
  server/     The relay binary.
move/         The shared Move package.
sdk/ts/       TypeScript SDK, with a mock gateway for development.
spec/         This document and the registry.
examples/     The example quilt, which serves as test vectors, and a demo app.
```

The dependency tree is kept short, and every crate comes from crates.io:

- **No Sui or Walrus SDK crates.** BCS, Sui transactions and signatures are written in `protocol/` and `chain/` and tested against vectors.
- **Reaching Sui.** Sui is read and written through its GraphQL API.
- **Storing quilts.** Quilts are stored through a Walrus publisher's HTTP API, and read through an aggregator.

Moving to gRPC, or to direct uploads to storage nodes through the upstream crates (`walrus-core`, `walrus-sdk`, `sui-rpc`), is still possible later.

Configuration is TOML, with environment overrides. The files in `config/` cover each run mode:

```toml
[gateway]
network = "testnet"
package_id = "0x..."           # the shared package, or from a deployment.json
gateway_id = "0x..."           # this gateway's GatewayCap
max_wait = "12h"
max_quilt_bytes = 25165824     # 24 MiB
retention_epochs = 26
renewal = "none"               # renewal isn't built yet
directory_interval = "24h"
dir_buckets = 1
feed_retention = "14h"
message_retention = "7d"
roles = ["ingest", "live", "seal", "index"]

[limits]
max_envelope_bytes = 16384
max_bundle_bytes = 5000000     # envelope plus attachments
chunk_bytes = 4194304
clock_skew = "5m"
messages_per_minute_per_address = 30
messages_per_day_per_address = 500
bytes_per_day_per_address = 5000000

[sui]
graphql_url = "https://graphql.testnet.sui.io/graphql"
sealer_key_file = "sealer.key" # owns the cap, pays gas, signs the URL proof
thread_cache = "10s"
armature_package_id = "0x..."  # enables the ou and members-ou scopes
ou_refresh = "10s"

[walrus]
mode = "publisher"             # or "localnet", with mock Blobs
publisher_url = "https://..."
aggregator_url = "https://..."

[http]
listen = "0.0.0.0:8080"
public_url = "https://gateway.example"
cors_origins = ["https://app.example"]

[database]
url = "postgres://..."
```

Still to come: the `sponsor` role (7.4), `daily_budget` and `[pricing]` (7.7), following other gateways' feeds (`[index]`), and the conformance suite (12).

## 8. Client SDK (TypeScript)

The SDK runs in browsers and Node. It builds on @mysten/sui, @mysten/seal and @mysten/walrus, and implements the protocol natively, checked against the shared test vectors (14.2, question 2). Encryption doesn't need WASM: @mysten/seal is TypeScript, and AES-256-GCM is in WebCrypto. WASM comes in only through zstd, which browsers don't ship, and the Walrus SDK's erasure coding, which only direct reads from storage nodes need. It works with any conforming gateway.

The example below is the target API. [sdk/ts/README.md](../sdk/ts/README.md) documents what's built today. Most of it is, with a few differences:

- `subscribe` takes an object of handlers rather than a single callback.
- These aren't built yet: `gatewayKeys`, `indexerUrl`, the `source` history option, creating `ou`-scoped threads, `moveGateway`, `threads.rebuild` and `discover`.

```ts
const client = new VoidwireMsgClient({
  sui,                         // Sui client (gRPC or GraphQL)
  seal,                        // SealClient
  wallet,                      // signs transactions and personal messages
  gatewayUrl: 'https://gateway.example',  // where new threads are homed. Defaults to the public gateway. Users can enter another
  gateways: { '0x...': 'https://other.example' },  // optional, URLs the app already knows for other gateway IDs
  gatewayKeys: { '0x...': 'api key' },  // optional, for gateways that charge
  indexerUrl: 'https://indexer.example',  // optional, any indexer
  readGatewayUrl: 'https://reader.example', // optional, read through this gateway instead of each thread's home
  aggregatorUrl: 'https://aggregator.example',
  outbox: indexedDbOutbox(),   // persisted outbox
});

await client.connect();        // one wallet prompt: a Seal session key that also authenticates to gateways (5.2)

const threadId = await client.threads.create({ members: [alice, bob] });  // one transaction: the ID is derived first, so the first key goes in with it (5.4)
const ouThreadId = await client.threads.create({ scope: { ou: ouId }, gateway: otherGatewayId });
await client.threads.addMembers(threadId, [carol]);
await client.threads.removeMembers(threadId, [carol]);   // rotates the key
await client.threads.moveGateway(threadId, newGatewayId); // starts a new term (5.12)

const { msgId, position } = await client.messages.send(threadId, { text: 'gm' }); // position is provisional until sealed
await client.messages.send(threadId, { text: 'fleet plan', attachments: [file] });
client.outbox.on('sealed', ({ msgId, quiltPatchId }) => { /* ... */ });

const unsubscribe = client.messages.subscribe([threadId], (msg) => render(msg));
const page = await client.messages.history(threadId, { before: '0.41', limit: 50, source: 'auto' });
const blob = await client.attachments.download(msg, 0);   // checks digests and the plaintext hash
const rebuilt = await client.threads.rebuild(threadId);   // from Sui and Walrus only (5.11)

const quilts = await client.discover({ address, ou, thread, from, to });
const info = await client.gateways.info('https://other.example'); // its gateway ID, formats and limits
client.gateways.remember(info.gateway, 'https://other.example');
```

The SDK finds a thread's home gateway ID in `Thread.gateways` and caches it, along with that gateway's `GatewayCap` head. Nothing on chain gives a gateway's URL, so the SDK keeps a map from gateway ID to URL. It starts with the public gateway and adds any URL the user enters, any the app configures, and any it learns from a `wrong_gateway` error. It adds a URL only after `/v1/info` at that URL reports the ID with a valid proof from the cap's owner (7.2). It reads `/v1/info` once per gateway and won't send a format the gateway doesn't accept. If it has no URL for a thread's home gateway, it asks the app, which asks the user.

The SDK publishes only to the home gateway. For reads it uses whatever source the app configures: the home gateway by default, any other gateway or indexer, or Walrus directly. Since home gateways publish a public feed, any gateway that follows it serves unsealed messages too.

### 8.1 Sending

The SDK encodes, compresses, encrypts and signs the message as in 5.2 and 5.3, naming the thread's home gateway. It always uses the thread's latest key version, and fetches the DEK through Seal if it isn't cached. If a rotation is due, if an OU thread's key is behind the OU's epoch, or if it can't decrypt the latest key version, it rotates first (5.4).

For attachments it builds the chunks first, as in 5.10, so their digests can go in the envelope.

It writes the envelope and any chunks to the outbox before posting. Until the gateway accepts it, it resends the same bytes, and a 409 `duplicate` returns the original position. The gateway answers a resend it has already accepted before it checks the clock, so an old envelope is fine for that. If the gateway never accepted it and its `created_at_ms` is now more than 5 minutes old, the answer is `expired`. The SDK then signs it again with a new time and the same `msg_id`, which takes a wallet prompt if the session has run out. A 409 `wrong_gateway` means the thread moved. The SDK re-reads the Thread object and re-signs for the new gateway (5.12). A 409 `msg_id_taken` means another sender used the ID first, which random IDs make all but impossible by accident. The SDK picks a new `msg_id` and sends again.

It keeps the message in the outbox until it's sealed. If it isn't sealed within the gateway's `max_wait_ms` plus a grace period, the SDK flags the gateway and resubmits it with the same `msg_id`. A gateway that dedupes the resend but still doesn't seal it is reported to the user, whose admins can move the thread (5.12).

A zkLogin session goes only to gateways that list `zklogin` in `accepts.wallet_schemes`. For any other, the SDK reports which gateway doesn't take it, so the app can say so and its admins can move the thread (5.2). Under a zkLogin session, a gateway's `expired` or `bad_signature` on the delegation means the login has lapsed. The SDK drops the session, keeps the message in the outbox, and asks the user to sign in again.

### 8.2 Reading

Live messages arrive as WebSocket frames, and the SDK verifies and decrypts them before they reach the app. Recent history comes from the home gateway by default, paged by position. An app can read from any other gateway instead. If that gateway follows the home gateway's feed, it sees each message as soon as it's accepted, and otherwise once it's sealed.

The SDK can also read history without trusting any gateway. The quick way is to take each message's pack and slot from the feed's `sealed` items or an indexer, and fetch the packs from any aggregator. Without those, it lists a gateway's quilts for a time range, tests each quilt's filter with the thread's tag, and reads the matches. When no gateway or indexer is available at all, `threads.rebuild` follows the chain from each term's `GatewayCap` as in 5.11. Either way the SDK verifies and decrypts every message itself.

The SDK handles versions and names it doesn't know as 5.9 says. It skips unknown record types, reads only the link prefix of an unknown `meta` or `dir` version, and shows unknown content kinds, unknown kind versions and unknown envelope versions as unsupported messages in their place.

Attachments download lazily. The SDK fetches a chunk by its QuiltPatchId, checks its digest against the envelope, decrypts it with the file key and checks the plaintext hash once the whole file is in.

For every message the SDK checks:

- the position, as in 5.5: the stored `gateway` is the Thread object's gateway for that term and matches `envelope.gateway`, the term was still open, and once sealed, that gateway announced the quilt holding it. Until then the position is shown as provisional
- the envelope signature and the delegation, with the wallet signature checked by its scheme and the delegation still valid at the effective time (5.2, 5.5). A zkLogin wallet signature is checked as Sui saw it in the effective time's epoch (below)
- that the sender was a member of the thread at the message's effective time (below)
- the cipher's AAD, which binds the header to the ciphertext
- that the content is within 64 KiB once decompressed (5.3)
- that it hasn't already shown the same `(sender, msg_id)` at an earlier position (5.5)

Readers don't take the gateway's word for membership, or for when a message arrived. They check the sender at the message's effective time (5.5). The SDK takes `announced_at_ms` from the `QuiltSealed` event itself: every sealed message comes with the `tx_digest` of its announcement, from a gateway, the feed or an indexer, and the SDK reads that transaction's event from Sui. It never takes the value from whoever served the message. For a `members` thread, the sender passes if one of their periods on the Thread object covers that time. That's one object read and needs no events. For an `ou` thread the SDK checks `is_governance_member` now, and uses the OU's events when that's false. For a `members-ou` thread the sender passes if one of their periods covers that time, or if they were on the board of an OU whose attachment period covers it, checked as on an `ou` thread. A message that fails is shown as from a non-member. One the SDK can't check is shown as unverified, not hidden. That happens when an `ou` thread needs events and no source is available, when the scope is unknown, when the wallet signed with a scheme v1 doesn't know, and when a zkLogin sender's epoch has no history source (5.2).

A zkLogin wallet signature is checked in five steps (5.2):

1. Map the message's effective time to its Sui epoch `E`.
2. Take `E`'s reference checkpoint. `epoch(epochId: E) { checkpoints(last: 2) }` returns a past epoch's last two. For the current epoch, ask for the epoch in the same query as the check, and use the answer only if it's still `E`.
3. Run Sui GraphQL `verifySignature` over the signed text as a personal message, scoped to that checkpoint.
4. Cache the answer per wallet login and epoch. Once one signature of a login has passed for `E`, another from the same login and address passes for `E` if its ephemeral signature checks, which the SDK checks locally. A multisig holding zkLogin has no such shortcut, and is cached per signature and epoch.
5. Don't cache a refusal for the current epoch, since Sui may still add the provider's key.

A signature that passes shows as verified. If `E` is past `max_epoch`, the login had ended by then: the message shows as unverified, as with an expired delegation, and the SDK asks no source. A signature the source refuses for any other reason fails. With no source for `E`'s history, the message shows as unverified. The SDK takes a Sui GraphQL endpoint as a setting, with Mysten's public service as the default. Any source that gives the same answer will do.

Reading by patch ID through an aggregator trusts the aggregator to return every patch, but not to get the content right, since every message is signed. Reading the whole quilt and checking it against its blob ID removes that trust too.

### 8.3 Keys

DEKs are cached in memory, with optional encrypted persistence.

Login takes one wallet prompt. The SDK creates a Seal session key, the wallet signs Seal's message, and the SDK uses that key both to fetch thread keys from Seal and as its `seal-session` delegation to gateways (5.2). When Seal's TTL runs out, one more prompt renews both. Apps that would rather prompt less often can use a `session` delegation for gateways, which lasts up to 7 days, and prompt for Seal only when a thread key isn't cached. One delegation works with every gateway.

A zkLogin wallet's session ends at the end of its signature's `max_epoch`, if that comes before the delegation's expiry. For a multisig it's the lowest `max_epoch` among the zkLogin members that signed. The SDK reads `max_epoch` from the signature, estimates when that epoch ends as the current epoch's start plus the epoch length once for each epoch left, caps the session there, and renews before the cap. A user who signs in late in the login's last epoch gets a short session. The session can also end early, when Sui drops the provider key, and the SDK learns that from the gateway (8.1).

On OU-scoped threads the SDK checks `ou::encrypt_epoch` before sending, and rotates first if it has moved. On any thread it rotates first when `rotation_due` is set. It encrypts each new DEK to the Seal key servers the registry lists (5.4).

## 9. Security and trust model

| Party | Can | Can't |
|---|---|---|
| Home gateway | See sender, thread, members, IP address, timing and size. Delay messages up to `max_wait` or drop them, including after accepting them. Set a sealed message's time up to 24 hours before its announcement. Refuse service | Read content. Forge or change messages. Hide a drop from the sender, whose SDK resubmits and reports it. Reorder a thread without the equivocation showing in its chain. Date a message after its announcement, or more than 24 hours before it. Keep a thread when its admins move it, or add to it once the old term has closed |
| Other gateways | See everything public. Announce their own quilts. Follow any feed and serve any thread, live or sealed, to its members | Accept messages for, or announce valid positions in, a thread that doesn't name them |
| Indexers | Withhold or misreport quilts. Learn which tags a client searches for | Forge messages. Hide a missing message from a reader who checks `seq` |
| Public | Read every feed item, quilt and event: ciphertext, sender, thread ID, gateway, timestamps, which message each one replies to, key version, sizes and the number and sizes of attachment chunks, from the moment a message is accepted. Test whether a thread, address or OU appears in a quilt | Read content, or attachment names, types and content |
| Removed member | Decrypt messages under key versions they cached before removal | Get any key from Seal after removal. Decrypt messages sent after the rotation |
| An app the user signs in to | Read every thread the user is in, and send as them in any of them through any gateway, until the session expires. Every app uses the one package, so a session isn't limited to the app that asked for it | Act after the session expires. Sign transactions or move funds |
| Seal key servers | Release keys to anyone the policy approves | Decrypt alone, when the threshold is above one |
| Walrus | Fail to serve data before its end epoch, if enough storage nodes fail | Change data without detection, because blob IDs commit to content |
| Package publisher (our upgrade multisig) | Change the rules for every gateway in a future package version, after the notice period | Change existing messages or quilts |
| Sui history source, for zkLogin senders | Misreport whether a zkLogin login was valid in an epoch, so a reader that trusts it shows a forged zkLogin message as verified, or a real one as failed. It's trusted as the full node that serves `QuiltSealed` events is | Affect keypair senders. The reader's local check of an ephemeral signature (8.2) takes nothing on trust |

Threats and mitigations:

| Threat | Mitigation |
|---|---|
| Spam on a free service | Quotas, membership checks, spend caps, optional billing |
| Replayed messages | Dedupe on `msg_id`, the clock-skew window, delegation expiry |
| A `msg_id` reused by another sender, to break a quilt or shadow a message | A gateway never accepts a `msg_id` twice, and answers `msg_id_taken` (7.2) |
| Envelope replayed to another gateway | `envelope.gateway` is signed, and gateways only accept their own threads |
| A signature reused between message and request | Each has its own domain separator |
| Filter pollution | The gateway computes every tag from data it has verified |
| Hostile gateway minting a cap | A gateway's quilts count only for threads that name it on chain |
| URL that claims to be another gateway | `/v1/info` carries a proof signed by the cap's owner, and the SDK checks it against the owner on Sui before it publishes (7.2) |
| A delegation signed on one network used on another | Both delegation types name the package, whose ID differs on every network (5.2) |
| Relay or follower lying about unsealed positions | Positions are provisional until sealed, and the sealed quilt wins |
| Stolen sealer key, which holds the `GatewayCap` | It can announce quilts for that gateway. Readers still verify every message's signature, and equivocation is provable. The key lives in a KMS, and the operator moves its threads to a new gateway if it's lost |
| Stolen gateway key, draining funds | Separate sealer and sponsor keys, spend caps, KMS |
| A Seal session key used as a gateway delegation | It's checked against the shared package's ID, so one made for another app's package is refused. It expires with Seal's TTL |
| Home gateway refuses to serve reads | Any gateway following its feed serves live and unsealed messages, and any gateway, indexer or Walrus serves sealed history |
| Gateway goes away or holds a thread hostage | Admins move the thread. History stays on Walrus until its end epoch, and a gateway that shuts down hands its Blobs on (7.6) |
| Gateway accepts a message from a non-member | Readers check membership at the effective time themselves (8.2) |
| Gateway backdates a message, for a removed member or with an expired session key | `announce` records the Sui clock, and readers check the sender at the effective time, at most 24 hours before the announcement (5.5) |
| A zkLogin ephemeral key leaks after its `max_epoch` | Readers check at the message's effective epoch, so the key can't sign later messages. A gateway colluding with the thief can still backdate by up to 24 hours, as with any expired delegation (5.2, 5.5) |
| An OAuth provider's signing key leaks | Someone who also knows a user's account ID and salt can sign as that user until Sui drops the key, which is zkLogin's own exposure on Sui. Readers check against the keys Sui held at the time, so the exposure ends when Sui drops the key (5.2) |
| The Sui history source lies or is wrong | A reader can ask a second source, or verify for itself from Sui's key history (5.2) |
| Old gateway adds to a thread after it moved | The old term closes 5 minutes after the next one starts (5.12) |
| Stale keys after a member is removed or leaves | A removal rotates in the same transaction. A leave marks a rotation due, and gateways refuse messages until the next sender rotates (5.4) |
| A member leaves and picks the next key | `leave` supplies no key (6.1) |
| A member stores a key nobody can open, or rotates without end | The package checks the new ciphertext's Seal identity, key versions live in a Table so the Thread can't fill up, and an SDK that can't decrypt the latest key rotates again (5.4) |
| Oversized content or dictionary aimed at readers | Readers stop at 64 KiB of content and refuse dictionaries over 1 MiB (5.3) |
| Sponsor's deposits collected as rebates | The `thread` module never deletes storage (6.1) |
| Gateway swaps or drops attachment chunks | Chunk digests are in the signed envelope, and chunk AAD binds each chunk to its message and position |
| Gateway leaves messages out of `quilt.meta` or the directory | `seq` is contiguous per term, so gaps show, and senders resubmit what never seals |
| Gateway rewrites history in the quilt chain | Each `quilt.meta` commits to the previous blob ID, and `GatewayCap.head` only moves forward |
| `quilt.meta` that disagrees with the announcement | The event is the record that counts. Readers and indexers that have both compare them, and a mismatch is proof against the gateway (5.8) |
| Gateway deletes a quilt before its end epoch | `announce` refuses deletable blobs (5.8) |
| Malicious package upgrade | Multisig, a 14-day notice period, and a public changelog |

Ciphertext stays public for the whole retention period, so a key compromised later exposes everything already stored under that key.

## 10. Persistence

| Data | Where | How long |
|---|---|---|
| Unsealed messages | The home gateway's queue and feed, gateways following the feed, and senders' outboxes | Up to `max_wait` (12 hours on the public gateway) |
| Feed | The home gateway, and anyone who relays it | At least `feed.retention_ms` |
| Sealed messages | Walrus quilts | Until the end epoch, one year by default, longer if renewed |
| Attachments | Chunk patches in the same quilt as their message | Same as the message |
| Quilt chain and thread pointers | `quilt.meta` patches, plus `GatewayCap.head` on Sui | Patches last as long as their quilt. The cap is permanent |
| Thread directory | `quilt.dir.<bucket>` patches, one set a day per gateway | As long as their quilt |
| Filters | `QuiltSealed` events and `quilt.meta` patches | Events need an archive or indexer once full nodes prune them. Patches last as long as the quilt |
| Quilt catalog | Blob objects owned by each gateway's sealer address | As long as they aren't burned |
| Thread keys, membership and gateway history | Thread objects on Sui | Permanent |

A message stays readable as long as its quilt hasn't expired, the Seal key servers are running and the Thread object exists. It doesn't need its gateway to still exist.

## 11. Cost model

The model is for one gateway and assumes:

- 1,800-character messages, about 1.4 KB each once compressed and signed (5.5), packed into patches (5.6). A zkLogin sender's are about 2.3 KB, so storing them costs about 60% more
- quilts sealed at 24 MiB, about 17,900 messages, or when the oldest message has waited 12 hours
- one year of retention (26 two-week epochs)
- prices on 2026-12-18 of $0.54 for SUI and $0.022 for WAL (sources disagree on WAL)
- Walrus mainnet prices of 116,356 FROST per unit per epoch for storage and 211,557 FROST per unit to write
- Sui gas measured on mainnet transactions

Per full quilt, 24 MiB at symbol size 118:

| Item | Amount | USD |
|---|---|---|
| Walrus storage and write, 174 units | 0.563 WAL | $0.0124 |
| `register_blob` | 0.00209 SUI | $0.0011 |
| `certify_blob` and `announce` | 0.00024 SUI | $0.0001 |
| Total, for about 17,900 messages | | $0.0136 |

By volume:

| Messages/day | Sealed by | Messages/quilt | Units | Average wait | Quilts/yr | SUI/yr | WAL/yr | $/month | $/year | $/million |
|---|---|---|---|---|---|---|---|---|---|---|
| 100 | 12-hour timer | ~52 | 63 | 6.1 h | 704 | 1.6 | 144 | $0.34 | $4.04 | $110 |
| 2,500 | 12-hour timer | ~1,250 | 71 | 6 h | 730 | 1.7 | 168 | $0.38 | $4.61 | $5.05 |
| 100,000 | Full | ~17,900 | 174 | 2.2 h | 2,035 | 4.7 | 1,146 | $2.31 | $27.77 | $0.76 |
| 2,500,000 | Full | ~17,900 | 174 | 5 min | 50,872 | 118 | 28,652 | $57.86 | $694 | $0.76 |

The 100-a-day row comes from simulated random arrivals. The others are computed from the fill rate and the column math in 5.6, including a `quilt.meta` of about 820 KiB in a full quilt. Below about 36,000 messages a day quilts seal on the timer, two a day, and the cost is about $4 to $5 a year whatever the volume. Above it they seal full, and the cost is about $0.76 per million messages.

These assume about four messages per thread in each quilt, and repeat senders. If every message brought 11 new filter tags, quilts would close at the 50,000-tag cap, about 4,500 messages, and 2.5 million a day would cost about $1,780 a year.

Most of the SUI column is the deposit on each quilt's Blob object. It comes back when the sealer burns the Blob after the quilt expires (7.3), so the SUI spent for good is a small part of it. M0 measures the split.

Thread creation adds an estimated 0.01 to 0.02 SUI per thread, to be measured in M0.

Several gateways each pay their own fixed costs. Traffic split between gateways fills quilts more slowly, so a small gateway sits nearer the 12-hour-timer rows than a large one.

Attachments cost the bytes they add. The quilt's symbol size is chosen to fit everything in it (5.6), so each extra MB adds about 4.3 units, about $0.0003 for a year. A 250 KB image costs about $0.00008 and a 5 MB file, the default limit, about $0.0015. Every column in a quilt has the same width, but packs widen with the columns, so a large file doesn't leave the other columns mostly empty.

The daily directory rides in the next quilt and costs its bytes, at the same rate. Splitting it into buckets doesn't change its size, only how much a reader fetches.

The model leaves out off-chain costs:

- hosting for the gateway, Postgres and the indexer
- bandwidth
- Sui gRPC and archive access
- any fees mainnet Seal key servers charge

The WAL price matters most, because WAL is about 90% of the bill. Each extra $0.01 on the WAL price adds about $290 a year at 2.5 million messages a day. Two years of retention costs about 1.97× the WAL line.

Quilts fill by bytes, so compression matters. Without it a stored message is about 2.4 KB instead of 1.4 KB, and quilts above the timer rows cost about 1.7 times as much.

v0.4 stored one message per patch. A quilt then held about 650 messages and billed 69 units, and 2.5 million messages a day cost about $8,660 a year, against about $694 now.

## 12. Testing

The Rust protocol crate generates test vectors for records, envelopes, content kinds, chunks, digests, AAD, stored messages, packs and slots, request auth, `quilt.meta`, directories, tags, filter bits and quilt plans, and the TS SDK checks them in CI. That's what keeps the two implementations in step, and it's what other implementations test against. Vectors live in `spec/vectors/`, one folder per name and version.

zkLogin vectors are taken from testnet with the epoch and reference checkpoint each one is checked at (5.2): a signature valid in its epoch, one past `max_epoch`, one beyond the 30-epoch limit, one whose provider key Sui dropped, a multisig holding zkLogin, and two signatures of one wallet login.

The conformance suite in `crates/conformance` takes a gateway's URL and a funded test wallet. It runs on testnet and checks the API, error codes, WebSocket and feed frames, `seq` rules, sealing within `max_wait_ms`, quilt layout and announcements. Anyone can run it against any gateway.

| Test | What it checks |
|---|---|
| Property tests | The filter's false positive rate matches its target, and the quilt planner agrees with walrus-core, including bundles with attachments and oversize bundles |
| Version skew | A v1 reader handles unknown record types, versions, kinds, principals, filter types and extensions as 5.9 says, reads the link prefix of a newer `meta`, and keeps thread order |
| Rebuild | With every gateway and indexer offline, `threads.rebuild` returns every sealed message in `(term, seq)` order from Sui and Walrus, across a gateway move and a change of directory bucket count, and reports gaps that were planted |
| Feed | A follower that disconnects for `max_wait` catches up on every unsealed message, and a gateway relaying a feed serves the same items |
| Gateway move | A thread moved mid-conversation keeps order, the outbox re-signs for the new gateway, and the old gateway seals what it accepted |
| Time checks | A quilt announced late moves its messages' effective time, a sender removed in between shows as a non-member, and a message past a closed term is ignored |
| Conformance | The suite passes against the relay server, and fails against planted faults: wrong `seq`, an accepted message never sealed, a broken chain |
| Move unit tests | Derived thread IDs and the key check in `create`, membership periods, admins, scopes, rotation with `expected_version` and `rotation_due`, `seal_approve`, cap minting, thread moves, `announce` with its clock and blob checks, and version gating |
| Sealer crash tests | Killing the process in every state still finishes the quilt, without duplicating or losing it |
| End-to-end tests | The full flow on Sui testnet and Walrus testnet, with two gateways. `announce` takes a Walrus `Blob`, which lives on the Sui network Walrus runs on, so Sui localnet can't be paired with Walrus testnet. Localnet runs use mock Walrus and Armature packages with the same types and accessors. Testnet epochs last one day, which makes expiry and renewal easy to test |
| Load test | 2.5 million messages a day with a daily traffic swing |
| Fuzzing | The record and envelope decoders, request auth, and the ingest endpoint including multipart bundles |

## 13. Milestones

| Milestone | Scope | Done when |
|---|---|---|
| M0 Protocol | Finalize formats, the registry, frozen identifiers and test vectors, zkLogin vectors from testnet among them. Shared Move package with `GatewayCap`, scopes and version gating on localnet, against mock Walrus and Armature packages. Measure thread costs, event gas and cap update gas. Confirm Seal identities survive upgrades, pin the Seal SDK version and its session key message for `seal-session`, and confirm the testnet Seal key servers. Measure gas for burning an expired Blob | Vectors pass in Rust and TS, and costs are measured |
| M1 Gateway core | Ingest with bundles, queue, feed, sealer state machine with chaining and oversize quilts, register, certify and announce on testnet, bucketed directories, metrics | Quilts seal on testnet in chain order and survive crash tests |
| M2 SDK v0 | One-prompt login, gateway URLs, sponsored thread transactions, sending with an outbox, attachments, live stream, membership checks, gateway history | The demo app runs on the SDK and sends files |
| M3 Trustless reads | Indexer across gateways, feed following and relaying, chain backfill, filter search, Walrus patch reads, `threads.rebuild` across terms | History is readable with every gateway and indexer offline |
| M4 Scale, ops and openness | Several ingest instances, renewals, quotas, metering headers, spend caps, KMS signer, dashboards, conformance suite, a second gateway run by someone else on testnet, thread moves | The load test passes at 2.5 million a day, and a second gateway passes conformance |
| M5 Mainnet | Audit of the Move package and protocol, mainnet package publish with our upgrade multisig, public gateway launch, docs, public release under the license chosen by then | Public release |

Phase 2 covers:

- private threads, with encrypted headers, keyed tags salted by time window, and OU tag keys that Seal releases to OU members. Keyed tags stop the gateway linking a thread across windows, so per-thread pointers and directories will need another design there
- edits, redactions, reactions and thread metadata (content kinds `edit`, `redact`, `reaction` and `thread-meta`)
- forwarding attachments without uploading them again
- binary fuse filters
- on-chain payment for gateway compute units

## 14. Open questions

Questions keep their numbers from v0.3 when they move from 14.1 to 14.2, so references stay valid.

### 14.1 Open

12. What's the final name? It has to be settled before M0 ends, because the identifiers in Appendix B are frozen then.

### 14.2 Decided

| # | Question | Decision |
|---|---|---|
| 1 | License | None for now. One must be chosen before the public release in M5, since without one nobody else can legally run our code |
| 2 | SDK implementation | Native TypeScript, checked against the shared test vectors, with WASM modules only for zstd and Walrus erasure coding. Encryption needs no WASM (8) |
| 3 | One wallet prompt at login | Yes. Gateways accept the Seal session key's signature as a `seal-session` delegation (5.2, 8.3) |
| 4 | New members read history from before they joined | Yes. Keys rotate only on removal |
| 5 | Public metadata at launch | Acceptable. Sender, thread, gateway and timing are public, from acceptance onward because of the feed. Content and attachments are not. Private threads stay in phase 2 |
| 6 | Who renews storage | The gateway. It advertises a renewal policy, and may sell longer retention off protocol (7.6) |
| 7 | Readers check membership themselves | Yes, at the message's effective time, from the Thread object (5.5, 8.2) |
| 8 | Gateway bonds | Not now |
| 9 | Shards | Removed, along with the `Gateway` object. A gateway's only on-chain object is its `GatewayCap` (6.2, 7.3) |
| 10 | OU scope only for board-governed OUs | Yes for launch. Scopes take their parameters as bytes, so new ones, such as delegated voting power above an OU-set threshold, come in package upgrades (6.1) |
| 11 | Walrus storage pools | Not used |
| 13 | Attachment limit | A message and its attachments fit in 5 MB together by default, as `max_bundle_bytes` (5.10) |
| 14 | Thread directory on Sui | No. It stays on Walrus, split into buckets so a reader fetches one small patch (5.11) |
| 15 | Reply structure | `reply_to` is public, in the signed envelope, so gateways and indexers can serve a thread's full reply structure and single reply chains. Content and attachments stay private (5.2, 7.2) |
| 16 | Who holds the upgrade multisig | We do, as the package publisher. A later move to `additive` or immutable is ours to announce (6.3) |
| 18 | Curated gateway list | None on chain. Apps default to the public gateway and let users enter another URL (8) |
| 17 | Who governs dot-free names | The shared spec repo, which will be public. Its maintainers approve additions by pull request. Dot-free names pick kinds of thing (record types, content kinds and so on), never threads or channels, which are object IDs (5, 5.9) |
| 19 | Public unsealed feed | Yes. Home gateways publish every accepted message, and each message's QuiltPatchId once sealed (7.2) |
| 20 | Receipts | Removed, with the cap's receipt keys. A sealed quilt's positions are vouched for by its gateway's cap, and unsealed positions are provisional. Senders lose signed proof of acceptance, which had no enforcement venue without bonds (5.5) |
| 21 | Attachments and the public gateway's quota | The 5 MB a day covers messages and attachments together. No separate attachment quota (7.7) |
| 22 | Thread creation in one transaction | Yes. A thread's ID is derived from a shared `ThreadRegistry` and the creator's key, so the first key goes in with `create` (5.4, 6.1) |
| 23 | zkLogin wallets | In v1, checked as Sui saw them in the epoch of the message's effective time, through a Sui GraphQL service that keeps history (5.2, ADR 0002) |
| 24 | Seal key servers | Seal's defaults: Mysten Labs' two open servers on testnet. Mainnet's are chosen before launch (5.4, registry) |
| 25 | Renewal `forever` | Withdrawn. Gateways offer `none`, `until` or `paid` (7.6) |
| 26 | Light clients | Not in v1. Clients use an indexer (3) |
| 27 | Trustless rebuild speed | A rebuild from Sui and Walrus alone walks quilts one after another, about 140 `quilt.meta` patches back to the day's directory at 2.5 million messages a day. Acceptable, since readers normally use the feed or an indexer (5.11) |
| 28 | Cost at volume | Pack messages, many to a patch, and seal quilts at 24 MiB. About $0.76 per million messages at volume, against about $9.50 with one message per patch (5.6, 11) |
| 29 | Public gateway limits | 500 messages and 5 MB a day per address, a global daily budget, larger quotas through app API keys, and sponsorship only for addresses that pass a check (7.7) |
| 30 | One thread for OUs and addresses together | Yes: scope `members-ou`, with up to 8 OUs whose boards are checked live, beside listed addresses. Only admins manage it (6.1) |

## Appendix A. Limits and constants

| Constant | Value | Source |
|---|---|---|
| Walrus shards | 1,000 | Mainnet system object |
| QuiltV1 grid | 334 rows × 667 columns | RS2 encoding on 1,000 shards |
| Quilt index | At most 10 columns | Walrus SDK |
| Column width | 334 B × symbol size, 2,672 B at symbol size 8 | 334 rows |
| Patches per quilt | At most 666 | Walrus QuiltV1 |
| Full quilt | 24 MiB of bundles, about 18,000 messages, by default | This spec (5.6) |
| Smallest pack | One column or 16 KiB, whichever is larger | This spec (5.6) |
| Filter | At most 50,000 distinct tags per quilt | This spec (5.7) |
| Default chunk size | 4 MiB | This spec |
| Default bundle limit | 5 MB per message, attachments included | Relay server default |
| Name length | At most 64 bytes | This spec |
| Request auth window | 60 seconds | This spec |
| Envelope clock skew | 5 minutes | This spec |
| Longest gap between receipt and announcement | 24 hours | This spec (5.5) |
| Longest `max_wait_ms` | 23 hours | This spec (7.1) |
| Term close | 5 minutes after the next term starts | This spec (5.12) |
| Content limit | 64 KiB once decompressed | This spec (5.3) |
| Dictionary limit | 1 MiB | This spec (5.3) |
| URL proof lifetime | 7 days | This spec (7.2) |
| Furthest `max_epoch` of a zkLogin signature | 30 epochs after the epoch it's checked in | Sui protocol config, `zklogin_max_epoch_upper_bound_delta` (5.2) |
| Dedupe memory | 7 days after sealing | This spec (7.2) |
| Upgrade notice period | 14 days | This spec |
| Fixed metadata per blob | 64,032,000 B (about 61 MiB) | Encoding formula, matched against 25 mainnet blobs |
| Minimum billed blob | 63 units | Same |
| Walrus epoch | 2 weeks on mainnet, 1 day on testnet | |
| Longest prepaid storage | 53 epochs | |
| Walrus storage price | 116,356 FROST per unit per epoch | Mainnet, 2026-12-18 |
| Walrus write price | 211,557 FROST per unit | Mainnet, 2026-12-18 |
| Sui pure argument | 16,384 B | Protocol config |
| Sui transaction | 131,072 B | Protocol config |
| Sui event | 256,000 B | Protocol config |
| Events per transaction | 1,024 | Protocol config |
| Sui reference gas price | 100 MIST | Mainnet |
| Sui storage price | 7,600 MIST per byte | Mainnet |
| Sui storage rebate | 99.99% | Mainnet |
| `register_blob` net gas | 2,086,878 MIST | 22 mainnet transactions without blob metadata |
| `certify_blob` net gas | 130,598 MIST | 19 mainnet transactions without blob metadata |

## Appendix B. Frozen identifiers

These are fixed when M0 ends and never change afterwards, even if the product is renamed. Changing any of them would invalidate every signature or record that used it. [registry.md](registry.md) repeats them alongside the names.

| Identifier | Value |
|---|---|
| Record magic | `0x534d` ("SM") |
| Record framing format | `1` |
| Domain separator prefix | `voidwire-msg/v1/` |
| Domain separators | `envelope`, `request`, `chunk`, `gateway-url`, `tag/thread`, `tag/address`, `tag/ou`, `ou-thread` |
| Delegation text first line | `Voidwire Msg session` |
| Pack patch names | `p` followed by a decimal pack index |
| Chunk patch names | `m` followed by base64url(`msg_id`), `.` and a decimal index |
| Special patch names | `quilt.meta`, and `quilt.dir.` followed by a decimal bucket |
| WebSocket subprotocol | `voidwire-msg.v1` |
| Feed subject prefix | `voidwire-msg.v1.` |
| HTTP headers | `Quilt-Auth`, `Quilt-Units` |
| API path prefix | `/v1/` |
| `/v1/info` protocol field | `voidwire-msg` |
| Move modules | `gateway`, `thread`, `version` |
