# How messages are packed into quilts

This walks a message from the sender's device, through its thread's home gateway, to a sealed quilt on Walrus. Section numbers point at [the spec](../spec/quilt-relay-spec.md). The worked example in [`examples/`](../examples) builds a real quilt this way.

## From the client to a sealed quilt

```mermaid
flowchart TD
  subgraph C["Client SDK"]
    C0["Read the thread's home gateway ID<br/>from Thread.gateways on Sui<br/>and find its URL (8)"] --> C1
    C1["Compose message<br/>text, mentions, and reply_to in the plaintext header"] --> C2{"Attachments?"}
    C2 -- yes --> C3["New random file key per file<br/>split into chunks, AES-GCM each chunk<br/>AAD = msg_id ‖ chunk index"]
    C3 --> C4["Encode each chunk as a Record<br/>chunk_digest = blake2b of the Record"]
    C4 --> C5
    C2 -- no --> C5["Content = kind name + version + data<br/>AttachmentRef holds file key, name, chunk range"]
    C5 --> C6["zstd if it's smaller"]
    C6 --> C7["AES-256-GCM with the thread DEK<br/>AAD = envelope header incl. chunk digests"]
    C7 --> C8["Sign envelope with session key<br/>names the home gateway<br/>wallet-signed Seal session delegation attached"]
    C8 --> C9[("Outbox")]
    C9 --> C10["POST /v1/messages<br/>envelope + chunk Records as one bundle"]
  end

  subgraph R["Home gateway ingest"]
    R0["Check envelope names this gateway<br/>and it is the thread's home"] --> R1
    R1["Verify signature and delegation"] --> R2["Check chunk digests against envelope"]
    R2 --> R3["Check membership, key version, OU claims"]
    R3 --> R4["Dedupe on sender + msg_id, quotas, billing"]
    R4 --> R5["Assign seq in the thread's current term<br/>store position next to envelope"]
    R5 --> R6[("Message queue")]
    R5 --> FEED["Public feed<br/>.msg item"]
  end

  C10 --> R0
  R5 -- "202 with provisional position" --> C9
  FEED -- "WebSocket push,<br/>here or via any gateway following the feed" --> LIVE["Online members"]

  subgraph S["Sealer, one per gateway"]
    S1["Take next bundle in order"] --> S2{"Fits an empty quilt<br/>at symbol size 8?"}
    S2 -- "no, about 1.5 MB or more" --> S3["Seal it alone in its own quilt<br/>symbol size sized to fit"]
    S2 -- yes --> S4{"Fits the columns left<br/>in the current quilt?"}
    S4 -- yes --> S5["Add message + chunks together"]
    S5 --> S6{"Oldest message waited 12 h?"}
    S6 -- no --> S1
    S4 -- no --> S7["Seal current quilt"]
    S6 -- yes --> S7
    S7 --> S8["Add ~dir.0 … ~dir.n if a directory is due"]
    S8 --> S9["Write ~meta: prev_blob_id,<br/>ThreadEntry per thread with its term and prev quilt,<br/>Bloom filter of thread, address, OU tags"]
  end

  R6 --> S1

  subgraph W["Store and announce"]
    W1["Encode QuiltV1<br/>compute blob ID"] --> W2["Sui: register_blob<br/>pays WAL for 26 epochs"]
    W2 --> W3["Upload slivers to storage nodes"]
    W3 --> W4["Sui, one PTB:<br/>certify_blob + announce with GatewayCap<br/>emits QuiltSealed, moves the cap's head"]
    W4 --> W5["Feed .sealed items: msg_id to QuiltPatchId<br/>outbox entries cleared"]
  end

  S3 --> W1
  S9 --> W1
```

A few rules hold everything together:

- A bundle is a message and all of its chunks, and it never splits across quilts (5.6).
- A quilt closes when the next bundle won't fit at the target symbol size, or when its oldest message has waited 12 hours (7.3).
- Every column in a quilt has the same width, so a big file never goes into a normal quilt. It would widen all 667 columns and multiply the bill (11).
- A gateway's quilts are certified in order, because each `~meta` names the quilt before it and the `GatewayCap`'s head only moves one link at a time (7.3).
- Only a thread's home gateway accepts its messages, so one gateway numbers each term without gaps (5.12).

## What a sealed quilt looks like

The example quilt has six messages from two threads, one attachment in two chunks, a directory and the manifest. The Walrus SDK sorts patches by identifier, so the order below isn't the order messages arrived in.

| Columns | Patch | Record type | Thread | What it is |
|---|---|---|---|---|
| 0 | (quilt index) | | | Patch names and column ranges, written by Walrus |
| 1 | `HZ49Ex5AhS4SCSI1_--nOg` | `message` | ops | 0.18, bob, reply to 0.17 |
| 2 to 3 | `Tac5BlEEcf6TdBNl3VI02Q` | `message` | ops | 0.17, alice, zstd-compressed |
| 4 | `W8qwg4q-t-WYrHqtVni2Vg` | `message` | dm | 1.1, bob |
| 5 to 6 | `rt13zeo4QvkRVjOEFjyUJA` | `message` | ops | 0.19, carol, with `route.png` |
| 7 to 13 | `rt13zeo4QvkRVjOEFjyUJA.0` | `chunk` | ops | `route.png` chunk 0 |
| 14 to 16 | `rt13zeo4QvkRVjOEFjyUJA.1` | `chunk` | ops | `route.png` chunk 1 |
| 17 | `suF5h_-BXd_lRB_B-P5m3w` | `message` | dm | 1.2, alice, reply to 1.1 |
| 18 | `yUeCaq3IQR5EprqPwo6g1g` | `message` | ops | 0.20, alice, app-specific kind `com.example.fleet-ping` |
| 19 | `~dir.0` | `dir` | | Where each thread last appeared, as of quilt 41. This gateway uses one bucket |
| 20 | `~meta` | `meta` | | Chain links, thread entries and filter |

Positions are `term.seq`. The dm thread moved to this gateway from another one, so it's in term 1 (5.12).

It uses 21 of 667 columns at symbol size 2, so it bills the 63-unit minimum. A full quilt holds about 645 messages at symbol size 8 and bills 69 units.

Each patch is one `Record`. The record type is a name, and the body is length-prefixed bytes, so a reader skips types and versions it doesn't know (5.9):

```
Record { magic: "SM", format: 1, type, version, data }
  type "message"  StoredMessage { envelope: bytes, gateway, term, seq, received_at_ms, ext }
  type "chunk"    AttachmentChunk { msg_id, index, nonce, ciphertext }
  type "meta"     QuiltMeta { gateway, quilt_seq, prev_blob_id, threads: [ThreadEntry], ...  | filter, ext }
  type "dir"      Directory { gateway, bucket, bucket_count, as_of_quilt_seq, threads: [DirectoryEntry]  | ext }
                                    ^ link prefix, frozen in every version
```

## How quilts link over time

Each quilt points back to the gateway's quilt before it. Each `ThreadEntry` also points back to the last quilt that held the same thread, so a reader can skip every quilt that doesn't concern them. The gateway's `GatewayCap` on Sui always names the newest quilt, and the newest directory. Readers rarely walk any of this: the feed's `.sealed` items already say which quilt each message is in. The chain is for rebuilding with every gateway offline.

```mermaid
flowchart RL
  HEAD["GatewayCap on Sui<br/>head = quilt 42<br/>directory = quilt 42"]
  Q42["Quilt 42<br/>~meta, ~dir.0<br/>ops 0.17-0.20<br/>dm 1.1-1.2"]
  Q41["Quilt 41<br/>ops 0.9-0.16"]
  Q40["Quilt 40<br/>other threads only"]
  Q39["Quilt 39<br/>ops 0.1-0.8"]
  HEAD --> Q42
  Q42 -- "prev_blob_id" --> Q41
  Q41 -- "prev_blob_id" --> Q40
  Q40 -- "prev_blob_id" --> Q39
  Q42 -. "ops ThreadEntry.prev_blob_id" .-> Q41
  Q41 -. "ops ThreadEntry.prev_blob_id" .-> Q39
```

The solid arrows are the gateway's chain, which visits every quilt. The dotted arrows are the `ops` thread's own chain, which skips quilt 40. The `dm` thread's term 1 starts in quilt 42, so its entry has no previous quilt. Its term 0 lives in the other gateway's quilts, and a reader finds it through that gateway's `GatewayCap` (5.11).

Every gateway has its own chain and `GatewayCap`. Nothing links one gateway's quilts to another's. `Thread.gateways` on Sui is what tells a reader which gateways to look in.
