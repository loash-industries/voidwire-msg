# How messages are consumed

This covers the read side. An indexer follows Sui and gateway feeds, reads quilt manifests from Walrus and keeps a database. It can follow every gateway or a chosen few, and anyone can run one, gateway or not. That database then answers two kinds of request: one thread's history, and everything a user is allowed to read. Section numbers point at [the spec](../spec/voidwire-msg-spec.md), and [`examples/read-thread.ts`](../examples/read-thread.ts) runs the client half of it against the example quilt.

> **What's built.** This page describes the design. This repository doesn't include an indexer yet (milestone M3), so today:
>
> - **History.** The reference gateway serves a thread's history from its own database through `GET /v1/threads/{id}/messages`, which is Request 1 below without a separate indexer.
> - **Discovery.** It offers Bloom-filter search over its own quilts with `POST /v1/search`.
> - **Walrus reads.** The SDK reads sealed messages straight from Walrus with `messages.fromWalrus`, given each message's QuiltPatchId and slot.
>
> Following other gateways' feeds, cross-gateway indexing, and rebuilding a thread from the chain alone are not built yet.

In the spec a channel is a `Thread` object on Sui. Replies inside a channel are messages with `reply_to` set. `reply_to` is in the plaintext envelope, so an indexer can store reply structure without any key.

Content is end-to-end encrypted. The indexer and API only ever handle ciphertext and plaintext metadata (thread, sender, gateway, position, time, sizes). Decryption and decompression always happen on the client, with keys it gets from Seal.

## Indexing: Sui events and Walrus into a database

```mermaid
flowchart TD
  subgraph SUI["Sui"]
    CP["Checkpoints over gRPC"]
    SH["GatewayCap objects"]
  end

  subgraph FEEDS["Gateway feeds (7.2)"]
    FM[".msg items"]
    FS[".sealed items"]
  end

  subgraph IDX["Indexer"]
    F1{"Event type?"}
    F2["Thread events<br/>ThreadCreated, MembersChanged,<br/>KeyRotated, GatewayChanged"]
    FG["GatewayCap events<br/>GatewayMinted"]
    F3{"QuiltSealed from a<br/>gateway this indexer follows?"}
    F4["Fetch quilt index and quilt.meta patch<br/>from a Walrus aggregator"]
    F5["Check quilt.meta: it agrees with the event,<br/>and prev_blob_id matches<br/>the last quilt for this gateway"]
    F6["Parse ThreadEntry rows<br/>thread, term, seq range, msg_ids, prev quilt"]
    F7["Optional: fetch packs<br/>and cache the ciphertext"]
    BF["Backfill and repair:<br/>walk prev_blob_id from the cap's head"]
    FF["Unsealed messages and<br/>msg_id to QuiltPatchId"]
  end

  subgraph DB["Postgres"]
    T0[("gateways<br/>gateway_urls")]
    T1[("threads<br/>thread_members<br/>thread_keys<br/>thread_gateways")]
    T2[("quilts<br/>with filter bits")]
    T3[("quilt_threads")]
    T4[("messages<br/>msg_id, thread, term, seq,<br/>sender, created_at, reply_to, patch")]
    T5[("patch_cache<br/>raw Record bytes")]
  end

  CP --> F1
  F1 -- "thread module" --> F2 --> T1
  F1 -- "GatewayMinted" --> FG --> T0
  F1 -- "QuiltSealed" --> F3
  F3 -- no --> DROP["Ignore"]
  F3 -- yes --> F4 --> F5 --> F6
  F6 --> T2
  F6 --> T3
  F6 --> T4
  F6 --> F7 --> T5
  F5 -- "gap in the chain" --> BF
  SH --> BF --> F4
  FM --> FF
  FS --> FF
  FF --> T4
  FF --> T5
```

Anyone can mint a `GatewayCap` and announce its own quilts (5.8), so an event only proves that its gateway stored the quilt. The indexer stores quilts from every gateway it follows, all of them by default. It doesn't decide which messages are valid. Readers do that from the Thread object: a message's position counts only if the gateway that announced its quilt is the one `Thread.gateways` names for that term (5.5). The indexer checks each quilt's `prev_blob_id` against the last quilt it saw for that gateway. A mismatch means it missed a quilt, so it walks back from the `GatewayCap`'s head to fill the gap (7.5). It also compares each `quilt.meta` with its `QuiltSealed` event. The event is the record that counts, so a quilt whose `quilt.meta` disagrees with it is flagged and not served (5.8).

The indexer also follows the feeds of the gateways it indexes. `.msg` items give it each message as soon as it's accepted, so it can serve unsealed messages for any thread. `.sealed` items give it each message's QuiltPatchId the moment its quilt is announced. The feed is a convenience: positions on it are provisional until sealed, and everything it says about sealed messages can be checked against `quilt.meta`.

Message rows come from `quilt.meta` alone. The thread entries hold every `msg_id` and its slot, the pack and the index in the pack, so the indexer doesn't need to download packs. It can still cache them in `patch_cache` to serve reads faster than an aggregator.

`sender`, `created_at` and `reply_to` are inside each message's envelope, not in `quilt.meta`. An indexer that wants them in `messages` has to fetch the packs. They're plaintext in v1, so it doesn't need a key.

A `quilt.meta` with a version the indexer doesn't know still yields its link prefix, which holds the chain link and every `ThreadEntry` (5.9). The indexer keeps those and stores the raw record for the rest.

### Schema

```sql
create table gateways (
  gateway_id     bytea primary key,     -- GatewayCap object ID
  owner          bytea not null,        -- address holding the cap, which owns its Blobs
  head_blob_id   bytea,
  quilt_seq      bigint not null,
  directory      bytea,                 -- quilt holding the newest directory
  dir_buckets    int  not null
);

create table gateway_urls (             -- learned off chain: config, /v1/info, wrong_gateway errors
  gateway_id     bytea references gateways,
  url            text,
  verified_at    timestamptz not null,  -- when /v1/info at this URL last reported this gateway_id
  primary key (gateway_id, url)
);

create table threads (
  thread_id      bytea primary key,
  scope          text not null,         -- members, ou
  scope_data     bytea not null,        -- empty for members, the OU's ID for ou
  rotation_due   boolean not null,      -- a member left and nobody has rotated yet (5.4)
  created_at     timestamptz not null
);

create table thread_gateways (          -- Thread.gateways, one row per term
  thread_id      bytea references threads,
  term           int,
  gateway_id     bytea not null references gateways,
  started_at     timestamptz not null,
  primary key (thread_id, term)
);

create table thread_members (           -- one row per membership period (6.1)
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
  gateway_id     bytea not null references gateways,
  quilt_seq      bigint not null,
  prev_blob_id   bytea,
  end_epoch      int  not null,
  announced_at   timestamptz not null,  -- QuiltSealed.announced_at_ms, which effective times are built on (5.5)
  package_version int not null,         -- the package version that announced it (6.3)
  first_received timestamptz not null,
  last_received  timestamptz not null,
  message_count  int  not null,
  meta_version   int  not null,
  filter_type    text not null,         -- bloom; unknown types always match
  filter_data    bytea not null,        -- BCS of the filter type's struct
  dir_buckets    int  not null,         -- 0 if this quilt holds no directory
  tx_digest      bytea not null,
  unique (gateway_id, quilt_seq)
);

create table quilt_threads (            -- one row per ThreadEntry
  blob_id        bytea references quilts,
  thread_id      bytea,
  term           int  not null,
  first_seq      bigint not null,
  last_seq       bigint not null,
  prev_blob_id   bytea,
  primary key (blob_id, thread_id)
);

create table messages (
  thread_id      bytea not null,
  term           int    not null,
  seq            bigint not null,
  msg_id         bytea not null,
  gateway_id     bytea not null,        -- the gateway that accepted it, from StoredMessage
  blob_id        bytea references quilts, -- null while unsealed, known from the feed
  quilt_patch_id text,                  -- the pack's, from the feed's .sealed item or derived from quilt.meta
  pack           int,                   -- slot: the pack, patch 'p' followed by this number. Null while unsealed
  pack_index     int,                   -- slot: the message's index in the pack
  sender         bytea,                 -- filled once the patch is read
  reply_to       bytea,                 -- msg_id this replies to, from the envelope
  created_at     timestamptz,
  chunk_count    int,
  primary key (thread_id, term, seq)
);
create index on messages (msg_id);
create index on messages (thread_id, reply_to) where reply_to is not null;

create table patch_cache (
  blob_id        bytea,
  patch_name     text,
  record         bytea not null,        -- exact Record bytes, still encrypted
  primary key (blob_id, patch_name)
);
```

`messages` is keyed on `(thread_id, term, seq)`, which makes "page back from position N" a single index scan. Rows from the feed arrive with `blob_id` null and fill it in when the `.sealed` item comes. It also makes gaps easy to find, since a missing seq within a term is a missing row. Rows whose `gateway_id` doesn't match `thread_gateways` for their term are kept but flagged, since readers will reject them.

## Request 1: one channel's history

A user opens a channel and scrolls back. The API proves the caller is a member and returns encrypted records. The client does the rest. Any gateway or indexer can answer it, including the newest messages that aren't sealed yet, as long as it follows the home gateway's feed. Reading never has to go through the home gateway (5.12).

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant C as Client SDK
  participant API as Any gateway or indexer API
  participant DB as Postgres
  participant AGG as Walrus aggregator
  participant SEAL as Seal key servers
  participant SUI as Sui

  U->>C: Open channel, scroll back
  C->>API: GET /v1/threads/{thread_id}/messages?before=term.seq&limit=50<br/>Quilt-Auth: request signed by the session key
  API->>DB: Is the caller in thread_members?
  API->>DB: messages where thread_id = T and (term, seq) < N<br/>order by term desc, seq desc limit 50
  alt Records cached
    DB-->>API: patch_cache rows
  else Not cached
    API->>AGG: GET /v1/blobs/by-quilt-patch-id/{id} per pack
    AGG-->>API: Pack Record bytes, then the message at its index
  end
  API-->>C: Records, unsealed ones included if it follows the home gateway's feed
  C->>SUI: Thread.gateways and those GatewayCaps (cached)
  C->>C: Check the stored gateway is the term's gateway and announced the quilt<br/>(unsealed: position provisional),<br/>then the envelope signature and delegation,<br/>then that the sender was a member at the effective time
  opt DEK for this key_version not cached
    C->>SEAL: Request key for thread_id ‖ key_version<br/>with Seal session key
    SEAL->>SUI: Dry-run seal_approve, is the caller a member?
    SUI-->>SEAL: OK
    SEAL-->>C: Key shares
    C->>C: Combine shares, decrypt Seal ciphertext to DEK
  end
  C->>C: Decrypt with the envelope's cipher and the DEK, AAD = envelope header
  C->>C: zstd decompress if compression is "zstd"
  C->>C: Parse Content by kind name and version,<br/>unknown ones shown as unsupported
  C->>C: Order by (term, seq), flag gaps
  C-->>U: Render messages
  opt User opens an attachment
    C->>AGG: GET chunk patches by QuiltPatchId
    C->>C: Check chunk digests, decrypt with file key, check plaintext hash
  end
```

The API never sees plaintext, so a compromised API can withhold messages but can't read or forge them. Withholding shows up as a gap in `seq` within a term. A client that doesn't trust the API can skip it entirely and read straight from Walrus (5.11).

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
  API-->>C: thread_ids, key versions, gateway history
  loop Each thread
    C->>API: quilt_threads rows for this thread, every term
    API-->>C: blob_ids with terms, seq ranges and msg_ids
  end
  Note over C,API: A client that won't reveal its interests downloads<br/>each gateway's quilt filters instead and tests its own tags
  C->>SEAL: One batched request for every thread_id ‖ key_version
  SEAL-->>C: Key shares for the threads that approve
  par Fetch in parallel
    C->>AGG: Packs by QuiltPatchId
    AGG-->>C: Pack Record bytes, one per run of messages
  end
  loop Each record
    C->>C: Check signatures, decrypt, decompress, parse
    C->>L: Store by thread_id, term and seq
  end
  C->>C: Check each thread's seq runs for gaps, per term
  C-->>U: History ready, attachments download on demand
```

Seal approves a key only while the caller is a current member (6.1). A thread the user has left stays listed in the indexer, but Seal refuses its keys, so its messages stay unreadable.

Downloading by pack costs one aggregator request per pack, and consecutive messages often share one. For a big sync it can be cheaper to fetch whole quilts, up to 24 MiB each, and keep just the messages for the user's threads. The planned `source: 'auto'` history option (spec 8) will pick one or the other, depending on how many of a quilt's messages it needs.

## Without an indexer

Every request above can also be served from chain state and Walrus alone, which is slower but needs no trust in anyone's database. The client reads `Thread.gateways`, and for each term reads that gateway's `GatewayCap`, walks the quilt chain back to the newest directory, looks the thread up in its bucket of the directory if it hasn't found it yet, and follows the thread's `prev_blob_id` pointers back (5.11). The SDK's planned `threads.rebuild` (milestone M3) will do this. Today, [`read-thread.ts`](../examples/read-thread.ts) shows the parsing and verification for a single quilt.
