# Quilt Relay: batched, encrypted messaging on Walrus and Sui

| | |
|---|---|
| Status | Draft v0.2 |
| Date | 2026-12-18 |
| Name | "Quilt Relay" is a working name |
| Deliverables | Open source Rust relay server, TypeScript client SDK, Sui Move package |

## 1. Summary

Quilt Relay is a messaging backend for Sui apps that stores end-to-end encrypted messages on Walrus instead of on Sui. Clients encrypt and sign each message, then hand it to a relay w/ a list of entities who can decrypt. The relay buffers messages and writes them to Walrus in batches called quilts, one message per patch. A quilt is sealed when it's full (about 650 messages) or when its oldest message has waited 12 hours.

When the relay seals a quilt it emits one Sui event with the quilt's blob ID and a Bloom filter of every thread, address and Armature OU that appears in it. Indexers and clients use the filter to skip quilts that don't concern them, so nobody has to download everything.

The relay pays all Sui gas and Walrus storage, so users never need SUI or WAL. Live delivery goes through the relay over WebSockets, and Walrus is the archive.

Attachments ride in the same quilt as their message, as extra patches. Every patch holds one typed, versioned record, so old clients keep working when new record types and message kinds appear.

Each quilt's manifest points back to the previous quilt in its shard and to the previous quilt holding each thread. A small object on Sui points at the newest quilt. That lets anyone with the thread key rebuild a thread in order from Sui and Walrus alone, with the relay offline.

With 1,800-character messages and one year of retention, the on-chain cost is about $9.50 per million messages. The current @mysten/messaging design costs about $8,900 per million for the same messages.

### 1.1 Changes in v0.2

- Every patch is now a typed `Record` with versioning rules (5.6, 5.9).
- Message content is typed by kind, with a length-prefixed body so unknown kinds can be skipped (5.3).
- Attachments are in v1, stored as chunk patches in the same quilt as their message (5.10).
- `~meta` links quilts into a chain per shard and per thread. A `ShardHead` object on Sui and a daily directory make threads rebuildable from data alone (5.11, 6.2).

## 2. Background

### 2.1 How the current SDK stores messages

The messaging-sdk-example demo uses @mysten/messaging, which is pinned at ^0.0.3 (latest 0.3.0) and marked experimental alpha. Every message is a Sui transaction that calls `channel::send_message`. The ciphertext goes in as a pure argument and is appended to the channel's `messages: TableVec<Message>`, which stores each message as its own dynamic-field object. The channel also keeps a second copy of the latest message in `last_message`.

Sender address and `created_at_ms` are stored in plaintext next to the ciphertext. There's no delete or edit function, so messages are permanent and the storage deposit is never refunded. Walrus is only used for attachments, and the demo doesn't send any.

Storage is about 97% of the gas for each message. Every ciphertext byte locks about 7,600 MIST of storage deposit, so a 1,800-character message costs about 0.0165 SUI ($0.0089). At 2.5 million messages a day that's about $8.1 million a year.

The SDK's mainnet config also points at the testnet package ID, so there's no mainnet deployment to build on.

### 2.2 Why batch messages into Walrus quilts

Walrus bills by encoded size in 1 MiB units, and every blob carries about 61 MiB of fixed metadata however small it is. A single message stored as its own blob costs the 63-unit minimum. A quilt packs many small files, called patches, into one blob, and each patch can still be read on its own through its QuiltPatchId. Packing 650 messages into one quilt spreads that fixed cost, so a full quilt bills 69 units, only 6 more than an empty one.

Sui costs become per quilt too. Registering and certifying a blob costs about 0.0022 SUI whatever it holds.

## 3. Goals and non-goals

Goals:

- Users send and read messages without holding SUI or WAL. The operator pays for everything.
- Content is end-to-end encrypted, so the relay can't read it.
- Messages are signed by the sender's Sui address, so the relay can't forge or alter them.
- Messages stay on Walrus for a configurable retention period (one year by default) and can be read without trusting the relay.
- Indexers and clients can find the quilts relevant to a thread, address or Armature OU without downloading all of them.
- A thread can be rebuilt in order from Sui and Walrus alone, and readers can tell when a message is missing.
- Messages can carry file attachments, stored in the same quilt as the message.
- The format can grow new message kinds and fields without breaking clients that don't know them yet.
- Cost stays near $10 per million messages from about 1,300 messages a day up to at least 2.5 million a day.
- Anyone can run a relay. The server, SDK and Move package are all open source.

Non-goals for v1:

- Editing or deleting messages. Walrus data lives until its storage expires. The content kinds for edits, redactions and reactions are reserved for phase 2 (5.3).
- Forwarding an attachment to another thread without uploading it again.
- Hiding metadata from the relay. The relay sees who sends to which thread and when.
- Hiding senders and threads from the public. v1 exposes about the same metadata as the current SDK. Private threads are phase 2.
- More than one relay per thread. Each deployment runs one relay in v1.
- Compatibility with the @mysten/messaging Move package.

## 4. Architecture

```mermaid
flowchart LR
  subgraph Client
    SDK[TS SDK]
  end
  subgraph Relay[Relay server, Rust]
    ING[Ingest API]
    Q[(Postgres queue)]
    LIVE[Live delivery]
    SEAL[Sealer]
    SPON[Sponsor endpoint]
    IDX[Indexer]
  end
  SDK -- signed envelopes --> ING --> Q
  Q --> LIVE -- WebSocket push --> SDK
  Q --> SEAL -- slivers --> W[(Walrus storage nodes)]
  SEAL -- register, certify, announce --> SUI[(Sui)]
  SDK -- thread transactions --> SPON -- sponsored --> SUI
  SUI -- checkpoints --> IDX
  SDK -- history, search --> IDX
  SDK -- patch reads --> AGG[Walrus aggregator]
  SDK -- key requests --> KS[Seal key servers]
  KS -. seal_approve .-> SUI
```

| Component | Role |
|---|---|
| Move package | Thread objects (membership and key history), Seal access policy, `QuiltSealed` event, `ShardHead` objects |
| Relay server | Ingest, durable queue, live delivery, quilt sealing, gas and WAL treasury, transaction sponsorship, indexer |
| TS SDK | Keys, encryption, signing, thread management, sending with an outbox, live and history reads, reads straight from Walrus |
| Walrus | Stores quilts for the retention period |
| Seal | Releases thread keys to current members |
| Armature | Optional. OU-scoped threads use `ou::is_governance_member` for access |

### 4.1 Message lifecycle

1. The SDK encrypts each attachment with a new file key and splits it into chunk records. It compresses the content with zstd, encrypts it with the thread key and signs the envelope, which lists the chunk digests, with a session key the user's wallet has authorized.
2. It posts the envelope and its chunks to the relay as one bundle and keeps a copy in a local outbox.
3. The relay checks the signature, the sender's membership and the chunk digests, commits the bundle to its queue and returns a signed receipt with a per-thread sequence number.
4. The relay pushes the message to subscribed members over WebSocket. Members fetch attachments from the relay until the quilt is sealed.
5. When the shard's queue is full, or its oldest message has waited 12 hours, the sealer builds a quilt with each bundle kept together, and stores it on Walrus. It then registers and certifies the quilt on Sui, emits `QuiltSealed` and moves the shard's `ShardHead` to the new quilt, all in the same transaction as the certification.
6. The relay tells the sender the message's QuiltPatchId, and the SDK drops it from the outbox.
7. The quilt stays readable until its storage end epoch, and the relay may renew it.

A message moves through `queued` (client outbox), `accepted` (receipt), `sealed` (has a QuiltPatchId) and finally `expired`.

## 5. Protocol

Every struct is BCS-encoded. Hashes are BLAKE2b-256 unless stated otherwise. Domain separators are ASCII strings starting with `quilt-relay/v1/`, and `‖` means concatenation.

### 5.1 Identifiers

| Name | Form | Notes |
|---|---|---|
| `thread_id` | 32-byte Sui object ID | The Thread object |
| `msg_id` | 16 random bytes | Chosen by the client. A resend reuses the ID, so the relay can dedupe |
| Patch identifier | base64url(`msg_id`), 22 characters | The message patch's name in the quilt |
| Chunk identifier | base64url(`msg_id`) ‖ "." ‖ decimal chunk index | An attachment chunk's patch name, for example `AbC...xyz.3` |
| `chunk_digest` | 32 bytes | blake2b of the chunk's encoded `Record`, listed in the signed envelope |
| `blob_id` | 32 bytes | A quilt's Walrus blob ID |
| `shard` | u16 | `u16_le(blake2b(thread_id)[0..2]) % shard_count` |
| Tag | 32 bytes | A principal's entry in the Bloom filter (5.7) |

### 5.2 Envelope

```rust
struct Envelope {
    version: u8,                 // 1
    msg_id: [u8; 16],
    thread_id: Address,
    sender: Address,
    created_at_ms: u64,
    key_version: u32,
    flags: u8,                   // bit 0: zstd-compressed
    dict_id: u32,                // 0 means no dictionary
    chunks: Vec<ChunkInfo>,      // every attachment chunk, in order. Empty if none
    nonce: [u8; 12],
    ciphertext: Vec<u8>,         // AES-256-GCM output, 16-byte tag included
    auth: Auth,
}

struct ChunkInfo {
    size: u32,                   // encoded Record size in bytes
    digest: [u8; 32],            // chunk_digest
}

enum Auth {
    // Signed directly by the sender's wallet (Sui serialized signature).
    Wallet { signature: Vec<u8> },
    // Signed by a session key the wallet authorized.
    Session { delegation: Delegation, signature: [u8; 64] },
}

struct Delegation {
    sender: Address,
    session_public_key: [u8; 32], // Ed25519
    expires_at_ms: u64,
    wallet_signature: Vec<u8>,    // Sui personal-message signature over the delegation text
}
```

The signing digest is `blake2b("quilt-relay/v1/envelope" ‖ BCS(envelope without auth))`. A session key signs the digest with Ed25519. A wallet signs it as a Sui personal message.

Wallets prompt for every signature, so signing each message with the wallet isn't usable in practice. Instead the wallet signs one delegation when the app connects, and a session key signs messages after that. Seal uses the same pattern for its own session keys.

The wallet signs a readable text message so users can see what they're approving. The spec fixes the exact template so any verifier can rebuild it from the `Delegation` fields:

```
Quilt Relay session
Address: <sender, 0x-hex>
Session key: <session_public_key, base64>
Expires: <expires_at_ms as ISO 8601 UTC>
```

Rules:

- The encoded envelope is at most 16 KiB in v1. Chunks are separate records and don't count toward it.
- The signature covers `chunks`, so the relay can't swap, drop or add a chunk without the bundle failing to verify.
- `created_at_ms` must be within 5 minutes of the relay's clock.
- A delegation lasts at most 7 days. The SDK defaults to 24 hours.
- The relay rejects expired delegations. Readers check that `created_at_ms` is before `expires_at_ms`.

### 5.3 Content, compression and encryption

The plaintext is BCS of:

```rust
struct Content {
    kind: u16,                   // which struct `data` holds, see the table below
    reply_to: Option<[u8; 16]>,  // msg_id of the message this replies to, in the same thread
    data: Vec<u8>,               // BCS of the kind's struct
    extensions: Vec<Extension>,
}

struct Extension {
    tag: u16,
    critical: bool,
    data: Vec<u8>,
}

struct Text {
    format: u8,                  // 0 = plain, 1 = markdown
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
    key: [u8; 32],               // AES-256-GCM file key
}

enum Principal {
    Address(Address),
    Ou(Address),                 // Armature OU object ID
}
```

| Kind | Struct | Status |
|---|---|---|
| 1 | `Text` | v1 |
| 2 | `Edit { target: [u8; 16], text: String, attachments: Vec<AttachmentRef> }` | Reserved, phase 2 |
| 3 | `Redact { target: [u8; 16] }` | Reserved, phase 2. Hides a message but can't erase it |
| 4 | `Reaction { target: [u8; 16], emoji: String, add: bool }` | Reserved, phase 2 |
| 5 | `ThreadMeta { name: Option<String>, topic: Option<String> }` | Reserved, phase 2. Advisory only, membership stays on the Thread object |
| 0x8000 and up | App-specific | Never assigned by this spec |

`data` is length-prefixed, so a client that doesn't know a kind can still read the rest of `Content`. It shows the message as unsupported and keeps it in its place in the thread.

If zstd output is smaller than the input, the SDK sends the compressed bytes and sets flag bit 0. On 1,800-character English text we measured about 2.1× without a dictionary and about 3× with a trained one. Compression barely changes the Walrus bill for full quilts, but it roughly halves bandwidth for everyone.

The SDK encrypts with AES-256-GCM, using the thread key for `key_version` and a random 12-byte nonce. The AAD is BCS of the header fields, `version` through `chunks`, which binds the plaintext header to the ciphertext.

Compression always runs on one message at a time. If two messages shared a compression context, the length of one could leak the content of the other.

Dictionaries are trained on public text only and versioned by `dict_id`. Each one is published on Walrus with retention at least as long as the messages that use it. A reader that can't fetch dictionary N can't read messages compressed with it.

### 5.4 Thread keys

Each thread has a list of 32-byte data keys (DEKs). The Thread object stores each one Seal-encrypted, indexed by `key_version`. The Seal identity for a key is `thread_id ‖ u32_le(key_version)`. Seal key servers release key shares only when the thread's `seal_approve` succeeds, which requires current membership (6.1).

Removing a member always appends a new key version in the same transaction, and senders always use the latest version. Quilts are public, so a removed member who cached an old DEK can still decrypt the messages that used it. Rotation makes sure no message sent afterwards uses a key they had.

OU-scoped threads also rotate when the OU's `encrypt_epoch` advances. Armature bumps that epoch whenever board members are removed. Each key version records the OU epoch it was created under, and the SDK won't send under a version whose epoch is stale. Instead it rotates first, which any current member can do.

### 5.5 Receipts and stored messages

```rust
struct Receipt {
    relay: Address,
    msg_id: [u8; 16],
    thread_id: Address,
    seq: u64,                    // per thread, assigned by the relay, starts at 1
    received_at_ms: u64,
    signature: [u8; 64],         // relay Ed25519 over blake2b("quilt-relay/v1/receipt" ‖ BCS(fields above))
}

struct StoredMessage {
    envelope: Envelope,
    receipt: Receipt,
}
```

Each message patch holds one `StoredMessage`, wrapped in a `Record` (5.6). The receipt gives each thread a total order and proves the relay accepted the message. If a receipted message never shows up in a sealed quilt, the sender holds evidence that the relay dropped it.

A typical stored message is about 1.4 KB with compression and about 2.3 KB without. That's about 110 bytes of header, 240 bytes of session auth and 160 bytes of receipt, plus the ciphertext. Either size fits in one quilt column at symbol size 8, where a column holds 2,672 bytes. Each attachment adds about 36 bytes per chunk to the envelope and about 180 bytes to the content, plus the chunks themselves.

The receipt's `seq` is what orders a thread. It's contiguous per thread, so a reader who sees seq 41 and 43 knows 42 exists and is missing.

### 5.6 Quilt layout

Every patch holds one BCS-encoded `Record`, with no patch tags. Tags would grow the quilt index, and the index is capped at 10 columns.

```rust
struct Record {
    magic: u16,                  // 0x534d, "SM"
    version: u8,                 // major format version, 1
    body: RecordBody,
}

enum RecordBody {
    Message(StoredMessage),      // patch named base64url(msg_id)
    Chunk(AttachmentChunk),      // patch named base64url(msg_id).<index> (5.10)
    Meta(QuiltMeta),             // patch named ~meta, one per quilt
    Directory(ShardDirectory),   // patch named ~dir (5.11)
}
```

On mainnet the QuiltV1 grid is 334 rows by 667 columns. Each patch takes whole columns, every column in a quilt has the same width, and the index takes at most 10 columns. The sealer plans quilts with the same column math as walrus-core.

The sealer places bundles, never single patches. A bundle is a message and all of its chunks, and it always lands in one quilt. A quilt is full when the next bundle wouldn't fit without raising the symbol size above the target, which defaults to 8. That works out to about 645 messages of typical size once `~meta` takes its columns. Bigger messages and attachments take more columns, which lowers the count.

A bundle too big for an empty quilt at the target symbol size, roughly 1.5 MB at symbol size 8, goes into a quilt of its own whose symbol size fits it. Mixing it into a normal quilt would widen every column, so the whole quilt's bill would grow with it (11).

```rust
struct QuiltMeta {
    version: u8,
    relay: Address,
    quilt_seq: u64,              // per relay
    shard: u16,
    shard_count: u16,
    prev_blob_id: Option<[u8; 32]>, // previous quilt in this shard
    first_received_ms: u64,
    last_received_ms: u64,
    message_count: u32,
    threads: Vec<ThreadEntry>,
    filter: Filter,
}

struct ThreadEntry {
    thread_id: Address,
    prev_blob_id: Option<[u8; 32]>, // previous quilt in this shard that holds this thread
    first_seq: u64,
    last_seq: u64,
    msg_ids: Vec<[u8; 16]>,     // this thread's messages in this quilt, in seq order
}

struct Filter {
    kind: u8,                    // 1 = Bloom
    k: u8,                       // number of hash functions
    salt: [u8; 16],              // random per quilt
    bits: Vec<u8>,
}
```

Because each `~meta` names the blob before it, the quilts in a shard form a hash-linked chain. A blob ID commits to the quilt's content, so nobody can change an earlier quilt or reorder the chain without changing every blob ID after it. The newest link is on Sui in `ShardHead` (6.2).

With 650 messages across 100 threads and the worst-case filter, `~meta` comes to about 36 KB, or 14 columns at symbol size 8. About 17 KB of that is thread entries and the rest is the filter.

### 5.7 Relevance filter

Each message adds up to 14 principals to its quilt's filter. The relay derives every tag itself from data it has already verified, so a sender can't pollute the filter.

| Class | Principals for each message | Tag |
|---|---|---|
| Thread | The message's thread | `blake2b("quilt-relay/v1/tag/thread" ‖ thread_id)` |
| Address | Every member if the thread has 9 or fewer, otherwise just the sender | `blake2b("quilt-relay/v1/tag/address" ‖ address)` |
| OU | The thread's OU scope, plus up to 3 OUs the sender claims, each checked with `is_governance_member` | `blake2b("quilt-relay/v1/tag/ou" ‖ ou_id)` |

The relay builds the filter like this:

- It inserts each distinct tag once. Call the number of distinct tags n.
- The filter has m = 16.7 × n bits, rounded up to a whole byte, and k = 12. That gives about a 1% chance that a reader testing 30 tags gets a false positive on any given quilt.
- For each tag it computes h = blake2b(salt ‖ tag). It reads h1 as a u64 from bytes 0 to 8 and h2 as a u64 from bytes 8 to 16, with the low bit set. Bit positions are (h1 + i × h2) mod m for i from 0 to k − 1.
- The worst case is 650 messages × 14 tags = 9,100 tags, or about 18.6 KiB. Real quilts repeat threads and senders, so they're usually much smaller.
- The `kind` field leaves room for binary fuse filters, which are about 15% smaller.

v1 tags are plain hashes, so anyone can test whether a given thread, address or OU appears in a quilt. That's about the same exposure as the current SDK, which stores the sender and timestamp in plaintext with every message. Private threads in phase 2 switch to keyed tags.

### 5.8 QuiltSealed event

The relay emits this event by calling `announce` in the same PTB as `system::certify_blob`. The same call moves the shard's `ShardHead` to the new quilt (6.2).

```move
public struct QuiltSealed has copy, drop {
    relay: address,
    blob_id: u256,
    blob_object_id: ID,
    end_epoch: u32,
    quilt_seq: u64,
    shard: u16,
    shard_count: u16,
    prev_blob_id: Option<u256>,
    has_directory: bool,
    first_received_ms: u64,
    last_received_ms: u64,
    message_count: u32,
    filter_kind: u8,
    filter_k: u8,
    filter_salt: vector<u8>,
    filter: vector<u8>,
}
```

`announce` takes `&Blob` and reads the blob ID, end epoch and certified epoch from it. It aborts if the blob isn't certified, so an event can't point at a blob that was never stored.

A pure argument is capped at 16,384 bytes, so the filter goes in as up to 7 chunks. The PTB combines them with MakeMoveVec and the Move function concatenates them. A transaction is capped at 131,072 bytes, which leaves room for about 114 KB of filter, or roughly 55,000 tags.

Events don't add storage cost. On localnet, an event of up to 16 KB cost the 1,000-unit minimum, which is 0.0001 SUI at mainnet's reference gas price. A 112 KB event cost 2,260 units. M0 should re-check these numbers on testnet.

Anyone can call `announce`, so readers only trust events whose `relay` is on their allowlist.

Events aren't part of live object state, and reading old ones takes an indexer or archive. The same data is in each quilt's `~meta` patch, `ShardHead` points at the newest quilt in each shard, and the relay's Blob objects list every quilt. So the full index can be rebuilt from chain state and Walrus alone.

### 5.9 Versioning

The format has to change over time without stranding old clients or old data. These rules apply to every struct in this section.

- `Record.version` is the major version. A reader skips any record whose major version it doesn't know. A major version's layout never changes once released.
- New record types, new `Principal` variants and new `Auth` variants are only ever added at the end of their enum. A reader that meets an unknown record type skips that patch. Patches are self-contained, so skipping one never breaks another.
- New message kinds get new `Content.kind` numbers. `data` is length-prefixed, so old clients still read `reply_to` and keep the message in place, shown as unsupported.
- Optional new fields go in `extensions`. A reader ignores an unknown extension unless `critical` is set, in which case it shows the message as unsupported. Either way the message keeps its `seq`.
- New fields on `QuiltMeta` and `ShardDirectory` need a new major version, because the relay writes them and readers rebuild indexes from them.
- Signed and encrypted bytes are stored exactly as produced. Readers verify the stored bytes and never re-encode before checking a signature or digest, so a newer BCS library can't break old messages.
- The registry of kind numbers and extension tags lives in the `spec/` folder next to the test vectors.

Private threads in phase 2 will need a new envelope that hides `thread_id` and `sender`. That's a new major version, and v1 readers will skip those records.

### 5.10 Attachments

An attachment is a file split into chunks. Each chunk is its own patch in the same quilt as the message that carries it.

```rust
struct AttachmentChunk {
    msg_id: [u8; 16],
    index: u16,                  // position in envelope.chunks
    nonce: [u8; 12],
    ciphertext: Vec<u8>,         // AES-256-GCM with the file key
}
```

The SDK sends an attachment like this:

1. It picks a random 32-byte file key and hashes the plaintext file.
2. It splits the file into chunks of `chunk_bytes` (default 4 MiB) and encrypts each one with the file key. The AAD is `"quilt-relay/v1/chunk" ‖ msg_id ‖ u16_le(index)`, so a chunk can't be moved to another message or position.
3. It encodes each chunk as a `Record`, hashes it to get its `chunk_digest` and lists the digests in `envelope.chunks`.
4. It puts the file key, name, MIME type, size, plaintext hash and chunk range in an `AttachmentRef` inside the encrypted content.

The file key sits inside the message's ciphertext, so only thread members can read the file. The relay sees the number and sizes of chunks, but not names, types or content. Giving each file its own key also means a future forwarding feature can share one file without sharing the thread key.

When the relay receives a bundle, it checks that every chunk's digest matches the signed `envelope.chunks` before it issues a receipt. A reader checks the same digests after fetching, and checks the plaintext hash after decrypting.

Chunking doesn't change how many columns a file takes. It exists so clients can fetch and resume large files in parallel pieces, and so the relay never holds a huge single upload in memory.

v1 limits are `max_attachment_bytes` per message (default 100 MB) and the byte quotas in 7.7.

### 5.11 Rebuilding a thread

A thread member can rebuild a thread's full history, in order, from Sui and Walrus alone. Nothing depends on the relay's database or on an event archive. The reader needs the Thread object, for keys and membership, the `ShardHead` for the thread's shard, and the quilts.

Every thread lives in exactly one shard, worked out from its ID (5.1). Each quilt's `~meta` holds a `ThreadEntry` for every thread it contains, and that entry points at the previous quilt holding the same thread. Following those pointers visits only quilts that hold the thread.

Once a day the relay also writes a directory for each shard. It lists where every thread in the shard last appeared, so a reader doesn't have to walk the whole chain to find a thread that's been quiet for months.

```rust
struct ShardDirectory {
    relay: Address,
    shard: u16,
    as_of_quilt_seq: u64,        // covers quilts up to and including this one
    prev_directory: Option<[u8; 32]>,
    threads: Vec<DirectoryEntry>,
}

struct DirectoryEntry {
    thread_id: Address,
    last_blob_id: [u8; 32],
    last_quilt_seq: u64,
    last_seq: u64,
}
```

The directory goes through the sealer like any other bundle. A small one rides in the next quilt. A large one gets its own quilt, since 12,500 threads come to about 900 KB. `announce` records which quilt holds it in `ShardHead.directory`.

To rebuild a thread:

1. Read the `ShardHead` for the thread's shard. It gives the newest quilt and the newest directory.
2. Walk back from the newest quilt through `prev_blob_id` until you reach the directory's `as_of_quilt_seq`. That covers at most about a day. Each quilt's filter tells you whether to read its thread entries.
3. If the walk didn't find the thread, look it up in the directory to get the last quilt that holds it.
4. From there, follow `ThreadEntry.prev_blob_id` backward. Collect `msg_ids` until the pointer is empty, or the next quilt has expired.
5. Fetch each message patch, and any chunk patches the reader wants, by QuiltPatchId. Verify each message as in 8.2, and check that `thread_id` matches.
6. Order the messages by receipt `seq`. A gap in `seq` is a message that's missing, either still unsealed or dropped by the relay.

The relay writes `~meta` and the directory, so it could leave things out of them. It can't forge or change messages, since each one is signed and receipted. The `seq` check also catches omissions, because the last `seq` in the directory and the receipts held by senders both show what should be there.

History only reaches back as far as the quilts that haven't expired. When the walk reaches an expired quilt, the thread's history ends there.

## 6. Move package

The package has three modules: `thread`, `announce` and `version` (upgrade gating, the same approach Armature uses). It starts upgradeable under a multisig.

### 6.1 thread

```move
public struct Thread has key {
    id: UID,
    creator: address,
    scope: Scope,
    admins: VecSet<address>,
    members: Table<address, MemberInfo>,
    member_count: u64,
    keys: vector<KeyVersion>,
    created_at_ms: u64,
}

public enum Scope has store, copy, drop {
    Members,
    Ou { ou_id: ID },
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
```

| Function | Caller | Effect |
|---|---|---|
| `create(scope, members, encrypted_key, clock)` | Anyone | Creates and shares a Thread with key version 0 |
| `add_members(thread, addresses)` | Admin | Adds members without rotating |
| `remove_members(thread, addresses, new_encrypted_key)` | Admin | Removes members and rotates in one call |
| `leave(thread, new_encrypted_key)` | Member | Removes the caller and rotates |
| `rotate_key(thread, new_encrypted_key)` | Member | Appends a key version |
| `rotate_key_ou(thread, ou, new_encrypted_key)` | OU member | Appends a key version and records the OU's current `encrypt_epoch` |
| `seal_approve(id, thread)` | Seal key servers | Aborts unless the caller is a member and `id` names one of this thread's key versions |
| `seal_approve_ou(id, thread, ou)` | Seal key servers | Same check for OU scope, using `ou::is_governance_member(ou, caller)` |

The module emits `ThreadCreated`, `MembersChanged` and `KeyRotated`, and the relay follows them to keep its membership cache fresh.

Threads are shared objects, so membership changes go through consensus. Messages never touch the Thread object, so that's not a bottleneck.

Seal checks current membership, so a removed member loses access to every key version, including history they could read before. That matches @mysten/messaging. New members can read all earlier history (see open question 4).

OU scope depends on Armature's `ou::is_governance_member` and `ou::encrypt_epoch`. `is_governance_member` is always false on staked OUs, so a staked OU can't scope a thread.

Creating a thread and adding members both lock a storage deposit. Our estimate is 0.01 to 0.02 SUI per thread plus about 0.001 SUI per member, to be measured in M0.

### 6.2 announce

```move
public struct ShardHead has key {
    id: UID,
    relay: address,
    shard: u16,
    quilt_seq: u64,
    head: Option<u256>,          // blob ID of the newest quilt in this shard
    directory: Option<u256>,     // blob ID of the quilt holding the newest ~dir
}

public fun create_shard_head(shard: u16, ctx: &mut TxContext): ShardHead

public fun announce(
    head: &mut ShardHead,
    blob: &Blob,
    quilt_seq: u64,
    shard_count: u16,
    prev_blob_id: Option<u256>,
    has_directory: bool,
    first_received_ms: u64,
    last_received_ms: u64,
    message_count: u32,
    filter_kind: u8,
    filter_k: u8,
    filter_salt: vector<u8>,
    filter_chunks: vector<vector<u8>>,
    ctx: &TxContext,
)
```

This depends on the Walrus package for the `Blob` type and its `blob_id`, `end_epoch` and `certified_epoch` accessors.

The publisher key owns one `ShardHead` per shard, and readers find them through `/v1/info` or by listing the publisher's objects. `announce` aborts unless the sender is `head.relay`, `prev_blob_id` equals `head.head` and `quilt_seq` is higher than `head.quilt_seq`. That way the on-chain head can only move forward along the chain. The shard comes from the head, so the event can't name a different one.

`ShardHead` is an owned object, so updating it doesn't go through consensus. Rewriting it in each certify transaction should cost almost nothing, because the old copy's storage deposit is refunded at 99.99%. M0 should measure it.

## 7. Relay server

The server is written in Rust with tokio and axum, and uses Postgres through sqlx. It's one binary with roles that can run together or on separate machines: `ingest`, `sealer`, `indexer` and `all`.

### 7.1 Repository layout

```
crates/
  protocol/   BCS types, digests, tags, Bloom filter, quilt planner. No I/O. Generates test vectors.
  chain/      Sui and Walrus adapters: gRPC client, transaction building, Walrus client.
  server/     The relay binary.
move/         Move package.
sdk/ts/       TypeScript SDK.
spec/         This document and the test vectors.
```

The server builds on these upstream crates, with versions to pin in M0:

- `walrus-core` for encoding and QuiltV1
- `walrus-sdk` for the storage node client
- `walrus-sui` for contract bindings
- `sui-rpc` for gRPC
- `sui-sdk-types`, `sui-transaction-builder` and `sui-crypto`

It uses gRPC rather than JSON-RPC, because public fullnodes have deprecated JSON-RPC.

### 7.2 API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/v1/messages` | Envelope signature | Submit one bundle (an envelope and its chunks) and get a Receipt back |
| GET | `/v1/messages/{msg_id}` | None | Status: accepted, or sealed with QuiltPatchId, blob ID and transaction digest |
| GET | `/v1/messages/{msg_id}/chunks/{index}` | Member | An unsealed chunk. Sealed chunks come from Walrus |
| GET | `/v1/threads/{thread_id}/messages` | Member | Recent messages by `seq`, sealed or not |
| GET | `/v1/stream` | Member | WebSocket. Subscribe to threads and receive messages and seal notices |
| GET | `/v1/quilts` | None | Catalog of sealed quilts with their meta, by shard and time |
| POST | `/v1/search` | None | Quilts whose filter matches any of the given tags |
| POST | `/v1/sponsor` | Wallet | Sponsor a thread transaction |
| GET | `/v1/info` | None | Relay address, package IDs, `ShardHead` IDs, limits, shard count, filter parameters |

For endpoints marked Member, the client signs a relay-issued challenge with its session key. The relay checks the delegation and the client's membership.

A submission looks like this:

```json
{ "envelope": "<base64 BCS>", "ous": ["0x..."] }
```

`ous` lists the OUs the sender claims for the filter. The relay checks each one before using it.

A message with attachments goes as `multipart/form-data`. The first part is the JSON above, and each following part is one encoded chunk `Record`, in `envelope.chunks` order. The relay streams chunks to disk as they arrive and only answers once it has every one.

| Status | Meaning |
|---|---|
| 202 | Accepted, receipt in the body |
| 400 | Malformed envelope, or a chunk is missing or doesn't match its digest |
| 401 | Bad signature or expired delegation |
| 403 | Sender isn't a member, or an OU claim failed |
| 409 | Duplicate. The body carries the original receipt, so resends are safe |
| 413 | Envelope or attachment too large |
| 422 | Stale key version |
| 429 | Quota exceeded |

The relay checks each submission in this order:

1. Decode the envelope and check its version and size, and the total attachment size.
2. Check that `created_at_ms` is within 5 minutes of the relay's clock.
3. Verify the signature, and the delegation if there is one. Then check every chunk against its digest in `envelope.chunks`.
4. Check that the sender is a current member of the thread. This uses a membership cache fed by Thread events, with an object read on a miss.
5. Check that `key_version` is the thread's latest. The previous version is allowed for 60 seconds after a rotation to cover races.
6. Check each OU claim with `is_governance_member`.
7. Dedupe on `(sender, msg_id)`.
8. Apply quotas.
9. Assign `seq`, sign the receipt and commit to Postgres. Only then respond.

### 7.3 Queues and sealing

There's one queue per shard, and `shard_count` is a deployment setting. A shard's quilt is sealed when any of these happens:

- the next bundle wouldn't fit (5.6)
- the oldest message has waited `max_wait` (default 12 hours)
- an operator drains the queue

A bundle too big for any normal quilt is sealed on its own straight away (5.6), and doesn't close the quilt that's filling.

Quilts in a shard are chained, so the sealer finishes `encoded` for one quilt before it freezes the next. That's when the next quilt learns `prev_blob_id`. Registering and storing can overlap across quilts, but the certify and `announce` transactions run in chain order, because `ShardHead` only moves one link at a time. So a quilt stuck before `certified` holds up the rest of its shard, and alerts should fire on it.

Every `directory_interval` (default 24 hours) the sealer adds a `~dir` bundle for the shard to the next quilt (5.11).

Extra shards are free as long as each one still fills within `max_wait`. That means up to about one shard per 1,300 messages a day costs nothing extra. More shards also put each thread in fewer quilts, which makes discovery cheaper for readers. Beyond that point, each extra shard adds about two minimum-size quilts a day, roughly $4 a year.

Every event and `~meta` patch records `shard_count`, so readers can follow changes to it. A change only affects messages accepted after it.

The sealing state machine is stored in Postgres so a crash at any step can resume safely:

| State | Reached when | On retry |
|---|---|---|
| `frozen` | The message set is fixed and `quilt_seq` assigned | Nothing to redo |
| `encoded` | Quilt bytes are built and the blob ID computed | Rebuilding from the frozen set gives the same blob ID |
| `registered` | `register_blob` has executed and the Blob object ID is saved | Look up the saved digest before resubmitting |
| `stored` | Slivers are on a quorum of storage nodes and confirmations are collected | Re-upload missing slivers |
| `certified` | The `certify_blob` + `announce` PTB has executed | Look up the saved digest before resubmitting |
| `done` | Senders are notified and the live cache is updated | Nothing to redo |

The sealer registers each blob for `retention_epochs`, which defaults to 26.

It never burns Blob objects. They're the lasting on-chain catalog of quilts, and extending storage needs them. Burning would save only about 0.002 SUI per quilt.

The relay uploads straight to storage nodes with the Walrus client. Deployments short on bandwidth can use a Walrus upload relay instead. At 2.5 million messages a day the relay pushes roughly 10 to 25 GB a day to storage nodes.

### 7.4 Treasury and sponsorship

The relay uses two keys. A publisher key pays WAL and gas for quilts and owns the Blob objects. A sponsor key pays gas for users' thread transactions.

- A pool of gas coins lets several transactions run at once.
- Alerts fire on SUI and WAL balances and on daily spend.
- `/v1/sponsor` takes transaction-kind bytes. It checks that every command calls only this package's `thread` functions (MakeMoveVec and pure inputs are also allowed), then sets the gas data, signs as sponsor and returns the bytes for the user to sign. It enforces per-address quotas and a daily spend cap.
- Signing goes through a trait. Development uses keys from a file or environment, and production uses a KMS.

### 7.5 Indexer

The indexer follows checkpoints over gRPC. It keeps `QuiltSealed` events from allowlisted relays, along with Thread events.

When events aren't available, it backfills from chain state. It reads each shard's `ShardHead` and walks the `prev_blob_id` chain through each quilt's `~meta` patch. The Blob objects owned by allowlisted relay addresses are a second catalog it can check the chain against.

It stores quilt meta and filters, and serves `/v1/quilts` and `/v1/search`. It can also cache the patches it has read.

Searching someone else's indexer tells them which tags you're interested in. Clients that care can download the filters for their shard and test them locally.

### 7.6 Retention

The default retention is 26 epochs, about one year. Walrus lets you prepay at most 53 epochs, about two years.

Each deployment picks a renewal policy: `none`, `forever` or `until <date>`. Renewing extends each Blob before it expires and pays for storage again. Each extra year costs about 94% of the original WAL, with no second write fee.

The current Walrus package has storage pools (`create_storage_pool`, `register_pooled_blob`, `extend_storage_pool`). M0 should evaluate them. Renewing one pool might be simpler than extending every blob, and pooled blobs might lock less Sui storage.

### 7.7 Abuse controls

Sending is free for users, so limits matter. v1 has:

- per-address message and byte quotas, and per-thread rate limits
- thread creation quotas and a sponsorship spend cap
- an optional allowlist, for example membership of any Armature OU or tribe
- the 16 KiB envelope limit
- `max_attachment_bytes` per message, and attachment bytes counted toward the daily byte quota

### 7.8 Operations

Metrics:

- queue depth and oldest message age per shard
- seal latency per state
- quilts per day, units per quilt and messages per quilt
- SUI and WAL spent, and balances
- ingest rate, and rejects by reason
- sponsor spend

The server has health and readiness endpoints, structured logs and tracing.

Several ingest instances can run behind a load balancer. Only one sealer works on a given shard at a time, enforced with Postgres advisory locks.

2.5 million messages a day averages about 29 messages a second. Each ingest instance should handle at least 300 a second to cover peaks. At that volume the sealer has to finish a full quilt about every 22 seconds.

Configuration is TOML:

```toml
[relay]
network = "mainnet"
package_id = "0x..."
shard_count = 1
max_wait = "12h"
target_symbol_size = 8
retention_epochs = 26
renewal = "none"
directory_interval = "24h"

[limits]
max_envelope_bytes = 16384
max_attachment_bytes = 100000000
chunk_bytes = 4194304
clock_skew = "5m"
messages_per_minute_per_address = 30
bytes_per_day_per_address = 5000000

[sui]
grpc_url = "https://..."

[walrus]
mode = "direct"        # or "upload_relay"
```

## 8. Client SDK (TypeScript)

The SDK runs in browsers and Node. It builds on @mysten/sui, @mysten/seal and @mysten/walrus, and implements the protocol natively, checked against the shared test vectors (see open question 2).

```ts
const relay = new QuiltRelayClient({
  sui,                         // Sui client (gRPC or GraphQL)
  seal,                        // SealClient
  relayUrl: 'https://relay.example',
  aggregatorUrl: 'https://aggregator.example',
  wallet,                      // signs transactions and personal messages
  outbox: indexedDbOutbox(),   // persisted outbox
});

await relay.connect();         // creates a session key with one wallet prompt

const threadId = await relay.threads.create({ members: [alice, bob] });
const ouThreadId = await relay.threads.create({ scope: { ou: ouId } });
await relay.threads.addMembers(threadId, [carol]);
await relay.threads.removeMembers(threadId, [carol]);   // rotates the key

const { msgId, receipt } = await relay.messages.send(threadId, { text: 'gm' });
await relay.messages.send(threadId, { text: 'fleet plan', attachments: [file] });
relay.outbox.on('sealed', ({ msgId, quiltPatchId }) => { /* ... */ });

const unsubscribe = relay.messages.subscribe([threadId], (msg) => render(msg));
const page = await relay.messages.history(threadId, { beforeSeq, limit: 50, source: 'auto' });
const blob = await relay.attachments.download(msg, 0);   // checks digests and the plaintext hash
const rebuilt = await relay.threads.rebuild(threadId);   // from Sui and Walrus only (5.11)

const quilts = await relay.discover({ address, ou, thread, from, to });
```

### 8.1 Sending

The SDK encodes, compresses, encrypts and signs the message as in 5.2 and 5.3. It always uses the thread's latest key version, and fetches the DEK through Seal if it isn't cached.

For attachments it builds the chunks first, as in 5.10, so their digests can go in the envelope.

It writes the envelope and any chunks to the outbox before posting. Until a receipt arrives it resends with the same `msg_id`, and a 409 returns the original receipt.

It keeps the receipt until the message is sealed. If the message isn't sealed within `max_wait` plus a grace period, the SDK flags it and resubmits, and the receipt is the evidence that the relay dropped it.

### 8.2 Reading

Live messages arrive as WebSocket frames, and the SDK verifies and decrypts them before they reach the app. Recent history comes from the relay, paged by `seq`.

The SDK can also read history without trusting the relay. The quick way is to list the quilts for the thread's shard and time range from an indexer, test each quilt's filter with the thread's tag, and fetch matching patches by QuiltPatchId from any aggregator. When no indexer is available, `threads.rebuild` follows the chain from `ShardHead` as in 5.11. Either way the SDK verifies and decrypts every message itself.

The SDK skips records and content kinds it doesn't know, following 5.9, and shows unknown kinds as unsupported messages in their place.

Attachments download lazily. The SDK fetches a chunk by its QuiltPatchId, checks its digest against the envelope, decrypts it with the file key and checks the plaintext hash once the whole file is in.

For every message the SDK checks the receipt signature, the envelope signature and the delegation. AES-GCM also checks the AAD, which binds the header to the ciphertext.

Reading by patch ID through an aggregator trusts the aggregator to return every patch, but not to get the content right, since every message is signed. Reading the whole quilt and checking it against its blob ID removes that trust too.

### 8.3 Keys

DEKs are cached in memory, with optional encrypted persistence.

The relay session key and the Seal session key each need their own wallet signature today, so logging in takes two prompts (open question 3).

On OU-scoped threads the SDK checks `ou::encrypt_epoch` before sending, and rotates first if it has moved.

## 9. Security and trust model

| Party | Can | Can't |
|---|---|---|
| Relay operator | See sender, thread, members, OU claims, IP address, timing and size. Delay messages up to `max_wait` or drop them | Read content. Forge or change messages. Hide a drop from a sender holding a receipt |
| Public | Read every quilt and event: ciphertext, sender, thread ID, timestamps, key version, sizes and the number and sizes of attachment chunks. Test whether a thread, address or OU appears in a quilt | Read content, or attachment names, types and content |
| Removed member | Decrypt messages under key versions they cached before removal | Get any key from Seal after removal. Decrypt messages sent after the rotation |
| Seal key servers | Release keys to anyone the policy approves | Decrypt alone, when the threshold is above one |
| Walrus | Fail to serve data before its end epoch, if enough storage nodes fail | Change data without detection, because blob IDs commit to content |

Threats and mitigations:

| Threat | Mitigation |
|---|---|
| Spam on a free service | Quotas, membership checks, spend caps |
| Replayed messages | Dedupe on `(sender, msg_id)`, the clock-skew window, delegation expiry |
| Filter pollution | The relay computes every tag from data it has verified |
| Stolen relay key, publishing fake quilts | Readers verify each message's signature, so fake content fails |
| Stolen relay key, draining funds | Separate publisher and sponsor keys, spend caps, KMS |
| Stale keys after a member is removed | Rotation happens in the same transaction as the removal |
| Relay swaps or drops attachment chunks | Chunk digests are in the signed envelope, and chunk AAD binds each chunk to its message and position |
| Relay leaves messages out of `~meta` or the directory | Receipt `seq` is contiguous per thread, so gaps show, and senders hold receipts |
| Relay rewrites history in the quilt chain | Each `~meta` commits to the previous blob ID, and `ShardHead` only moves forward |

Ciphertext stays public for the whole retention period, so a key compromised later exposes everything already stored under that key.

## 10. Persistence

| Data | Where | How long |
|---|---|---|
| Unsealed messages | Relay Postgres and senders' outboxes | Up to `max_wait` (12 hours) |
| Sealed messages | Walrus quilts | Until the end epoch, one year by default, longer if renewed |
| Attachments | Chunk patches in the same quilt as their message | Same as the message |
| Quilt chain and thread pointers | `~meta` patches, plus `ShardHead` on Sui | Patches last as long as their quilt. `ShardHead` is permanent |
| Thread directory | `~dir` patches, one a day per shard | As long as their quilt |
| Filters | `QuiltSealed` events and `~meta` patches | Events need an archive or indexer once full nodes prune them. Patches last as long as the quilt |
| Quilt catalog | Blob objects owned by the relay | As long as they aren't burned |
| Thread keys and membership | Thread objects on Sui | Permanent |

A message stays readable as long as its quilt hasn't expired, the Seal key servers are running and the Thread object exists.

## 11. Cost model

The model assumes:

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

These figures assume 650 messages per quilt. Thread entries in `~meta` bring that down to about 645, which raises costs by under 1%.

Thread creation adds an estimated 0.01 to 0.02 SUI per thread, to be measured in M0.

Attachments cost whatever columns they take. A file that fits in a normal quilt at symbol size 8 costs nothing extra on its own, but pushes out messages that then need another quilt. Each column is worth about 1/645 of a quilt, or roughly $0.00001.

| Attachment | Placement | Quilt | Cost |
|---|---|---|---|
| 250 KB image | Normal quilt, 94 columns, room left for about 550 messages | 69 units | About $0.0009 in displaced messages |
| 1.5 MB file | Normal quilt, 562 columns, room left for about 84 messages | 69 units | About $0.005 in displaced messages |
| 10 MB file | Own quilt, symbol size 46 | 105 units | $0.009 |
| 100 MB file | Own quilt, symbol size 466 | 506 units | $0.037 |
| 1 GB file | Own quilt, symbol size 4,838 | 4,680 units | $0.33 |

The planner rule in 5.6 matters here. Put a 10 MB file into a quilt that already holds 646 messages, and it gets only about 7 columns. Every column then has to widen to fit it, the symbol size goes from 8 to 1,616, and the quilt bills 1,604 units ($0.12) instead of 69 ($0.006).

Each shard's daily directory costs at most one minimum-size quilt a day, about $2 a year, and less when it fits in a normal quilt.

The model leaves out off-chain costs:

- hosting for the relay, Postgres and the indexer
- bandwidth
- Sui gRPC and archive access
- any fees mainnet Seal key servers charge

The WAL price matters most, because WAL is about 80% of the bill. Each extra $0.01 on the WAL price adds about $3,100 a year at 2.5 million messages a day. Two years of retention costs about 1.97× the WAL line.

Packed patches (phase 2) put several messages in each patch, in about 600 groups per quilt. Sealing every minute at 2.5 million a day brings the cost down to about $3,700 a year. The trade-off is that a read fetches a few messages instead of one.

Compression saves about 2% on full quilts, because they run out of columns before they run out of bytes. On packed quilts it saves 12 to 30%.

## 12. Testing

The Rust protocol crate generates test vectors for records, envelopes, content kinds, chunks, digests, AAD, receipts, `~meta`, directories, tags, filter bits and quilt plans, and the TS SDK checks them in CI. That's what keeps the two implementations in step.

| Test | What it checks |
|---|---|
| Property tests | The filter's false positive rate matches its target, and the quilt planner agrees with walrus-core, including bundles with attachments and oversize bundles |
| Version skew | A v1 reader handles records, kinds and extensions it doesn't know as 5.9 says, and keeps thread order |
| Rebuild | With the relay and indexer offline, `threads.rebuild` returns every sealed message in `seq` order from Sui and Walrus, and reports gaps that were planted |
| Move unit tests | Membership, rotation, `seal_approve` and `announce` |
| Sealer crash tests | Killing the process in every state still finishes the quilt, without duplicating or losing it |
| End-to-end tests | The full flow on Sui localnet and Walrus testnet. Testnet epochs last one day, which makes expiry and renewal easy to test |
| Load test | 2.5 million messages a day with a daily traffic swing |
| Fuzzing | The record and envelope decoders, and the ingest endpoint including multipart bundles |

## 13. Milestones

| Milestone | Scope | Done when |
|---|---|---|
| M0 Protocol | Finalize formats, the kind registry and test vectors, Move package with `ShardHead` on localnet, measure thread costs, event gas and `ShardHead` gas, evaluate storage pools | Vectors pass in Rust and TS, and costs are measured |
| M1 Relay core | Ingest with bundles, queue, sealer state machine with chaining and oversize quilts, register, certify and announce on testnet, directories, metrics | Quilts seal on testnet in chain order and survive crash tests |
| M2 SDK v0 | Session keys, sponsored thread transactions, sending with an outbox, attachments, live stream, relay history | The demo app runs on the SDK and sends files |
| M3 Trustless reads | Indexer, chain backfill, filter search, Walrus patch reads, `threads.rebuild` | History is readable with the relay and indexer offline |
| M4 Scale and ops | Sharding, several ingest instances, renewals, quotas, spend caps, KMS signer, dashboards | The load test passes at 2.5 million a day |
| M5 Mainnet | Audit of the Move package and protocol, mainnet deploy, docs, open source release | Public release |

Phase 2 covers:

- private threads, with encrypted headers, keyed tags salted by time window, and OU tag keys that Seal releases to OU members. Keyed tags stop the relay linking a thread across windows, so per-thread pointers and directories will need another design there
- edits, redactions, reactions and thread metadata (content kinds 2 to 5)
- forwarding attachments without uploading them again
- packed patches
- binary fuse filters
- more than one relay per thread
- a Rust/WASM core for the SDK

## 14. Open questions

1. Which license? Apache-2.0 would match Sui, Walrus and Seal.
2. Should the SDK be native TypeScript checked against test vectors, or the Rust protocol crate compiled to WASM? Native TS is smaller and easier to audit. WASM means one implementation.
3. Can the relay session and the Seal session key come from one wallet signature, so login takes one prompt?
4. Should new members be able to read history from before they joined? Today every current member can read every key version. Restricting that means rotating on every add, and checking `added_at_ms` in `seal_approve`.
5. Is matching the current SDK's public metadata (sender, thread and time in plaintext) acceptable for launch, or do private threads need to ship first?
6. Who pays for renewal after the first year? Should retention be a per-thread setting?
7. Readers currently trust the relay's membership check. Should the SDK also check membership at send time against Thread events?
8. Should a thread pin one relay, or should senders be able to use any allowlisted relay, with readers merging messages by receipt?
9. Should shard count be fixed per deployment, or adjusted as volume changes?
10. OU scope only works with board-governed OUs, since `is_governance_member` is false on staked OUs. Is that enough for launch?
11. Do Walrus storage pools cut per-quilt cost and simplify renewal enough to use from day one?
12. What's the final name?
13. Is 100 MB the right attachment limit for launch, and should large files count against a separate quota?
14. Should the thread directory live on Sui instead, for example as a table on `ShardHead`? That would make step 3 of 5.11 a single object read, at the cost of a Sui write per active thread per day.
15. Should `reply_to` threads within a thread get their own entry in `~meta`, so a client can load one reply chain without the whole thread?

## Appendix A. Limits and constants

| Constant | Value | Source |
|---|---|---|
| Walrus shards | 1,000 | Mainnet system object |
| QuiltV1 grid | 334 rows × 667 columns | RS2 encoding on 1,000 shards |
| Quilt index | At most 10 columns | Walrus SDK |
| Column width at symbol size 8 | 2,672 B | 334 rows × 8 |
| Largest bundle in a normal quilt | About 1.5 MB at symbol size 8 | Column math |
| Record magic | 0x534d ("SM") | This spec |
| Default chunk size | 4 MiB | This spec |
| Default attachment limit | 100 MB per message | This spec |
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
