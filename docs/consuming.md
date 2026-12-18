# How messages are consumed

This covers the read side. An indexer follows Sui, reads quilt manifests from Walrus and keeps a database. That database then answers two kinds of request: one thread's history, and everything a user is allowed to read. Section numbers point at [the spec](../spec/quilt-relay-spec.md), and [`examples/read-thread.ts`](../examples/read-thread.ts) runs the client half of it against the example quilt.

In the spec a channel is a `Thread` object on Sui. Replies inside a channel are messages with `reply_to` set.

Content is end-to-end encrypted. The indexer and API only ever handle ciphertext and plaintext metadata (thread, sender, seq, time, sizes). Decryption and decompression always happen on the client, with keys it gets from Seal.

## Indexing: Sui events and Walrus into a database

```mermaid
flowchart TD
  subgraph SUI["Sui"]
    CP["Checkpoints over gRPC"]
    SH["ShardHead objects"]
  end

  subgraph IDX["Indexer"]
    F1{"Event type?"}
    F2["Thread events<br/>ThreadCreated, MembersChanged, KeyRotated"]
    F3{"QuiltSealed from an<br/>allowlisted relay?"}
    F4["Fetch quilt index and ~meta patch<br/>from a Walrus aggregator"]
    F5["Check ~meta: prev_blob_id matches<br/>the last quilt for this shard"]
    F6["Parse ThreadEntry rows<br/>thread, seq range, msg_ids, prev quilt"]
    F7["Optional: fetch message patches<br/>and cache the ciphertext"]
    BF["Backfill and repair:<br/>walk prev_blob_id from ShardHead"]
  end

  subgraph DB["Postgres"]
    T1[("threads<br/>thread_members<br/>thread_keys")]
    T2[("quilts<br/>with filter bits")]
    T3[("quilt_threads")]
    T4[("messages<br/>msg_id, thread, seq,<br/>sender, created_at, patch")]
    T5[("patch_cache<br/>raw Record bytes")]
  end

  CP --> F1
  F1 -- "thread module" --> F2 --> T1
  F1 -- "announce module" --> F3
  F3 -- no --> DROP["Ignore"]
  F3 -- yes --> F4 --> F5 --> F6
  F6 --> T2
  F6 --> T3
  F6 --> T4
  F6 --> F7 --> T5
  F5 -- "gap in the chain" --> BF
  SH --> BF --> F4
```

The indexer only trusts `QuiltSealed` events whose `relay` is on its allowlist, because anyone can call `announce` (5.8). It checks each quilt's `prev_blob_id` against the last quilt it saw for that shard. A mismatch means it missed a quilt, so it walks back from `ShardHead` to fill the gap (7.5).

Message rows come from `~meta` alone. The thread entries hold every `msg_id`, and the patch names follow from them, so the indexer doesn't need to download message patches. It can still cache them in `patch_cache` to serve reads faster than an aggregator.

`sender` and `created_at` are inside each message's envelope, not in `~meta`. An indexer that wants them in `messages` has to fetch the patches. They're plaintext in v1, so it doesn't need a key.

### Schema

```sql
create table threads (
  thread_id      bytea primary key,
  scope_ou       bytea,                 -- null for member-scoped threads
  shard          int  not null,
  created_at     timestamptz not null
);

create table thread_members (
  thread_id      bytea references threads,
  address        bytea,
  added_at       timestamptz not null,
  removed_at     timestamptz,           -- null while still a member
  primary key (thread_id, address, added_at)
);

create table thread_keys (
  thread_id      bytea references threads,
  key_version    int,
  encrypted_key  bytea not null,        -- Seal ciphertext, useless without Seal approval
  ou_epoch       bigint,
  primary key (thread_id, key_version)
);

create table quilts (
  blob_id        bytea primary key,
  relay          bytea not null,
  shard          int  not null,
  quilt_seq      bigint not null,
  prev_blob_id   bytea,
  end_epoch      int  not null,
  first_received timestamptz not null,
  last_received  timestamptz not null,
  message_count  int  not null,
  filter_k       smallint not null,
  filter_salt    bytea not null,
  filter_bits    bytea not null,
  has_directory  boolean not null,
  tx_digest      bytea not null,
  unique (relay, shard, quilt_seq)
);

create table quilt_threads (            -- one row per ThreadEntry
  blob_id        bytea references quilts,
  thread_id      bytea,
  first_seq      bigint not null,
  last_seq       bigint not null,
  prev_blob_id   bytea,
  primary key (blob_id, thread_id)
);

create table messages (
  thread_id      bytea not null,
  seq            bigint not null,
  msg_id         bytea not null,
  blob_id        bytea not null references quilts,
  patch_name     text  not null,        -- base64url(msg_id)
  sender         bytea,                 -- filled once the patch is read
  created_at     timestamptz,
  chunk_count    int,
  primary key (thread_id, seq)
);
create index on messages (msg_id);

create table patch_cache (
  blob_id        bytea,
  patch_name     text,
  record         bytea not null,        -- exact Record bytes, still encrypted
  primary key (blob_id, patch_name)
);
```

`messages` is keyed on `(thread_id, seq)`, which makes "page back from seq N" a single index scan. It also makes gaps easy to find, since a missing seq is a missing row.

## Request 1: one channel's history

A user opens a channel and scrolls back. The API proves the caller is a member and returns encrypted records. The client does the rest.

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant C as Client SDK
  participant API as Relay or indexer API
  participant DB as Postgres
  participant AGG as Walrus aggregator
  participant SEAL as Seal key servers
  participant SUI as Sui

  U->>C: Open channel, scroll back
  C->>API: GET /v1/threads/{thread_id}/messages?before_seq=N&limit=50<br/>signed challenge from the session key
  API->>DB: Is the caller in thread_members?
  API->>DB: messages where thread_id = T and seq < N<br/>order by seq desc limit 50
  alt Records cached
    DB-->>API: patch_cache rows
  else Not cached
    API->>AGG: GET /v1/blobs/by-quilt-patch-id/{id} per message
    AGG-->>API: Record bytes
  end
  API-->>C: Records, plus any unsealed messages from the queue
  C->>C: Verify receipt signature and envelope signature
  opt DEK for this key_version not cached
    C->>SEAL: Request key for thread_id ‖ key_version<br/>with Seal session key
    SEAL->>SUI: Dry-run seal_approve, is the caller a member?
    SUI-->>SEAL: OK
    SEAL-->>C: Key shares
    C->>C: Combine shares, decrypt Seal ciphertext to DEK
  end
  C->>C: AES-GCM decrypt with the DEK, AAD = envelope header
  C->>C: zstd decompress if flag bit 0 is set
  C->>C: Parse Content by kind, unknown kinds shown as unsupported
  C->>C: Order by seq, flag gaps
  C-->>U: Render messages
  opt User opens an attachment
    C->>AGG: GET chunk patches by QuiltPatchId
    C->>C: Check chunk digests, decrypt with file key, check plaintext hash
  end
```

The API never sees plaintext, so a compromised API can withhold messages but can't read or forge them. Withholding shows up as a gap in `seq`. A client that doesn't trust the API can skip it entirely and read straight from Walrus (5.11).

## Request 2: everything a user can read

This is for a fresh install, a second device or an export. The client works out which threads it can decrypt, finds the quilts that hold them, downloads the records and decrypts everything locally.

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant C as Client SDK
  participant API as Indexer API
  participant AGG as Walrus aggregator
  participant SEAL as Seal key servers
  participant L as Local store

  U->>C: Sync everything
  C->>API: Threads where I'm a member,<br/>plus threads scoped to my OUs
  API-->>C: thread_ids, key versions, shards
  loop Each thread
    C->>API: quilt_threads rows for this thread
    API-->>C: blob_ids with seq ranges and msg_ids
  end
  Note over C,API: A client that won't reveal its interests downloads<br/>the shard's quilt filters instead and tests its own tags
  C->>SEAL: One batched request for every thread_id ‖ key_version
  SEAL-->>C: Key shares for the threads that approve
  par Fetch in parallel
    C->>AGG: Message patches by QuiltPatchId
    AGG-->>C: Record bytes
  end
  loop Each record
    C->>C: Check signatures, decrypt, decompress, parse
    C->>L: Store by thread_id and seq
  end
  C->>C: Check each thread's seq runs for gaps
  C-->>U: History ready, attachments download on demand
```

Seal approves a key only while the caller is a current member (6.1). A thread the user has left stays listed in the indexer, but Seal refuses its keys, so its messages stay unreadable.

Downloading by `msg_id` costs one aggregator request per message. For a big sync it's cheaper to fetch whole quilts, which come back from an aggregator as about 1.5 to 2 MB each, and keep just the patches for the user's threads. The SDK's `source: 'auto'` picks one or the other depending on how many of a quilt's messages it needs.

## Without an indexer

Every request above can also be served from chain state and Walrus alone, which is slower but needs no trust in anyone's database. The client reads the thread's `ShardHead`, walks the quilt chain to the thread's newest quilt, and follows the thread's `prev_blob_id` pointers back (5.11). `threads.rebuild` in the SDK does this, and [`read-thread.ts`](../examples/read-thread.ts) shows the parsing and verification for a single quilt.
