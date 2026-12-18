# How messages are packed into quilts

This walks a message from the sender's device to a sealed quilt on Walrus. Section numbers point at [the spec](../spec/quilt-relay-spec.md). The worked example in [`examples/`](../examples) builds a real quilt this way.

## From the client to a sealed quilt

```mermaid
flowchart TD
  subgraph C["Client SDK"]
    C1["Compose message<br/>text, reply_to, mentions"] --> C2{"Attachments?"}
    C2 -- yes --> C3["New random file key per file<br/>split into chunks, AES-GCM each chunk<br/>AAD = msg_id ‖ chunk index"]
    C3 --> C4["Encode each chunk as a Record<br/>chunk_digest = blake2b of the Record"]
    C4 --> C5
    C2 -- no --> C5["Content = kind + reply_to + data<br/>AttachmentRef holds file key, name, chunk range"]
    C5 --> C6["zstd if it's smaller"]
    C6 --> C7["AES-256-GCM with the thread DEK<br/>AAD = envelope header incl. chunk digests"]
    C7 --> C8["Sign envelope with session key<br/>wallet-signed delegation attached"]
    C8 --> C9[("Outbox")]
    C9 --> C10["POST /v1/messages<br/>envelope + chunk Records as one bundle"]
  end

  subgraph R["Relay ingest"]
    R1["Verify signature and delegation"] --> R2["Check chunk digests against envelope"]
    R2 --> R3["Check membership, key version, OU claims"]
    R3 --> R4["Dedupe on sender + msg_id, quotas"]
    R4 --> R5["Assign per-thread seq<br/>sign Receipt"]
    R5 --> R6[("Postgres queue<br/>one per shard")]
  end

  C10 --> R1
  R5 -- "receipt" --> C9
  R6 -- "WebSocket push" --> LIVE["Online members"]

  subgraph S["Sealer, one per shard"]
    S1["Take next bundle in order"] --> S2{"Fits an empty quilt<br/>at symbol size 8?"}
    S2 -- "no, about 1.5 MB or more" --> S3["Seal it alone in its own quilt<br/>symbol size sized to fit"]
    S2 -- yes --> S4{"Fits the columns left<br/>in the current quilt?"}
    S4 -- yes --> S5["Add message + chunks together"]
    S5 --> S6{"Oldest message waited 12 h?"}
    S6 -- no --> S1
    S4 -- no --> S7["Seal current quilt"]
    S6 -- yes --> S7
    S7 --> S8["Add ~dir if a directory is due"]
    S8 --> S9["Write ~meta: prev_blob_id,<br/>ThreadEntry per thread with its prev quilt,<br/>Bloom filter of thread, address, OU tags"]
  end

  R6 --> S1

  subgraph W["Store and announce"]
    W1["Encode QuiltV1<br/>compute blob ID"] --> W2["Sui: register_blob<br/>pays WAL for 26 epochs"]
    W2 --> W3["Upload slivers to storage nodes"]
    W3 --> W4["Sui, one PTB:<br/>certify_blob + announce<br/>emits QuiltSealed, moves ShardHead"]
    W4 --> W5["Tell senders their QuiltPatchIds<br/>outbox entries cleared"]
  end

  S3 --> W1
  S9 --> W1
```

A few rules hold everything together:

- A bundle is a message and all of its chunks, and it never splits across quilts (5.6).
- A quilt closes when the next bundle won't fit at the target symbol size, or when its oldest message has waited 12 hours (7.3).
- Every column in a quilt has the same width, so a big file never goes into a normal quilt. It would widen all 667 columns and multiply the bill (11).
- Quilts in a shard are certified in order, because each `~meta` names the quilt before it and `ShardHead` only moves one link at a time (7.3).

## What a sealed quilt looks like

The example quilt has six messages from two threads, one attachment in two chunks, a directory and the manifest. The Walrus SDK sorts patches by identifier, so the order below isn't the order messages arrived in.

| Columns | Patch | Record | Thread | What it is |
|---|---|---|---|---|
| 0 | (quilt index) | | | Patch names and column ranges, written by Walrus |
| 1 | `HZ49Ex5AhS4SCSI1_--nOg` | Message | ops | seq 18, bob, reply to seq 17 |
| 2 to 3 | `Tac5BlEEcf6TdBNl3VI02Q` | Message | ops | seq 17, alice, zstd-compressed |
| 4 | `W8qwg4q-t-WYrHqtVni2Vg` | Message | dm | seq 1, bob |
| 5 to 6 | `rt13zeo4QvkRVjOEFjyUJA` | Message | ops | seq 19, carol, with `route.png` |
| 7 to 13 | `rt13zeo4QvkRVjOEFjyUJA.0` | Chunk | ops | `route.png` chunk 0 |
| 14 to 16 | `rt13zeo4QvkRVjOEFjyUJA.1` | Chunk | ops | `route.png` chunk 1 |
| 17 | `suF5h_-BXd_lRB_B-P5m3w` | Message | dm | seq 2, alice, reply to seq 1 |
| 18 | `yUeCaq3IQR5EprqPwo6g1g` | Message | ops | seq 20, alice, app-specific kind 0x8001 |
| 19 | `~dir` | Directory | | Where each thread last appeared, as of quilt 41 |
| 20 | `~meta` | Meta | | Chain links, thread entries and filter |

It uses 21 of 667 columns at symbol size 2, so it bills the 63-unit minimum. A full quilt holds about 645 messages at symbol size 8 and bills 69 units.

Each patch is one `Record`:

```
Record { magic: "SM", version: 1, body }
  body = Message   StoredMessage { envelope, receipt }
       | Chunk     AttachmentChunk { msg_id, index, nonce, ciphertext }
       | Meta      QuiltMeta { prev_blob_id, threads: [ThreadEntry], filter, ... }
       | Directory ShardDirectory { as_of_quilt_seq, threads: [DirectoryEntry], ... }
```

## How quilts link over time

Each quilt points back to the one before it in its shard. Each `ThreadEntry` also points back to the last quilt that held the same thread, so a reader can skip every quilt that doesn't concern them. `ShardHead` on Sui always names the newest quilt, and the newest directory.

```mermaid
flowchart RL
  HEAD["ShardHead on Sui<br/>head = quilt 42<br/>directory = quilt 42"]
  Q42["Quilt 42<br/>~meta, ~dir<br/>ops seq 17-20<br/>dm seq 1-2"]
  Q41["Quilt 41<br/>ops seq 9-16"]
  Q40["Quilt 40<br/>other threads only"]
  Q39["Quilt 39<br/>ops seq 1-8"]
  HEAD --> Q42
  Q42 -- "prev_blob_id" --> Q41
  Q41 -- "prev_blob_id" --> Q40
  Q40 -- "prev_blob_id" --> Q39
  Q42 -. "ops ThreadEntry.prev_blob_id" .-> Q41
  Q41 -. "ops ThreadEntry.prev_blob_id" .-> Q39
```

The solid arrows are the shard chain, which visits every quilt. The dotted arrows are the `ops` thread's own chain, which skips quilt 40. The `dm` thread starts in quilt 42, so its entry has no previous quilt.
