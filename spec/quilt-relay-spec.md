# Quilt Relay: batched, encrypted messaging on Walrus and Sui

| | |
|---|---|
| Status | Draft v0.4 |
| Date | 2026-12-18 |
| Name | "Quilt Relay" is a working name. The protocol identifiers in Appendix B are frozen at the end of M0 whatever the final name is |
| Deliverables | Protocol spec and registry, Rust relay server (the reference gateway), TypeScript client SDK, one shared Sui Move package. No license yet (14) |

## 1. Summary

Quilt Relay is an open messaging protocol for Sui apps. It stores end-to-end encrypted messages on Walrus instead of on Sui. Clients encrypt and sign each message, then hand it to a gateway. A gateway is an independently run service with a message queue that relays messages live and publishes them to Walrus. Anyone can run one. Every gateway uses the same Move package, the same record formats and the same API, so a client built for one gateway works with all of them.

A gateway's only on-chain presence is a `GatewayCap` it mints for itself, with no permission needed. The cap's object ID is the gateway's ID. The cap points at the gateway's newest quilt, and only its holder can announce quilts under that ID. Endpoints, status and everything else about a gateway live off chain.

A gateway buffers messages and writes them to Walrus in batches called quilts, one message per patch. A quilt is sealed when it's full (about 650 messages) or when its oldest message has waited 12 hours.

When the gateway seals a quilt it emits one Sui event with the quilt's blob ID and a Bloom filter of every thread, address and Armature OU that appears in it. Indexers and clients use the filter to skip quilts that don't concern them, so nobody has to download everything.

The gateway pays all Sui gas and Walrus storage, and renews storage, so users never need SUI or WAL. A gateway may charge API compute units for access. We run a free public gateway with low rate limits. Live delivery goes through the gateway over WebSockets, and Walrus is the archive.

Each thread has one home gateway at a time, recorded on its Thread object. The home gateway accepts and orders the thread's new messages. Thread admins can move a thread to another gateway, and its history stays readable. The home gateway only governs publishing. It publishes every message it accepts on a public feed, and later which quilt each one landed in, so any gateway, indexer or client can serve or read a thread, live or sealed.

Attachments ride in the same quilt as their message, as extra patches. Every patch holds one typed, versioned record. Every choice between kinds of thing is a string name, never a BCS or Move enum, so new record types, message kinds and options can be added without breaking clients that don't know them yet.

Each quilt's manifest points back to the gateway's previous quilt and to the previous quilt holding each thread. The `GatewayCap` points at the newest quilt and the newest thread directory. That lets anyone with the thread key rebuild a thread in order from Sui and Walrus alone, with every gateway offline.

With 1,800-character messages and one year of retention, the on-chain cost is about $9.50 per million messages.

### 1.1 Changes in v0.4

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

### 1.2 Changes in v0.3

- Gateways are the unit of operation. Each one registers a `Gateway` object on Sui with its receipt keys, endpoints and shard heads. All gateways share one Move package. (Replaced in v0.4 by `GatewayCap`.)
- Threads name their home gateway, which is the only one that publishes for them. Ordering is by `(term, seq)`, and a thread can move between gateways. Reads aren't tied to the home gateway (5.12).
- No enums anywhere. Record types, content kinds, auth methods, principals, filters, scopes, ciphers and compression are string names (5, 5.9). Names come from a registry, and third parties use reverse-DNS names without asking anyone (spec/registry.md).
- Every struct that may grow ends in an `ext` list, and `StoredMessage` keeps the envelope and receipt as opaque bytes, so a reader can order a message whose envelope version it doesn't know (5.5, 5.9). (Receipts were removed in v0.4.)
- `~meta` and `~dir` have a frozen prefix, so a reader always follows the quilt chain, even across new versions (5.9).
- Envelopes name their gateway, which stops a sealed envelope being replayed to another gateway (5.2).
- The API is fully specified: JSON conventions, request authentication, error codes, WebSocket frames, compute-unit pricing and capability discovery (7.2, 7.7).
- Compression dictionaries are named by their Walrus blob ID and hash instead of a number (5.3).

### 1.3 Changes in v0.2

- Every patch is a typed `Record` with versioning rules (5.6, 5.9).
- Message content is typed by kind, with a length-prefixed body so unknown kinds can be skipped (5.3).
- Attachments are in v1, stored as chunk patches in the same quilt as their message (5.10).
- `~meta` links quilts into a chain per shard and per thread. A `ShardHead` object on Sui and a daily directory make threads rebuildable from data alone. (Shards were removed in v0.4.)

### 1.4 Terms

| Term | Meaning |
|---|---|
| Gateway | A service run by one operator: ingest API, message queue, public feed, live delivery, sealer and publisher, and optionally a transaction sponsor and an indexer. Identified by the object ID of its `GatewayCap` |
| `GatewayCap` | The gateway's only on-chain object. Minted by the gateway itself, with no permission needed. Holds the head of its quilt chain, and announcing a quilt requires it (6.2) |
| Relay server | Our Rust implementation of a gateway (7.9) |
| Public gateway | The gateway we operate. Free, with low rate limits. The SDK's default |
| Home gateway | The gateway that accepts and orders a thread's new messages. The last entry in `Thread.gateways`. It governs publishing only. Reads can go through any gateway (5.12) |
| Term | The index of a home gateway in `Thread.gateways`. Starts at 0 and goes up by one on each move |
| Feed | A home gateway's public stream of the messages it accepts and the quilts they land in (7.2) |
| Indexer | Anyone who follows `QuiltSealed` events and serves quilt catalogs and search. May be part of a gateway or run separately |
| Package | The one Move package every gateway and client uses (6) |
| Package publisher | Us. We publish the package and hold its upgrade multisig (6.3) |
| Name | A lowercase string that picks a type, kind or option, as defined in 5 |

### 1.5 What's normative

Sections 5, 6, 7.1, 7.2 and 8.2 are the protocol. A gateway, indexer or client that follows them interoperates with every other one. In those sections "must", "should" and "may" carry their RFC 2119 meanings. Everything else describes our reference implementation and deployment, and other implementations may differ. Names and numbers that other implementations depend on are listed in [registry.md](registry.md) and in Appendix B.

## 2. Background

### 2.1 Why batch messages into Walrus quilts

Storing a message directly in a Sui object locks about 7,600 MIST of storage deposit per byte, so a 1,800-character message costs about 0.0165 SUI, and at 2.5 million messages a day that's millions of dollars a year. Walrus is far cheaper per byte, but only in bulk.

Walrus bills by encoded size in 1 MiB units, and every blob carries about 61 MiB of fixed metadata however small it is. A single message stored as its own blob costs the 63-unit minimum. A quilt packs many small files, called patches, into one blob, and each patch can still be read on its own through its QuiltPatchId. Packing 650 messages into one quilt spreads that fixed cost, so a full quilt bills 69 units, only 6 more than an empty one.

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
- Cost stays near $10 per million messages from about 1,300 messages a day up to at least 2.5 million a day.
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

The Thread object names the home gateway's ID (`Thread.gateways`), and only the holder of the `GatewayCap` with that ID can announce quilts for it (6.2). Nothing on chain says where a gateway is. The SDK publishes through a gateway URL: the public gateway by default, or one the user enters, and it checks that the URL's `/v1/info` reports the thread's home gateway ID before it sends (8). It can read from any gateway, indexer or straight from Walrus. No gateway has to know about any other.

### 4.1 Message lifecycle

1. The SDK reads the thread's home gateway from the Thread object. It encrypts each attachment with a new file key and splits it into chunk records. It compresses the content with zstd, encrypts it with the thread key and signs the envelope, which names the gateway and lists the chunk digests, with a session key the user's wallet has authorized.
2. It posts the envelope and its chunks to the home gateway as one bundle and keeps a copy in a local outbox.
3. The gateway checks that it is the thread's home gateway, then checks the signature, the sender's membership and the chunk digests, assigns the thread's term and a sequence number within that term, commits the bundle to its queue and returns that position.
4. The gateway publishes the message on its feed. It and any gateway following the feed push it to subscribed members over WebSocket. Attachments come from the home gateway until the quilt is sealed.
5. When the queue is full, or its oldest message has waited 12 hours, the sealer builds a quilt with each bundle kept together, and stores it on Walrus. It then registers and certifies the quilt on Sui and, in the same transaction, announces it with its `GatewayCap`, which emits `QuiltSealed` and moves the cap's head to the new quilt.
6. The gateway publishes each message's QuiltPatchId on its feed. The SDK drops the message from the outbox.
7. The quilt stays readable until its storage end epoch. The gateway renews it as its retention policy says (7.6).

A message moves through `queued` (client outbox), `accepted` (the gateway answered 202, position provisional), `sealed` (has a QuiltPatchId, position final) and finally `expired`.

## 5. Protocol

Every struct is BCS-encoded. Hashes are BLAKE2b-256 unless stated otherwise. Domain separators are ASCII strings starting with `quilt-relay/v1/`, and `‖` means concatenation. `Address` is 32 bytes, and holds either a Sui address or a Sui object ID.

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
| `msg_id` | 16 random bytes | Chosen by the client. A resend reuses the ID, so the gateway can dedupe |
| Patch identifier | base64url(`msg_id`), 22 characters | The message patch's name in the quilt |
| Chunk identifier | base64url(`msg_id`) ‖ "." ‖ decimal chunk index | An attachment chunk's patch name, for example `AbC...xyz.3` |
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
    session_key_scheme: String,  // "ed25519"
    session_public_key: Vec<u8>,
    expires_at_ms: u64,
    wallet_signature: Vec<u8>,   // Sui personal-message signature over the delegation text
}
```

The signing digest is `blake2b("quilt-relay/v1/envelope" ‖ BCS(envelope without auth))`. A session key signs the digest with its scheme. A wallet signs it as a Sui personal message.

Wallets prompt for every signature, so signing each message with the wallet isn't usable in practice. Instead the wallet signs one delegation when the app connects, and a session key signs messages after that.

Seal needs a session key too, authorized by its own wallet-signed message. So that login takes one prompt, the default auth type is `seal-session`: the SDK creates the Seal session key, the wallet signs Seal's message once, and the same key and signature serve both Seal and every gateway. The verifier rebuilds Seal's exact message from the `SealDelegation` fields, in the format of the Seal SDK version the registry pins, and checks the wallet signature over it. It must also check that `package_id` is the shared package, so a Seal session key made for another app's package can't be used here. The delegation expires at `creation_time_ms + ttl_min` minutes. Seal caps that TTL, at 30 minutes in current SDKs, so the SDK renews it with one prompt when it runs out, and that renews both at once. M0 confirms the message format, the cap, and that the Seal SDK lets the session key sign other data.

Auth type `session` is a longer-lived delegation, up to 7 days, that is ours alone. An app that wants fewer prompts over a long session can use it, at the cost of a second prompt whenever it needs Seal. The wallet signs a readable text message so users can see what they're approving. The spec fixes the exact template so any verifier can rebuild it from the `Delegation` fields:

```
Quilt Relay session
Version: <version>
Address: <sender, 0x-hex>
Session key: <session_key_scheme>:<session_public_key, base64>
Expires: <expires_at_ms as ISO 8601 UTC>
```

A delegation isn't tied to one gateway. It authorizes a key, and anything that key signs names its own audience: an envelope names its gateway, and a request names its gateway and path (7.2).

Rules:

- The encoded envelope is at most 16 KiB in v1. Chunks are separate records and don't count toward it.
- The signature covers `gateway`, so a sealed envelope can't be replayed to a different gateway.
- The signature covers `chunks`, so the gateway can't swap, drop or add a chunk without the bundle failing to verify.
- `reply_to` is plaintext, so gateways, indexers and anyone reading the feed can build a thread's reply structure without the thread key. Nobody checks that it names a real message: a reader that can't find the target in the thread shows the message as a reply to a missing message.
- `created_at_ms` must be within 5 minutes of the gateway's clock.
- A `session` delegation lasts at most 7 days. A `seal-session` delegation lasts as long as Seal allows.
- The gateway rejects expired delegations. Readers check that `created_at_ms` is before the delegation's expiry.
- A gateway rejects an envelope with an unknown `version`, `cipher`, `compression`, `Auth.type` or critical `ext` entry, with `unsupported` (7.2). It advertises what it accepts in `/v1/info`.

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

If zstd output is smaller than the input, the SDK sends the compressed bytes and sets `compression` to `"zstd"`. Otherwise it's `"none"`. On 1,800-character English text we measured about 2.1× without a dictionary and about 3× with a trained one. Compression barely changes the Walrus bill for full quilts, but it roughly halves bandwidth for everyone.

The SDK encrypts with the envelope's `cipher`. For `aes-256-gcm` that's the thread key for `key_version` and a random 12-byte nonce. The AAD is BCS of the header fields, `version` through `ext`, which binds the plaintext header to the ciphertext.

Compression always runs on one message at a time. If two messages shared a compression context, the length of one could leak the content of the other.

Dictionaries are trained on public text only. Each one is stored on Walrus and named in the envelope by its blob ID and its blake2b digest. Anyone may publish one, and a reader checks the digest before using it. A dictionary has to be stored at least as long as the messages that use it, and a reader that can't fetch it can't read those messages. The registry lists dictionaries the SDK knows about, and gateways that renew storage should renew the dictionaries their quilts use.

### 5.4 Thread keys

Each thread has a list of 32-byte data keys (DEKs). The Thread object stores each one Seal-encrypted, indexed by `key_version`. The Seal identity for a key is `thread_id ‖ u32_le(key_version)`. Seal key servers release key shares only when the thread's `seal_approve` succeeds, which requires current membership (6.1).

Removing a member always appends a new key version in the same transaction, and senders always use the latest version. Quilts are public, so a removed member who cached an old DEK can still decrypt the messages that used it. Rotation makes sure no message sent afterwards uses a key they had.

OU-scoped threads also rotate when the OU's `encrypt_epoch` advances. Armature bumps that epoch whenever board members are removed. Each key version records the OU epoch it was created under, and the SDK won't send under a version whose epoch is stale. Instead it rotates first, which any current member can do.

Keys belong to the thread, not the gateway, so moving a thread to another gateway doesn't rotate anything.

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

Each message patch holds one `StoredMessage`, wrapped in a `Record` (5.6). The envelope is kept as bytes, so a reader can order a message by its position even when it doesn't know the envelope's version.

Nothing signs the fields after `envelope` on their own. They're the gateway's word, and what backs that word is where they end up: only the holder of the `GatewayCap` can announce a quilt under the gateway's ID (6.2), so a sealed quilt's positions are vouched for by its gateway on chain. A reader accepts a stored message's position only when all of these hold:

- The quilt holding it was announced by `gateway`: a `QuiltSealed` event from that gateway names its blob ID, or the quilt is on that gateway's chain, walked back from `GatewayCap.head` (5.6).
- `gateway` equals `Thread.gateways[term].gateway`, and equals `envelope.gateway`.
- `msg_id` and `thread_id` in the envelope match the patch name and the quilt's `ThreadEntry`, and the entry lists the message at this `seq`.

Before sealing, the feed and the gateway API serve the same `StoredMessage`. The sender's signature already makes the content authentic, but the position and `received_at_ms` are provisional until the quilt is announced. A reader shows such a message as accepted. If a relayed feed and the sealed quilt disagree, the quilt wins.

A gateway's announcements form one chain (6.2). Two different messages at the same `(thread, term, seq)` in that chain are proof, on chain, that the gateway equivocated, and the SDK reports it.

A gateway can accept a message and never seal it, and the sender holds no signed proof of acceptance. The SDK notices when a message isn't sealed within the gateway's `max_wait_ms` plus a grace period, resubmits it and reports the gateway (8.1). With no bonds (14.2), the remedy is reputation and moving the thread.

A typical stored message is about 1.4 KB with compression and about 2.3 KB without. That's about 160 bytes of header, 260 bytes of session auth, 55 bytes of position and 20 bytes of record framing, plus the ciphertext. Either size fits in one quilt column at symbol size 8, where a column holds 2,672 bytes. Each attachment adds about 36 bytes per chunk to the envelope and about 190 bytes to the content, plus the chunks themselves.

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
| `message` | 1 | `StoredMessage` (5.5) | base64url(`msg_id`) |
| `chunk` | 1 | `AttachmentChunk` (5.10) | base64url(`msg_id`).index |
| `meta` | 1 | `QuiltMeta`, one per quilt | `~meta` |
| `dir` | 1 | `Directory` (5.11), one per bucket | `~dir.` ‖ decimal bucket, for example `~dir.0` |

On mainnet the QuiltV1 grid is 334 rows by 667 columns. Each patch takes whole columns, every column in a quilt has the same width, and the index takes at most 10 columns. The sealer plans quilts with the same column math as walrus-core.

The sealer places bundles, never single patches. A bundle is a message and all of its chunks, and it always lands in one quilt. A quilt is full when the next bundle wouldn't fit without raising the symbol size above the target, which defaults to 8. That works out to about 645 messages of typical size once `~meta` takes its columns. Bigger messages and attachments take more columns, which lowers the count.

A bundle too big for an empty quilt at the target symbol size, roughly 1.5 MB at symbol size 8, goes into a quilt of its own whose symbol size fits it. Mixing it into a normal quilt would widen every column, so the whole quilt's bill would grow with it (11).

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
    msg_ids: Vec<[u8; 16]>,     // this thread's messages in this quilt, in seq order
    ext: Vec<Extension>,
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

Because each `~meta` names the blob before it, a gateway's quilts form one hash-linked chain. A blob ID commits to the quilt's content, so nobody can change an earlier quilt or reorder the chain without changing every blob ID after it. The newest link is on Sui in `GatewayCap.head` (6.2).

With 650 messages across 100 threads and the worst-case filter, `~meta` comes to about 36 KB, or 14 columns at symbol size 8. About 17 KB of that is thread entries and the rest is the filter.

### 5.7 Relevance filter

Each message adds up to 14 principals to its quilt's filter. The gateway derives every tag itself from data it has already verified, so a sender can't pollute the filter.

| Class | Principals for each message | Tag |
|---|---|---|
| Thread | The message's thread | `blake2b("quilt-relay/v1/tag/thread" ‖ thread_id)` |
| Address | Every member if the thread has 9 or fewer, otherwise just the sender | `blake2b("quilt-relay/v1/tag/address" ‖ address)` |
| OU | The thread's OU scope, plus up to 3 OUs the sender claims, each checked with `is_governance_member` | `blake2b("quilt-relay/v1/tag/ou" ‖ ou_id)` |

The gateway builds a `bloom` filter like this:

- It inserts each distinct tag once. Call the number of distinct tags n.
- The filter has m = 16.7 × n bits, rounded up to a whole byte, and k = 12. That gives about a 1% chance that a reader testing 30 tags gets a false positive on any given quilt.
- For each tag it computes h = blake2b(salt ‖ tag). It reads h1 as a u64 from bytes 0 to 8 and h2 as a u64 from bytes 8 to 16, with the low bit set. Bit positions are (h1 + i × h2) mod m for i from 0 to k − 1.
- The worst case is 650 messages × 14 tags = 9,100 tags, or about 18.6 KiB. Real quilts repeat threads and senders, so they're usually much smaller.

New filter types, such as binary fuse filters, which are about 15% smaller, get new names. A reader that meets a filter type it doesn't know treats the quilt as a possible match.

New principal types get their own tag class. The registry gives each one a domain separator `quilt-relay/v1/tag/<type>` and the layout of its ID, so existing tags never change.

v1 tags are plain hashes, so anyone can test whether a given thread, address or OU appears in a quilt. Private threads in phase 2 switch to keyed tags.

### 5.8 QuiltSealed event

The gateway emits this event by calling `gateway::announce` with its `GatewayCap`, in the same PTB as `system::certify_blob`. The same call moves the cap's head to the new quilt (6.2).

```move
public struct QuiltSealed has copy, drop {
    gateway: ID,                 // the GatewayCap's ID
    blob_id: u256,
    blob_object_id: ID,
    end_epoch: u32,
    quilt_seq: u64,
    prev_blob_id: Option<u256>,
    dir_buckets: u16,            // number of ~dir patches in this quilt, 0 if none
    meta_version: u16,
    first_received_ms: u64,
    last_received_ms: u64,
    message_count: u32,
    filter_type: String,
    filter: vector<u8>,          // BCS of the filter type's struct, as in Filter.data
    ext: vector<u8>,             // BCS of Vec<Extension>, empty in v1
}
```

`announce` takes `&Blob` and reads the blob ID, end epoch and certified epoch from it. It aborts if the blob isn't certified, so an event can't point at a blob that was never stored. It takes `gateway` from the cap's ID, so the event can't name a different gateway.

A pure argument is capped at 16,384 bytes, so the filter goes in as up to 7 chunks. The PTB combines them with MakeMoveVec and the Move function concatenates them. A transaction is capped at 131,072 bytes, which leaves room for about 114 KB of filter, or roughly 55,000 tags.

Events don't add storage cost. On localnet, an event of up to 16 KB cost the 1,000-unit minimum, which is 0.0001 SUI at mainnet's reference gas price. A 112 KB event cost 2,260 units. M0 should re-check these numbers on testnet.

Anyone can mint a `GatewayCap` and announce quilts with it, so an event proves only that its gateway stored the quilt. Readers count a gateway's quilts for a thread only in the terms the Thread object names that gateway (5.5). Indexers may still keep an allowlist of gateways they index.

Events aren't part of live object state, and reading old ones takes an indexer or archive. The same data is in each quilt's `~meta` patch, `GatewayCap.head` points at the newest quilt, and the gateway's sealer address owns Blob objects for all of its quilts. So the full index can be rebuilt from chain state and Walrus alone.

### 5.9 Versioning

Every format here has to change over time without stranding old clients, old data or other people's gateways. These rules apply to every struct in sections 5 and 6.

Choices are names, not enums:

- Record types, content kinds, extensions, auth methods, principal types, filter types, ciphers, compression methods and thread scopes are all strings. New ones are added by publishing a new name. Nothing is ever renumbered.
- Every value chosen by a name is followed by length-prefixed bytes, so a reader that doesn't know the name skips exactly that value and keeps reading.

Versions are per object:

| Object | Where its version lives | A reader that doesn't know it |
|---|---|---|
| `Record` framing | `Record.format` | Skips the patch. This is expected never to change |
| Record body | `Record.version`, per type | Skips the patch, except `meta` and `dir`, which it reads up to the end of their link prefix |
| `Envelope` | `Envelope.version` | Shows the message as unsupported, in its place, using its stored position |
| `Delegation`, `SealDelegation` | Their `version` fields. `Delegation`'s is also in the signed text | Treats the message as unverifiable |
| Content kind | `Content.version`, per kind | Shows the message as unsupported, in its place |
| Request auth | `RequestAuth.version` (7.2) | Gateway answers `unsupported` |
| Move objects and events | Not versioned per object. See 6.3 | |

When to bump a version:

- Optional new fields go in `ext`, with `critical` false. No version change.
- A new field that a reader must understand to use the object correctly goes in `ext` with `critical` true. A reader that doesn't know it treats the object as unsupported, as in the table above. No version change.
- A version goes up only when the existing fields change layout or meaning.

Frozen prefixes keep the chain walkable:

- In every version of `meta`, the fields from `gateway` through `threads` keep the v1 layout, and so does `ThreadEntry`. A new version may only change what comes after `threads`. A reader that doesn't know the version decodes the prefix and keeps following both the gateway chain and the thread chain.
- In every version of `dir`, the fields from `gateway` through `threads` keep the v1 layout, and so does `DirectoryEntry`.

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
2. It splits the file into chunks of `chunk_bytes` (default 4 MiB) and encrypts each one with the file key, using the envelope's cipher. The AAD is `"quilt-relay/v1/chunk" ‖ msg_id ‖ u16_le(index)`, so a chunk can't be moved to another message or position.
3. It encodes each chunk as a `Record`, hashes it to get its `chunk_digest` and lists the digests in `envelope.chunks`.
4. It puts the file key, name, MIME type, size, plaintext hash and chunk range in an `AttachmentRef` inside the encrypted content.

The file key sits inside the message's ciphertext, so only thread members can read the file. The gateway sees the number and sizes of chunks, but not names, types or content. Giving each file its own key also means a future forwarding feature can share one file without sharing the thread key.

When the gateway receives a bundle, it checks that every chunk's digest matches the signed `envelope.chunks` before it accepts the bundle. A reader checks the same digests after fetching, and checks the plaintext hash after decrypting.

Chunking doesn't change how many columns a file takes. It exists so clients can fetch and resume large files in parallel pieces, and so the gateway never holds a huge single upload in memory.

A whole bundle, the envelope plus every chunk, is at most `max_bundle_bytes`, advertised by each gateway. Our default is 5 MB, so a message and all its attachments fit in 5 MB together, and a file is at most two chunks. Bundle bytes count toward the byte quotas in 7.7.

### 5.11 Rebuilding a thread

Normally a reader never needs this section. The home gateway's feed publishes the QuiltPatchId of every message as it's sealed, and indexers keep those mappings (7.2). This section is how a thread member rebuilds a thread's full history, in order, from Sui and Walrus alone, when no gateway or indexer is available. Nothing in it depends on any gateway's database or on an event archive. The reader needs the Thread object, for keys, membership and gateway history, the `GatewayCap` for each term, and the quilts.

Each quilt's `~meta` holds a `ThreadEntry` for every thread it contains, and that entry points at the previous quilt from the same gateway holding the same thread. Following those pointers visits only quilts that hold the thread.

Once a day each gateway also writes a directory of where every thread it serves last appeared, so a reader doesn't have to walk the whole chain to find a thread that's been quiet for months. The directory is split into `bucket_count` patches by thread ID (5.1), all in one quilt. A reader fetches only the one bucket that holds its thread. A small gateway uses one bucket. A large one picks enough buckets to keep each patch small, for example 64 buckets for a million threads gives patches of about 1.1 MB.

```rust
struct Directory {               // type "dir", version 1, patch ~dir.<bucket>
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

The directory goes through the sealer as one bundle of all its buckets. A small one rides in the next quilt. A large one gets its own quilt, since 12,500 threads come to about 900 KB. `announce` records which quilt holds it, and its bucket count, in `GatewayCap.directory` and `GatewayCap.dir_buckets`. A gateway can change its bucket count at any directory, and readers always use the count recorded with the directory they read.

To rebuild a thread:

1. Read the Thread object. `gateways` lists each term's gateway, newest last.
2. For the newest term, read that gateway's `GatewayCap`. It gives the newest quilt, the newest directory and its bucket count.
3. Walk back from the newest quilt through `prev_blob_id` until you reach the directory's `as_of_quilt_seq`. That covers at most about a day. Each quilt's filter tells you whether to read its thread entries.
4. If the walk didn't find the thread, read the thread's bucket of the directory, `~dir.<bucket>`, to get the last quilt that holds it.
5. From there, follow `ThreadEntry.prev_blob_id` backward. Collect `msg_ids` until the pointer is empty, or the next quilt has expired.
6. Repeat steps 2 to 5 for each earlier term, with that term's gateway.
7. Fetch each message patch, and any chunk patches the reader wants, by QuiltPatchId. Verify each message as in 8.2, and check that `thread_id` matches.
8. Order the messages by `(term, seq)`. A gap in `seq` within a term is a message that's missing, either still unsealed or dropped by the gateway.

A gateway writes `~meta` and the directory, so it could leave things out of them. It can't forge or change messages, since each one is signed by its sender. The `seq` check catches omissions, because the last `seq` in the directory and on the feed show what should be there, and a sender whose message never seals resubmits it.

History only reaches back as far as the quilts that haven't expired. When the walk reaches an expired quilt, that term's history ends there. A shut-down gateway's quilts stay readable until they expire, and longer if their Blobs are handed on and renewed (7.6).

### 5.12 Home gateways and terms

Each thread has exactly one home gateway at a time. That gateway is the only one that accepts messages for the thread, and it alone assigns `seq`. Having one sequencer is what keeps `seq` contiguous, so readers can tell when a message is missing.

The home gateway governs publishing only: accepting a message, assigning its `seq` and sealing it. Reading isn't tied to it:

- The home gateway publishes every message it accepts on its public feed, and each message's QuiltPatchId once it's sealed (7.2). Any gateway or indexer may follow the feed and serve any thread to its members, unsealed messages included.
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
2. The old gateway stops accepting the thread when it sees the event. It still seals everything it has already accepted, in the old term. A message it accepts after the move but before it notices keeps the old term, and sorts before every message of the new term.
3. The SDK sees the change through the Thread object or the old gateway's `wrong_gateway` error. It needs a URL for the new gateway: one it already knows, the one in the error, or one the user enters. It re-signs any outbox message the old gateway hasn't accepted, naming the new gateway and keeping the same `msg_id`, and sends it there. A message the old gateway accepted is re-sent only if it isn't sealed in time (8.1).
4. The new gateway starts at seq 1 in the new term.

Gateway status isn't on chain, so moving away from a gateway that shut down is up to the thread's admins, as for any other move. No gateway can hold a thread hostage, since history lives on Walrus and the keys live on Sui. Apps should make both people admins of a direct message, so either can move it.

The end of an old term isn't recorded on chain. A reader learns its last `seq` from the old gateway's feed, its last `ThreadEntry` or its directory. A sender whose accepted message never seals in the old term resubmits it to the new gateway.

## 6. Move package

There is one package, published once and shared by every gateway and client. Its modules are `gateway`, `thread` and `version`. Thread objects, `GatewayCap`s, Seal key identities and the `QuiltSealed` event type all depend on the package, so a thread works with every gateway only because they all use this one.

The package holds as little about gateways as it can: a `GatewayCap` per gateway, and the gateway's ID in each thread's history. There is no registry, status or endpoint on chain.

The package uses no enums. Every choice is a `String` checked against the names the current package version allows, as in 5.9.

### 6.1 thread

```move
public struct Thread has key {
    id: UID,
    version: u64,                // package version gate (6.3)
    creator: address,
    scope: String,               // "members" or "ou"
    scope_data: vector<u8>,      // BCS of the scope's parameters. Empty for "members", the OU's ID for "ou"
    admins: VecSet<address>,
    members: Table<address, MemberInfo>,
    member_count: u64,
    keys: vector<KeyVersion>,
    gateways: vector<GatewayTerm>, // home gateway history. The last entry is current, its index is the term
    created_at_ms: u64,
}

public struct MemberInfo has store {
    added_at_ms: u64,
    added_by: address,
}

public struct KeyVersion has store {
    encrypted_key: vector<u8>,   // Seal ciphertext of the DEK
    created_at_ms: u64,
    ou_epoch: Option<u64>,       // OU encrypt_epoch when created, OU scope only
}

public struct GatewayTerm has store, copy, drop {
    gateway: ID,                 // a GatewayCap's ID
    started_at_ms: u64,
}
```

| Function | Caller | Effect |
|---|---|---|
| `create(scope, scope_data, admins, members, encrypted_key, gateway, clock)` | Anyone | Creates and shares a Thread with key version 0 and term 0 at `gateway`. Aborts on a scope this package version doesn't know |
| `add_members(thread, addresses)` | Admin | Adds members without rotating |
| `remove_members(thread, addresses, new_encrypted_key)` | Admin | Removes members and rotates in one call |
| `leave(thread, new_encrypted_key)` | Member | Removes the caller and rotates |
| `rotate_key(thread, new_encrypted_key)` | Member | Appends a key version |
| `rotate_key_ou(thread, ou, new_encrypted_key)` | OU member | Appends a key version and records the OU's current `encrypt_epoch` |
| `set_gateway(thread, next, clock)` | Admin | Appends a term at `next` |
| `set_gateway_ou(thread, ou, next, clock)` | OU governance member | Same, for OU-scoped threads |
| `seal_approve(id, thread)` | Seal key servers | Aborts unless the caller is a member and `id` names one of this thread's key versions |
| `seal_approve_ou(id, thread, ou)` | Seal key servers | Same check for OU scope, using `ou::is_governance_member(ou, caller)` |

Scopes are how a thread decides who its members are, and they're meant to grow. Each scope is a name with its parameters as bytes in `scope_data`, and has its own approve function and membership check. v1 has two:

| Scope | `scope_data` | Member when |
|---|---|---|
| `members` | Empty | The address is in `members` |
| `ou` | The OU's ID | `ou::is_governance_member(ou, caller)`. Board-governed OUs only |

A later package version adds a scope by accepting its name in `create` and adding its approve function. Existing threads keep their scope and never change behaviour. The first planned addition is a scope for OUs governed by delegated voting, where a member is anyone whose voting power, their own plus what's delegated to them, is at least a threshold the OU sets. It needs Armature to expose voting power and that threshold on chain, so its name and `scope_data` are fixed when it's added. Gateways and readers that meet a scope they don't know treat the thread's membership as unverifiable, and gateways refuse its messages with `unsupported`.

The module emits `ThreadCreated`, `MembersChanged`, `KeyRotated` and `GatewayChanged`. Gateways follow them to keep their membership caches fresh and to notice when a thread moves.

Threads are shared objects, so membership changes go through consensus. Messages never touch the Thread object, so that's not a bottleneck.

Seal checks current membership, so a removed member loses access to every key version, including history they could read before. New members can read all earlier history, by design (14.2).

`MemberInfo.added_at_ms` and the `MembersChanged` events let a reader check that a sender was a member when their message was received (8.2).

OU scope depends on Armature's `ou::is_governance_member` and `ou::encrypt_epoch`. `is_governance_member` is always false on staked OUs, so a staked OU can't scope a thread.

Creating a thread and adding members both lock a storage deposit. Our estimate is 0.01 to 0.02 SUI per thread plus about 0.001 SUI per member, to be measured in M0. Any gateway may sponsor these transactions, and users may also pay for them themselves. Nothing in the package requires a sponsor.

### 6.2 gateway

A gateway's only on-chain object is its `GatewayCap`. Anyone mints one, for themselves, with no permission or registry. Its object ID is the gateway's ID everywhere in the protocol: in `Thread.gateways`, envelopes, stored messages, `~meta` and events.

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
| `transfer(cap, to)` | Cap holder | Moves the cap, and so the gateway, to another address |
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
    ctx: &TxContext,
)
```

`announce` aborts unless `prev_blob_id` equals `cap.head` and `quilt_seq` is `cap.quilt_seq + 1`, so the head only moves forward one link at a time. If `dir_buckets` is above zero, the quilt holds a directory and the cap records it. It depends on the Walrus package for the `Blob` type and its `blob_id`, `end_epoch` and `certified_epoch` accessors.

The cap has `key` but not `store`. It can't be wrapped inside another object, so anyone can always read it by ID to find a gateway's head. It moves only through `gateway::transfer`.

The cap is an owned object, so announcing doesn't need consensus. Rewriting it in each certify transaction should cost almost nothing, because the old copy's storage deposit is refunded at 99.99%. M0 should measure it. Each gateway has one chain, so its announcements run one after another. At 2.5 million messages a day that's one every 22 seconds, well within what one owned object can do. An operator who needs more can run more than one gateway.

The address holding the cap signs every announcement, so it's a hot key and belongs in a KMS (7.4). Whoever holds the cap speaks for the gateway, so a stolen cap can announce quilts with false positions for that gateway's threads. It still can't forge a message, and any reordering shows up as equivocation in the chain (9).

Minting is open. A cap can only announce its own quilts, and readers count them only for threads whose Thread object names it, so a hostile gateway can't affect any thread that didn't choose it. The gas cost is the only spam control. Indexers may index every gateway or only an allowlist.

The module emits `GatewayMinted` and `QuiltSealed`.

### 6.3 version and upgrades

The package starts upgradeable. We publish it, and its `UpgradeCap` is held by our multisig. Because every gateway depends on it, the upgrade policy is part of the protocol:

- Upgrades use Sui's `compatible` policy. Public functions, structs and events keep their signatures. A move to `additive` or to an immutable package is our decision, announced like an upgrade.
- An upgrade is announced at least 14 days ahead with its changelog, except for security fixes.
- `Thread` and `GatewayCap` have a `version` field. Mutating functions abort unless the object's version equals the package's current `VERSION`. After an upgrade, anyone can call `migrate` on a Thread, and the holder on a cap, to bump it. This stops callers using old package versions to get around new rules, as Armature does.
- Read-only checks, including `seal_approve`, don't check the version, so keys stay available while objects migrate.
- Struct and event layouts can't change in a compatible upgrade. New fields on an object go in dynamic fields keyed by registry names, for example `thread.retention`. A new event layout is a new event type, for example `QuiltSealedV2`, and indexers follow both.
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

- hold its `GatewayCap`, and serve its API at a URL it gives out off chain
- check every submission as in 7.2, and accept messages only for threads whose home gateway it is (5.12)
- never refuse a read with `wrong_gateway`, which is a publishing error. A read for a thread homed elsewhere returns what the gateway has, and says whether that includes unsealed messages (7.2)
- assign `seq` contiguous per thread and term
- publish every message it accepts on its feed, in `seq` order per thread, and then the QuiltPatchId of each one once it's sealed (7.2)
- seal every accepted message within the `max_wait_ms` it advertises, plus a grace period of one hour, in quilts laid out as in 5.6
- announce every quilt with its cap as in 5.8, so its chain stays unbroken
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
| GET | `/v1/threads/{thread_id}/messages` | Member | Recent messages by position |
| GET | `/v1/stream` | Member, in the first frame | WebSocket. Subscribe to threads and receive messages and seal notices. Works for any thread on any gateway that offers it |
| GET | `/v1/feed` | None | WebSocket. The gateway's public feed, and any feeds it relays (below) |
| GET | `/v1/quilts` | None | Catalog of sealed quilts with their meta, by gateway and `quilt_seq` |
| POST | `/v1/search` | None | Quilts whose filter matches any of the given tags |
| POST | `/v1/sponsor` | Wallet | Sponsor a thread transaction |
| GET | `/v1/info` | None | Gateway ID, roles, accepted formats, limits, pricing |

Any endpoint may also require `Authorization: Bearer <key>` for billing (7.7). That's separate from the protocol auth in the table.

#### JSON conventions

- Request and response bodies are JSON, except chunk uploads (below).
- BCS values and other byte strings are base64url without padding. Addresses and object IDs are `0x` hex. Blob IDs and QuiltPatchIds use Walrus's own base64url form.
- u64 values are decimal strings. Positions are `"term.seq"` strings.
- Clients and gateways ignore JSON fields they don't know.

#### Request authentication

Endpoints marked Member take a `Quilt-Auth` header holding base64url BCS of the struct below. Everything a gateway serves is already public through feeds and Walrus, so Member auth isn't there for secrecy. It lets gateways apply per-user quotas and billing, and stops them serving reads to people outside a thread. A gateway may waive it.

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
    signature: Vec<u8>,          // session key over blake2b("quilt-relay/v1/request" ‖ BCS(version through issued_at_ms))
}
```

The gateway checks the delegation (5.2), that `gateway` is itself, that `method`, `path` and `body_digest` match the request, that `issued_at_ms` is within 60 seconds of its clock, and that the sender is a current member of the thread in the path. The domain separator differs from every other signed object, so a request signature can never be passed off as an envelope signature, or the other way round. Gateways don't keep nonces. Replaying a read within 60 seconds only returns the same data again.

#### Submitting a message

A submission looks like this:

```json
{ "envelope": "<base64url BCS Envelope>", "ous": ["0x..."] }
```

`ous` lists the OUs the sender claims for the filter. The gateway checks each one before using it.

A message with attachments goes as `multipart/form-data`. The first part is the JSON above, and each following part is one encoded chunk `Record`, in `envelope.chunks` order. The gateway streams chunks to disk as they arrive and only answers once it has every one.

A 202 response, or a 409 with code `duplicate`, carries the message's provisional position:

```json
{ "msg_id": "...", "position": "0.41", "received_at_ms": "1766084400350" }
```

The gateway checks each submission in this order:

1. Decode the envelope and check its version, cipher, compression, auth type, critical extensions and size, and that the whole bundle is within `max_bundle_bytes`.
2. Check that `envelope.gateway` is this gateway, and that this gateway is the thread's home gateway.
3. Check that `created_at_ms` is within 5 minutes of the gateway's clock.
4. Verify the signature, and the delegation if there is one. Then check every chunk against its digest in `envelope.chunks`.
5. Check that the sender is a current member of the thread, under the thread's scope (6.1). A scope the gateway doesn't know gets `unsupported`. This uses a membership cache fed by Thread events, with an object read on a miss.
6. Check that `key_version` is the thread's latest. The previous version is allowed for 60 seconds after a rotation to cover races.
7. Check each OU claim with `is_governance_member`.
8. Dedupe on `(sender, msg_id)`.
9. Apply quotas and billing.
10. Assign `seq` in the current term and commit the `StoredMessage` durably. Only then respond, and publish the message on the feed.

#### Other responses

`GET /v1/messages/{msg_id}`:

```json
{
  "status": "sealed",
  "position": "0.41",
  "record": "<base64url BCS Record>",
  "sealed": { "blob_id": "...", "quilt_patch_id": "...", "tx_digest": "...", "end_epoch": "72" }
}
```

`sealed` is absent while the status is `accepted`.

`GET /v1/threads/{thread_id}/messages?before=0.41&limit=50` returns messages before a position, newest first, and `after=` pages forward:

```json
{
  "messages": [
    { "record": "<base64url BCS Record>", "status": "sealed", "quilt_patch_id": "..." }
  ],
  "includes_unsealed": true,
  "next": "0.12"
}
```

Adding `reply_to=<msg_id>` returns only the replies to that message, oldest first, so a client can load one reply chain without the whole thread. Any gateway or indexer that serves a thread can answer it, because `reply_to` is in the plaintext envelope.

`includes_unsealed` is true on the thread's home gateway, and on any gateway that follows the home gateway's feed and is caught up with it. Otherwise it's false, and the client knows the newest few hours may be missing. `next` is absent at the start of what the gateway holds. Older history comes from Walrus.

`GET /v1/quilts?gateway=0x...&after_seq=40&limit=100` and `POST /v1/search` return quilt summaries. A search body is `{ "tags": ["<base64url>"], "from_ms": "...", "to_ms": "...", "cursor": "..." }`.

```json
{
  "quilts": [{
    "gateway": "0x...", "blob_id": "...", "quilt_seq": "42",
    "prev_blob_id": "...", "end_epoch": "72", "dir_buckets": 1, "meta_version": 1,
    "first_received_ms": "...", "last_received_ms": "...", "message_count": 6,
    "filter": { "type": "bloom", "data": "<base64url>" }, "tx_digest": "..."
  }],
  "next": "<cursor>"
}
```

An indexer that isn't a gateway serves these two endpoints with summaries from every gateway it follows.

`POST /v1/sponsor` takes `{ "sender": "0x...", "tx_kind": "<base64 TransactionKind>" }` and returns `{ "tx_bytes": "<base64>", "sponsor_signature": "<base64>" }`.

#### /v1/info

```json
{
  "protocol": "quilt-relay",
  "api_versions": [1],
  "gateway": "0x<GatewayCap ID>",
  "package": { "original_id": "0x...", "current_id": "0x...", "version": "1" },
  "roles": ["ingest", "live", "seal", "sponsor", "index"],
  "accepts": {
    "envelope_versions": [1],
    "auth": ["seal-session", "session", "wallet"],
    "scopes": ["members", "ou"],
    "ciphers": ["aes-256-gcm"],
    "compression": ["none", "zstd"],
    "request_auth_versions": [1]
  },
  "writes": {
    "record_types": { "message": [1], "chunk": [1], "meta": [1], "dir": [1] },
    "filter_types": ["bloom"]
  },
  "feed": { "ws": "wss://gateway.example/v1/feed", "nats": "nats://feed.gateway.example:4222", "retention_ms": "50400000", "relays": ["0x..."] },
  "sealing": { "max_wait_ms": "43200000", "directory_interval_ms": "86400000", "dir_buckets": 1, "retention_epochs": 26, "renewal": "forever" },
  "limits": { "max_envelope_bytes": 16384, "max_bundle_bytes": "5000000", "chunk_bytes": 4194304, "clock_skew_ms": "300000" },
  "pricing": { "model": "free", "unit": "cu" },
  "rate_limits": { "messages_per_minute_per_address": 30, "bytes_per_day_per_address": "5000000" }
}
```

A client reads `accepts` before it sends and `writes` to know what it may meet when reading. `feed.relays` lists the other gateways whose feeds this one follows. Fields not listed here may be added, and clients ignore ones they don't know.

`/v1/info` is how a client learns which gateway a URL belongs to. Nothing on chain links IDs to URLs, so the SDK checks `gateway` here against the thread's home gateway before it publishes. A URL that lies about its ID gains nothing, because it can't announce quilts with that gateway's cap. Messages it takes never seal under that gateway, and the SDK resubmits them.

#### Errors

Errors use the HTTP status below and a body like `{ "error": { "code": "wrong_gateway", "message": "...", "home_gateway": "0x...", "home_gateway_url": "https://..." } }`. Codes are names and new ones may be added. A client treats an unknown code by its HTTP status.

| Status | Code | Meaning |
|---|---|---|
| 202 | | Accepted, provisional position in the body |
| 400 | `malformed` | Can't decode the envelope or request |
| 400 | `bad_chunk` | A chunk is missing or doesn't match its digest |
| 400 | `unsupported` | Unknown version, cipher, compression, auth type, thread scope or critical extension |
| 401 | `bad_signature` | Bad envelope or request signature |
| 401 | `expired` | Expired delegation, or a timestamp outside the allowed window |
| 402 | `payment_required` | The gateway needs a key or credit for this request (7.7) |
| 403 | `not_member` | The sender isn't a member of the thread |
| 403 | `bad_ou_claim` | An OU claim failed |
| 403 | `not_allowed` | The gateway's own allowlist or policy refused the sender |
| 409 | `duplicate` | Already accepted. The body carries the original position, so resends are safe |
| 409 | `wrong_gateway` | Publishing only. The envelope names another gateway, or the thread's home is elsewhere. `home_gateway` gives its ID, and `home_gateway_url` its URL if known. Never returned for reads |
| 413 | `too_large` | Envelope or bundle too large |
| 422 | `stale_key` | Stale key version |
| 429 | `rate_limited` | Quota exceeded. `Retry-After` says when to try again |
| 503 | `paused` | The gateway isn't accepting messages right now |

#### WebSocket

`/v1/stream` uses the subprotocol `quilt-relay.v1`. Frames are JSON text, each with an `op`. Browsers can't set headers on a WebSocket, so the client authenticates in its first frame, which must arrive within 10 seconds.

| Direction | Frame | Meaning |
|---|---|---|
| Client | `{ "op": "auth", "auth": "<base64url RequestAuth for GET /v1/stream>" }` | Must be first |
| Client | `{ "op": "subscribe", "threads": [{ "thread_id": "0x...", "after": "0.40" }] }` | Sends anything after the position, then live messages. The gateway checks membership per thread. Any gateway may accept a subscription for any thread |
| Client | `{ "op": "unsubscribe", "threads": ["0x..."] }` | |
| Client | `{ "op": "ping", "id": "..." }` | |
| Gateway | `{ "op": "message", "thread_id": "0x...", "position": "0.41", "status": "accepted", "record": "<base64url Record>" }` | A new message, as soon as it's accepted. A gateway that only has the thread from sealed quilts sends it once sealed, with `status` `sealed` |
| Gateway | `{ "op": "sealed", "blob_id": "...", "tx_digest": "...", "messages": [{ "msg_id": "...", "quilt_patch_id": "..." }] }` | Messages from subscribed threads were sealed |
| Gateway | `{ "op": "thread", "thread_id": "0x...", "event": "gateway_changed" }` | The thread changed. Events are `members_changed`, `key_rotated` and `gateway_changed` |
| Gateway | `{ "op": "error", "code": "...", "message": "..." }` | Same codes as HTTP |
| Gateway | `{ "op": "pong", "id": "..." }` | |

Both sides ignore frames with an `op` they don't know.

#### Feed

Every gateway publishes a public feed of what it does as a home gateway. Other gateways and indexers follow it, so they can serve live and unsealed messages for threads homed elsewhere, and readers learn which quilt each message landed in without walking the chain. Everything on the feed is already encrypted and signed. What it exposes is metadata, the same metadata sealing would make public anyway, up to `max_wait` sooner.

Feed items are addressed by subjects in NATS subject syntax: tokens separated by `.`, with `*` matching one token and `>` matching all remaining tokens. Gateway and thread IDs appear as `0x` hex.

| Subject | Payload | Published when |
|---|---|---|
| `quilt-relay.v1.<gateway>.thread.<thread_id>.msg` | `{ "position": "0.41", "record": "<base64url Record>", "chunks": [<sizes>] }` | The gateway accepts a message. In `seq` order per thread |
| `quilt-relay.v1.<gateway>.thread.<thread_id>.sealed` | `{ "blob_id": "...", "tx_digest": "...", "messages": [{ "msg_id": "...", "position": "0.41", "quilt_patch_id": "..." }] }` | A quilt holding this thread's messages is certified and announced |
| `quilt-relay.v1.<gateway>.quilt` | A quilt summary, as in `/v1/quilts` | Any quilt is announced |

A follower subscribes to `quilt-relay.v1.<gateway>.>` for one gateway's whole feed, or `quilt-relay.v1.*.thread.<thread_id>.>` for one thread wherever it's homed. Subjects for new item types may be added, and followers ignore ones they don't know.

`/v1/feed` serves it over WebSocket with the subprotocol `quilt-relay.v1`, and needs no auth:

| Direction | Frame | Meaning |
|---|---|---|
| Client | `{ "op": "subscribe", "subjects": ["quilt-relay.v1.0x....>"], "after": "<cursor>" }` | Sends every item after the cursor, then live items. Without `after`, starts live |
| Client | `{ "op": "unsubscribe", "subjects": ["..."] }` | |
| Gateway | `{ "op": "item", "subject": "...", "cursor": "<cursor>", "data": { ... } }` | One feed item |
| Gateway | `{ "op": "error", "code": "...", "message": "..." }` | For example `rate_limited`, or `cursor_expired` when `after` is older than the gateway keeps |

A gateway keeps its feed for at least `feed.retention_ms`, which must cover `max_wait_ms` plus the one-hour grace, so a follower that reconnects can always catch up on every unsealed message. A gateway may also serve the same subjects and payloads from a NATS server, and lists its URL as `feed.nats` in `/v1/info`. A gateway that relays another gateway's feed serves those subjects unchanged, so a client can't tell. It doesn't need to for content, which the sender signed. Positions from any feed are provisional until the quilt is announced (5.5).

### 7.3 Queues and sealing

There's one queue per gateway, and one quilt chain. A quilt is sealed when any of these happens:

- the next bundle wouldn't fit (5.6)
- the oldest message has waited `max_wait` (default 12 hours)
- an operator drains the queue

A bundle too big for any normal quilt is sealed on its own straight away (5.6), and doesn't close the quilt that's filling.

Quilts are chained, so the sealer finishes `encoded` for one quilt before it freezes the next. That's when the next quilt learns `prev_blob_id`. Registering and storing can overlap across quilts, but the certify and `announce` transactions run in chain order, because the cap's head only moves one link at a time. So a quilt stuck before `certified` holds up the rest, and alerts should fire on it.

Every `directory_interval` (default 24 hours) the sealer adds a directory bundle, one `~dir.<bucket>` patch per bucket, to the next quilt (5.11).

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

The sealer registers each blob for `retention_epochs`, which defaults to 26.

It never burns Blob objects. They're the lasting on-chain catalog of quilts, and extending storage needs them. Burning would save only about 0.002 SUI per quilt.

The gateway uploads straight to storage nodes with the Walrus client. Gateways short on bandwidth can use a Walrus upload relay instead. At 2.5 million messages a day a gateway pushes roughly 10 to 25 GB a day to storage nodes.

### 7.4 Treasury and sponsorship

The relay server uses two keys. The sealer key holds the `GatewayCap`, pays WAL and gas for quilts, and owns the Blob objects. A sponsor key pays gas for users' thread transactions. The ingest service holds no key. The sealer key signs every announcement, so unlike v0.3's offline operator key it's online, and it lives in a KMS.

- A pool of gas coins lets several transactions run at once.
- Alerts fire on SUI and WAL balances and on daily spend.
- `/v1/sponsor` takes transaction-kind bytes. It checks that every command calls only the package's `thread` functions (MakeMoveVec and pure inputs are also allowed), then sets the gas data, signs as sponsor and returns the bytes for the user to sign. It enforces per-address quotas and a daily spend cap.
- Sponsorship isn't tied to the home gateway. Each gateway chooses which thread transactions it sponsors. The public gateway sponsors any call to the package's `thread` functions, within its quotas.
- Signing goes through a trait. Development uses keys from a file or environment, and production uses a KMS.

### 7.5 Indexer

The indexer follows checkpoints over gRPC. It keeps `QuiltSealed` events from every gateway it indexes, along with Thread and `gateway` module events. By default the relay server indexes every gateway that announces a quilt, and operators can restrict that to an allowlist. It also follows those gateways' feeds, which give it each message's QuiltPatchId without reading `~meta`.

When events aren't available, it backfills from chain state. For each `GatewayCap` it reads the head and walks the `prev_blob_id` chain through each quilt's `~meta` patch. The Blob objects owned by each cap holder's address are a second catalog it can check the chain against.

It stores quilt meta, filters and message locations, and serves `/v1/quilts` and `/v1/search`. It can also cache the patches it has read.

Searching someone else's indexer tells them which tags you're interested in. Clients that care can download a gateway's quilt filters and test them locally.

### 7.6 Retention

Each gateway advertises its retention in `/v1/info`. Our default is 26 epochs, about one year. Walrus lets you prepay at most 53 epochs, about two years.

Renewal is the gateway's job. Users never renew anything themselves. Each gateway picks a renewal policy and advertises it in `/v1/info`:

| Policy | Meaning |
|---|---|
| `none` | Quilts expire after `retention_epochs` |
| `forever` | The gateway renews every quilt before it expires |
| `until <date>` | The gateway renews quilts until that date |
| `paid` | The gateway renews a quilt while any thread in it has paid for longer retention, off protocol (7.7) |

Renewing extends each Blob before it expires and pays for storage again. Each extra year costs about 94% of the original WAL, with no second write fee. A quilt mixes many threads, so a gateway can't renew one thread alone. Under `paid`, every thread in a renewed quilt keeps its messages too. A gateway that sells a lot of long retention can seal paying threads into their own quilts.

Extending a Blob needs the Blob object, so only its owner, the gateway, can renew it. A gateway that shuts down should keep renewing until its quilts' current end epochs pass, and then either transfer its Blob objects to another operator or wrap them as Walrus shared blobs, which anyone can fund.

We don't use Walrus storage pools in v1.

### 7.7 Abuse controls, quotas and pricing

Sending is free for users, so limits matter. The relay server has:

- per-address message and byte quotas, and per-thread rate limits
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

The public gateway is free. Its limits are lower than a paid gateway's: our starting values are 30 messages a minute and 5 MB a day per address, 10 new threads a day per address, and a daily sponsorship cap. The 5 MB a day covers messages and attachments together, so one full-size attachment uses a whole day's quota. That's deliberate: heavy senders pay a gateway or run their own.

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

2.5 million messages a day averages about 29 messages a second. Each ingest instance should handle at least 300 a second to cover peaks. At that volume the sealer has to finish a full quilt about every 22 seconds.

### 7.9 Reference implementation

The relay server is written in Rust with tokio and axum, and uses Postgres through sqlx. It's one binary with roles that can run together or on separate machines: `ingest`, `sealer`, `indexer` and `all`.

```
crates/
  protocol/   BCS types, digests, tags, Bloom filter, quilt planner. No I/O. Generates test vectors.
  chain/      Sui and Walrus adapters: gRPC client, transaction building, Walrus client.
  server/     The relay binary.
  conformance/ Test suite any gateway can be run against (12).
move/         The shared Move package.
sdk/ts/       TypeScript SDK.
spec/         This document, the registry and the test vectors.
```

The server builds on these upstream crates, with versions to pin in M0:

- `walrus-core` for encoding and QuiltV1
- `walrus-sdk` for the storage node client
- `walrus-sui` for contract bindings
- `sui-rpc` for gRPC
- `sui-sdk-types`, `sui-transaction-builder` and `sui-crypto`

It uses gRPC rather than JSON-RPC, because public fullnodes have deprecated JSON-RPC.

Configuration is TOML:

```toml
[gateway]
network = "mainnet"
package_id = "0x..."         # the shared package
gateway_id = "0x..."         # this gateway's GatewayCap
max_wait = "12h"
target_symbol_size = 8
retention_epochs = 26
renewal = "none"            # or "forever", "until 2028-01-01", "paid"
directory_interval = "24h"
dir_buckets = 1
feed_retention = "14h"
roles = ["ingest", "live", "seal", "sponsor", "index"]

[limits]
max_envelope_bytes = 16384
max_bundle_bytes = 5000000           # envelope plus attachments
chunk_bytes = 4194304
clock_skew = "5m"
messages_per_minute_per_address = 30
bytes_per_day_per_address = 5000000

[pricing]
model = "free"               # or "metered", with a [pricing.units] table

[index]
gateways = "all"             # or a list of gateway IDs
follow_feeds = "all"         # feeds to relay, "all" or a list of gateway IDs and feed URLs

[sui]
grpc_url = "https://..."

[walrus]
mode = "direct"        # or "upload_relay"
```

## 8. Client SDK (TypeScript)

The SDK runs in browsers and Node. It builds on @mysten/sui, @mysten/seal and @mysten/walrus, and implements the protocol natively, checked against the shared test vectors (14.2, question 2). Encryption doesn't need WASM: @mysten/seal is TypeScript, and AES-256-GCM is in WebCrypto. WASM comes in only through zstd, which browsers don't ship, and the Walrus SDK's erasure coding, which only direct reads from storage nodes need. It works with any conforming gateway.

```ts
const client = new QuiltRelayClient({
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

const threadId = await client.threads.create({ members: [alice, bob] });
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

The SDK finds a thread's home gateway ID in `Thread.gateways` and caches it, along with that gateway's `GatewayCap` head. Nothing on chain gives a gateway's URL, so the SDK keeps a map from gateway ID to URL. It starts with the public gateway and adds any URL the user enters, any the app configures, and any it learns from a `wrong_gateway` error. It adds a URL only after `/v1/info` at that URL reports the ID. It reads `/v1/info` once per gateway and won't send a format the gateway doesn't accept. If it has no URL for a thread's home gateway, it asks the app, which asks the user.

The SDK publishes only to the home gateway. For reads it uses whatever source the app configures: the home gateway by default, any other gateway or indexer, or Walrus directly. Since home gateways publish a public feed, any gateway that follows it serves unsealed messages too.

### 8.1 Sending

The SDK encodes, compresses, encrypts and signs the message as in 5.2 and 5.3, naming the thread's home gateway. It always uses the thread's latest key version, and fetches the DEK through Seal if it isn't cached.

For attachments it builds the chunks first, as in 5.10, so their digests can go in the envelope.

It writes the envelope and any chunks to the outbox before posting. Until the gateway accepts it, it resends with the same `msg_id`, and a 409 `duplicate` returns the original position. A 409 `wrong_gateway` means the thread moved. The SDK re-reads the Thread object and re-signs for the new gateway (5.12).

It keeps the message in the outbox until it's sealed. If it isn't sealed within the gateway's `max_wait_ms` plus a grace period, the SDK flags the gateway and resubmits it with the same `msg_id`. A gateway that dedupes the resend but still doesn't seal it is reported to the user, whose admins can move the thread (5.12).

### 8.2 Reading

Live messages arrive as WebSocket frames, and the SDK verifies and decrypts them before they reach the app. Recent history comes from the home gateway by default, paged by position. An app can read from any other gateway instead. If that gateway follows the home gateway's feed, it sees each message as soon as it's accepted, and otherwise once it's sealed.

The SDK can also read history without trusting any gateway. The quick way is to take each message's QuiltPatchId from the feed's `sealed` items or an indexer, and fetch the patches from any aggregator. Without those, it lists a gateway's quilts for a time range, tests each quilt's filter with the thread's tag, and reads the matches. When no gateway or indexer is available at all, `threads.rebuild` follows the chain from each term's `GatewayCap` as in 5.11. Either way the SDK verifies and decrypts every message itself.

The SDK handles versions and names it doesn't know as 5.9 says. It skips unknown record types, reads only the link prefix of an unknown `meta` or `dir` version, and shows unknown content kinds, unknown kind versions and unknown envelope versions as unsupported messages in their place.

Attachments download lazily. The SDK fetches a chunk by its QuiltPatchId, checks its digest against the envelope, decrypts it with the file key and checks the plaintext hash once the whole file is in.

For every message the SDK checks:

- the position, as in 5.5: the stored `gateway` is the Thread object's gateway for that term and matches `envelope.gateway`, and once sealed, that gateway announced the quilt holding it. Until then the position is shown as provisional
- the envelope signature and the delegation
- that the sender was a member of the thread when the gateway received the message (below)
- the cipher's AAD, which binds the header to the ciphertext

Readers don't take the gateway's word for membership. For a `members` thread, the sender passes if they're in `members` now with `added_at_ms` at or before `received_at_ms`. Otherwise the SDK checks the thread's `MembersChanged` events, through an indexer or a full node, for a membership period covering `received_at_ms`. For an `ou` thread it checks `is_governance_member` now, and uses the OU's events when that's false. A message that fails is shown as from a non-member. One the SDK can't check, because no event source is available or the scope is unknown, is shown as unverified, not hidden.

Reading by patch ID through an aggregator trusts the aggregator to return every patch, but not to get the content right, since every message is signed. Reading the whole quilt and checking it against its blob ID removes that trust too.

### 8.3 Keys

DEKs are cached in memory, with optional encrypted persistence.

Login takes one wallet prompt. The SDK creates a Seal session key, the wallet signs Seal's message, and the SDK uses that key both to fetch thread keys from Seal and as its `seal-session` delegation to gateways (5.2). When Seal's TTL runs out, one more prompt renews both. Apps that would rather prompt less often can use a `session` delegation for gateways, which lasts up to 7 days, and prompt for Seal only when a thread key isn't cached. One delegation works with every gateway.

On OU-scoped threads the SDK checks `ou::encrypt_epoch` before sending, and rotates first if it has moved.

## 9. Security and trust model

| Party | Can | Can't |
|---|---|---|
| Home gateway | See sender, thread, members, OU claims, IP address, timing and size. Delay messages up to `max_wait` or drop them, including after accepting them. Refuse service | Read content. Forge or change messages. Hide a drop from the sender, whose SDK resubmits and reports it. Reorder a thread without the equivocation showing in its chain. Keep a thread when its admins move it |
| Other gateways | See everything public. Announce their own quilts. Follow any feed and serve any thread, live or sealed, to its members | Accept messages for, or announce valid positions in, a thread that doesn't name them |
| Indexers | Withhold or misreport quilts. Learn which tags a client searches for | Forge messages. Hide a missing message from a reader who checks `seq` |
| Public | Read every feed item, quilt and event: ciphertext, sender, thread ID, gateway, timestamps, which message each one replies to, key version, sizes and the number and sizes of attachment chunks, from the moment a message is accepted. Test whether a thread, address or OU appears in a quilt | Read content, or attachment names, types and content |
| Removed member | Decrypt messages under key versions they cached before removal | Get any key from Seal after removal. Decrypt messages sent after the rotation |
| Seal key servers | Release keys to anyone the policy approves | Decrypt alone, when the threshold is above one |
| Walrus | Fail to serve data before its end epoch, if enough storage nodes fail | Change data without detection, because blob IDs commit to content |
| Package publisher (our upgrade multisig) | Change the rules for every gateway in a future package version, after the notice period | Change existing messages or quilts |

Threats and mitigations:

| Threat | Mitigation |
|---|---|
| Spam on a free service | Quotas, membership checks, spend caps, optional billing |
| Replayed messages | Dedupe on `(sender, msg_id)`, the clock-skew window, delegation expiry |
| Envelope replayed to another gateway | `envelope.gateway` is signed, and gateways only accept their own threads |
| A signature reused between message and request | Each has its own domain separator |
| Filter pollution | The gateway computes every tag from data it has verified |
| Hostile gateway minting a cap | A gateway's quilts count only for threads that name it on chain |
| URL that claims to be another gateway | The SDK checks `/v1/info` against the thread, and a fake can't announce quilts with the real gateway's cap, so what it takes never seals and the SDK resubmits |
| Relay or follower lying about unsealed positions | Positions are provisional until sealed, and the sealed quilt wins |
| Stolen sealer key, which holds the `GatewayCap` | It can announce quilts for that gateway. Readers still verify every message's signature, and equivocation is provable. The key lives in a KMS, and the operator moves its threads to a new gateway if it's lost |
| Stolen gateway key, draining funds | Separate sealer and sponsor keys, spend caps, KMS |
| A Seal session key used as a gateway delegation | It's checked against the shared package's ID, so one made for another app's package is refused. It expires with Seal's TTL |
| Home gateway refuses to serve reads | Any gateway following its feed serves live and unsealed messages, and any gateway, indexer or Walrus serves sealed history |
| Gateway goes away or holds a thread hostage | Admins move the thread. History stays on Walrus until its end epoch, and a gateway that shuts down hands its Blobs on (7.6) |
| Gateway accepts a message from a non-member | Readers check membership at `received_at_ms` themselves (8.2) |
| Stale keys after a member is removed | Rotation happens in the same transaction as the removal |
| Gateway swaps or drops attachment chunks | Chunk digests are in the signed envelope, and chunk AAD binds each chunk to its message and position |
| Gateway leaves messages out of `~meta` or the directory | `seq` is contiguous per term, so gaps show, and senders resubmit what never seals |
| Gateway rewrites history in the quilt chain | Each `~meta` commits to the previous blob ID, and `GatewayCap.head` only moves forward |
| Malicious package upgrade | Multisig, a 14-day notice period, and a public changelog |

Ciphertext stays public for the whole retention period, so a key compromised later exposes everything already stored under that key.

## 10. Persistence

| Data | Where | How long |
|---|---|---|
| Unsealed messages | The home gateway's queue and feed, gateways following the feed, and senders' outboxes | Up to `max_wait` (12 hours on the public gateway) |
| Feed | The home gateway, and anyone who relays it | At least `feed.retention_ms` |
| Sealed messages | Walrus quilts | Until the end epoch, one year by default, longer if renewed |
| Attachments | Chunk patches in the same quilt as their message | Same as the message |
| Quilt chain and thread pointers | `~meta` patches, plus `GatewayCap.head` on Sui | Patches last as long as their quilt. The cap is permanent |
| Thread directory | `~dir.<bucket>` patches, one set a day per gateway | As long as their quilt |
| Filters | `QuiltSealed` events and `~meta` patches | Events need an archive or indexer once full nodes prune them. Patches last as long as the quilt |
| Quilt catalog | Blob objects owned by each gateway's sealer address | As long as they aren't burned |
| Thread keys, membership and gateway history | Thread objects on Sui | Permanent |

A message stays readable as long as its quilt hasn't expired, the Seal key servers are running and the Thread object exists. It doesn't need its gateway to still exist.

## 11. Cost model

The model is for one gateway and assumes:

- 1,800-character messages, one per patch, about 650 per full quilt at 69 units
- one year of retention (26 two-week epochs)
- quilts sealed when full or after 12 hours
- the worst case of 14 tags per message
- prices on 2026-12-18 of $0.54 for SUI and $0.022 for WAL (sources disagree on WAL)
- Walrus mainnet prices of 116,356 FROST per unit per epoch for storage and 211,557 FROST per unit to write
- Sui gas measured on mainnet transactions

Per full quilt:

| Item | Amount | USD |
|---|---|---|
| Walrus storage and write | 0.223 WAL | $0.0049 |
| `register_blob` | 0.00209 SUI | $0.0011 |
| `certify_blob` and `announce` | 0.00024 SUI | $0.0001 |
| Total | | $0.0062 |

By volume. These come from simulated random arrivals over 2 to 28 days, scaled to a year. Results were the same with flat traffic and with a ±60% daily swing.

| Messages/day | Sealed by | Messages/quilt | Average wait | Quilts/yr | SUI/yr | WAL/yr | $/month | $/year |
|---|---|---|---|---|---|---|---|---|
| 100 | 12-hour timer | ~52 | 6.1 h | 704 | 1.6 | 144 | $0.34 | $4.04 |
| 2,500 | Full | 650 | 3.1 h | 1,408 | 3.3 | 314 | $0.72 | $8.69 |
| 100,000 | Full | 650 | 4.7 min | 56,119 | 131 | 12,534 | $28.86 | $346 |
| 2,500,000 | Full | 650 | 11 s | 1.40M | 3,267 | 313,523 | $722 | $8,662 |

These figures assume 650 messages per quilt. Thread entries in `~meta` bring that down to about 645, which raises costs by under 1%. The v0.3 name strings, versions and gateway fields add about 110 bytes to each stored message (measured on the example quilt), which doesn't change its column count.

Thread creation adds an estimated 0.01 to 0.02 SUI per thread, to be measured in M0.

Several gateways each pay their own fixed costs. Traffic split between gateways fills quilts more slowly, so a small gateway sits nearer the 12-hour-timer row than a large one.

Attachments cost whatever columns they take. A file that fits in a normal quilt at symbol size 8 costs nothing extra on its own, but pushes out messages that then need another quilt. Each column is worth about 1/645 of a quilt, or roughly $0.00001.

| Attachment | Placement | Quilt | Cost |
|---|---|---|---|
| 250 KB image | Normal quilt, 94 columns, room left for about 550 messages | 69 units | About $0.0009 in displaced messages |
| 1.5 MB file | Normal quilt, 562 columns, room left for about 84 messages | 69 units | About $0.005 in displaced messages |
| 5 MB file, the default limit | Own quilt, symbol size 24 | 84 units | $0.007 |

The planner rule in 5.6 matters here, and for any gateway that sets a higher limit. Put a 10 MB file into a quilt that already holds 646 messages, and it gets only about 7 columns. Every column then has to widen to fit it, the symbol size goes from 8 to 1,616, and the quilt bills 1,604 units ($0.12) instead of 69 ($0.006).

The daily directory costs at most one minimum-size quilt a day, about $2 a year, until it grows past about 1.5 MB, and less when it fits in a normal quilt. Splitting it into buckets doesn't change its size, only how much a reader fetches.

The model leaves out off-chain costs:

- hosting for the gateway, Postgres and the indexer
- bandwidth
- Sui gRPC and archive access
- any fees mainnet Seal key servers charge

The WAL price matters most, because WAL is about 80% of the bill. Each extra $0.01 on the WAL price adds about $3,100 a year at 2.5 million messages a day. Two years of retention costs about 1.97× the WAL line.

Packed patches (phase 2) put several messages in each patch, in about 600 groups per quilt. Sealing every minute at 2.5 million a day brings the cost down to about $3,700 a year. The trade-off is that a read fetches a few messages instead of one.

Compression saves about 2% on full quilts, because they run out of columns before they run out of bytes. On packed quilts it saves 12 to 30%.

## 12. Testing

The Rust protocol crate generates test vectors for records, envelopes, content kinds, chunks, digests, AAD, stored messages, request auth, `~meta`, directories, tags, filter bits and quilt plans, and the TS SDK checks them in CI. That's what keeps the two implementations in step, and it's what other implementations test against. Vectors live in `spec/vectors/`, one folder per name and version.

The conformance suite in `crates/conformance` takes a gateway's URL and a funded test wallet. It runs on testnet and checks the API, error codes, WebSocket and feed frames, `seq` rules, sealing within `max_wait_ms`, quilt layout and announcements. Anyone can run it against any gateway.

| Test | What it checks |
|---|---|
| Property tests | The filter's false positive rate matches its target, and the quilt planner agrees with walrus-core, including bundles with attachments and oversize bundles |
| Version skew | A v1 reader handles unknown record types, versions, kinds, principals, filter types and extensions as 5.9 says, reads the link prefix of a newer `meta`, and keeps thread order |
| Rebuild | With every gateway and indexer offline, `threads.rebuild` returns every sealed message in `(term, seq)` order from Sui and Walrus, across a gateway move and a change of directory bucket count, and reports gaps that were planted |
| Feed | A follower that disconnects for `max_wait` catches up on every unsealed message, and a gateway relaying a feed serves the same items |
| Gateway move | A thread moved mid-conversation keeps order, the outbox re-signs for the new gateway, and the old gateway seals what it accepted |
| Conformance | The suite passes against the relay server, and fails against planted faults: wrong `seq`, an accepted message never sealed, a broken chain |
| Move unit tests | Membership, scopes, rotation, `seal_approve`, cap minting, thread moves, `announce` and version gating |
| Sealer crash tests | Killing the process in every state still finishes the quilt, without duplicating or losing it |
| End-to-end tests | The full flow on Sui localnet and Walrus testnet, with two gateways. Testnet epochs last one day, which makes expiry and renewal easy to test |
| Load test | 2.5 million messages a day with a daily traffic swing |
| Fuzzing | The record and envelope decoders, request auth, and the ingest endpoint including multipart bundles |

## 13. Milestones

| Milestone | Scope | Done when |
|---|---|---|
| M0 Protocol | Finalize formats, the registry, frozen identifiers and test vectors. Shared Move package with `GatewayCap`, scopes and version gating on localnet. Measure thread costs, event gas and cap update gas. Confirm Seal identities survive upgrades, and pin Seal's session key message, its TTL cap and session key export for `seal-session` | Vectors pass in Rust and TS, and costs are measured |
| M1 Gateway core | Ingest with bundles, queue, feed, sealer state machine with chaining and oversize quilts, register, certify and announce on testnet, bucketed directories, metrics | Quilts seal on testnet in chain order and survive crash tests |
| M2 SDK v0 | One-prompt login, gateway URLs, sponsored thread transactions, sending with an outbox, attachments, live stream, membership checks, gateway history | The demo app runs on the SDK and sends files |
| M3 Trustless reads | Indexer across gateways, feed following and relaying, chain backfill, filter search, Walrus patch reads, `threads.rebuild` across terms | History is readable with every gateway and indexer offline |
| M4 Scale, ops and openness | Several ingest instances, renewals, quotas, metering headers, spend caps, KMS signer, dashboards, conformance suite, a second gateway run by someone else on testnet, thread moves | The load test passes at 2.5 million a day, and a second gateway passes conformance |
| M5 Mainnet | Audit of the Move package and protocol, mainnet package publish with our upgrade multisig, public gateway launch, docs, public release under the license chosen by then | Public release |

Phase 2 covers:

- private threads, with encrypted headers, keyed tags salted by time window, and OU tag keys that Seal releases to OU members. Keyed tags stop the gateway linking a thread across windows, so per-thread pointers and directories will need another design there
- edits, redactions, reactions and thread metadata (content kinds `edit`, `redact`, `reaction` and `thread-meta`)
- forwarding attachments without uploading them again
- packed patches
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
| 7 | Readers check membership themselves | Yes, at `received_at_ms`, from the Thread object and its events (8.2) |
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

## Appendix A. Limits and constants

| Constant | Value | Source |
|---|---|---|
| Walrus shards | 1,000 | Mainnet system object |
| QuiltV1 grid | 334 rows × 667 columns | RS2 encoding on 1,000 shards |
| Quilt index | At most 10 columns | Walrus SDK |
| Column width at symbol size 8 | 2,672 B | 334 rows × 8 |
| Largest bundle in a normal quilt | About 1.5 MB at symbol size 8 | Column math |
| Default chunk size | 4 MiB | This spec |
| Default bundle limit | 5 MB per message, attachments included | Relay server default |
| Name length | At most 64 bytes | This spec |
| Request auth window | 60 seconds | This spec |
| Envelope clock skew | 5 minutes | This spec |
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
| Domain separator prefix | `quilt-relay/v1/` |
| Domain separators | `envelope`, `request`, `chunk`, `tag/thread`, `tag/address`, `tag/ou` |
| Delegation text first line | `Quilt Relay session` |
| Special patch names | `~meta`, and `~dir.` followed by a decimal bucket |
| WebSocket subprotocol | `quilt-relay.v1` |
| Feed subject prefix | `quilt-relay.v1.` |
| HTTP headers | `Quilt-Auth`, `Quilt-Units` |
| API path prefix | `/v1/` |
| `/v1/info` protocol field | `quilt-relay` |
| Move modules | `gateway`, `thread`, `version` |
