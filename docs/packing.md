# How messages are packed into quilts

This walks a message from the sender's device, through its thread's home gateway, to a sealed quilt on Walrus. Section numbers point at [the spec](../spec/voidwire-msg-spec.md). The worked example in [`examples/`](../examples) builds a real quilt this way.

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
    R0["Check envelope names this gateway<br/>answer a resend it already holds"] --> R1
    R1["Verify signature and delegation"] --> R2["Check chunk digests against envelope"]
    R2 --> R3["Refuse a msg_id already used<br/>check it is the thread's home"]
    R3 --> R4["Check membership, key version,<br/>no rotation due, quotas, billing"]
    R4 --> R5["Assign seq in the thread's current term<br/>store position next to envelope"]
    R5 --> R6[("Message queue")]
    R5 --> FEED["Public feed<br/>.msg item"]
  end

  C10 --> R0
  R5 -- "202 with provisional position" --> C9
  FEED -- "WebSocket push,<br/>here or via any gateway following the feed" --> LIVE["Online members"]

  subgraph S["Sealer, one per gateway"]
    S1["Take next bundle in order"] --> S2{"Bigger than max_quilt_bytes<br/>on its own?"}
    S2 -- "yes, only with a raised bundle limit" --> S3["Close the current quilt first if it holds<br/>the same thread, then seal the bundle alone"]
    S2 -- no --> S4{"Keeps the quilt under 24 MiB<br/>and 50,000 filter tags?"}
    S4 -- yes --> S5["Add message + chunks together"]
    S5 --> S6{"Oldest message waited 12 h?"}
    S6 -- no --> S1
    S4 -- no --> S7["Freeze the current quilt<br/>this bundle starts the next"]
    S6 -- yes --> S7
    S7 --> S8["Add quilt.dir.0 … quilt.dir.n if a directory is due"]
    S8 --> SP["Pick the smallest symbol size that fits,<br/>pack messages in arrival order into packs<br/>of one column or 16 KiB"]
    SP --> S9["Write quilt.meta: prev_blob_id,<br/>ThreadEntry per thread with its term, prev quilt<br/>and each message's slot: pack and index,<br/>Bloom filter of thread, address, OU tags"]
  end

  R6 --> S1

  subgraph W["Store and announce"]
    W1["Encode QuiltV1<br/>compute blob ID"] --> W2["Sui: register_blob<br/>pays WAL for 26 epochs"]
    W2 --> W3["Upload slivers to storage nodes"]
    W3 --> W4["Sui, one PTB:<br/>certify_blob + announce with GatewayCap<br/>emits QuiltSealed, moves the cap's head"]
    W4 --> W5["Feed .sealed items: msg_id to its pack's<br/>QuiltPatchId and slot<br/>outbox entries cleared"]
  end

  S3 --> W1
  S9 --> W1
```

A few rules hold everything together:

- A bundle is a message and all of its chunks, and it never splits across quilts (5.6).
- Bundles are sealed in the order the gateway accepted them, so a thread's messages in one quilt are one unbroken run of `seq`. A bundle bigger than a whole quilt closes the current quilt first if that quilt holds the same thread (5.6).
- Messages are packed, many to a patch, in arrival order. A message's slot, its pack and its index in the pack, is in its thread's `ThreadEntry` (5.6).
- Patch names start with a letter or digit, as Walrus asks: `p` and a number for packs, `m` and the message ID for chunks, and `quilt.` for the two special patches (5.6).
- A quilt closes when the next bundle would take it past 24 MiB or 50,000 filter tags, or when its oldest message has waited 12 hours (7.3).
- The symbol size is picked to fit what the quilt holds, and packs widen with the columns, so a quilt bills for its bytes and little more (11).
- A gateway's quilts are certified in order, because each `quilt.meta` names the quilt before it and the `GatewayCap`'s head only moves one link at a time (7.3).
- Only a thread's home gateway accepts its messages, so one gateway numbers each term without gaps (5.12).

## What a sealed quilt looks like

The example quilt has six messages from two threads, one attachment in two chunks, a directory and the manifest. The Walrus SDK sorts patches by identifier, so the order below isn't the order messages arrived in.

| Columns | Patch | Record type | What it is |
|---|---|---|---|
| 0 | (quilt index) | | Patch names and column ranges, written by Walrus |
| 1 to 7 | `mx4s59Vx0KqCT5DmJUKbNUA.0` | `chunk` | `route.png` chunk 0, for ops 0.19 |
| 8 to 10 | `mx4s59Vx0KqCT5DmJUKbNUA.1` | `chunk` | `route.png` chunk 1 |
| 11 to 16 | `p0` | `pack` | All six messages, in the order they were accepted (below) |
| 17 | `quilt.dir.0` | `dir` | Where each thread last appeared, as of quilt 41. This gateway uses one bucket |
| 18 | `quilt.meta` | `meta` | Chain links, thread entries with each message's slot, and the filter |

Inside `p0`:

| Index | Thread | Position | What it is |
|---|---|---|---|
| 0 | ops | 0.17 | alice, zstd-compressed |
| 1 | ops | 0.18 | bob, reply to 0.17 |
| 2 | dm | 1.1 | bob |
| 3 | dm | 1.2 | alice, reply to 1.1 |
| 4 | ops | 0.19 | carol, with `route.png` |
| 5 | ops | 0.20 | alice, app-specific kind `com.example.fleet-ping` |

Positions are `term.seq`. The dm thread moved to this gateway from another one, so it's in term 1 (5.12). The ops `ThreadEntry` lists its four messages at slots 0.0, 0.1, 0.4 and 0.5.

It uses 19 of 667 columns at symbol size 2, so it bills the 63-unit minimum. Its six messages fill one pack, which is 16 KiB at most at this size. A full quilt holds about 18,000 messages in about 640 packs, 24 MiB at symbol size 118, and bills 174 units.

Each patch is one `Record`. The record type is a name, and the body is length-prefixed bytes, so a reader skips types and versions it doesn't know (5.9):

```
Record { magic: "SM", format: 1, type, version, data }
  type "pack"     MessagePack { messages: [encoded "message" Record] }
  type "message"  StoredMessage { envelope: bytes, gateway, term, seq, received_at_ms, ext }
  type "chunk"    AttachmentChunk { msg_id, index, nonce, ciphertext }
  type "meta"     QuiltMeta { gateway, quilt_seq, prev_blob_id, threads: [ThreadEntry { ..., msg_ids, slots }], ...  | filter, ext }
  type "dir"      Directory { gateway, bucket, bucket_count, as_of_quilt_seq, threads: [DirectoryEntry]  | ext }
                                    ^ link prefix, frozen in every version
```

## How quilts link over time

Each quilt points back to the gateway's quilt before it. Each `ThreadEntry` also points back to the last quilt that held the same thread, so a reader can skip every quilt that doesn't concern them. The gateway's `GatewayCap` on Sui always names the newest quilt, and the newest directory. Readers rarely walk any of this: the feed's `.sealed` items already say which quilt each message is in. The chain is for rebuilding with every gateway offline.

```mermaid
flowchart RL
  HEAD["GatewayCap on Sui<br/>head = quilt 42<br/>directory = quilt 42"]
  Q42["Quilt 42<br/>quilt.meta, quilt.dir.0<br/>ops 0.17-0.20<br/>dm 1.1-1.2"]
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

## Where it is in the code

| Step | TypeScript | Rust |
|---|---|---|
| Envelope, encryption, signing | `sdk/ts/src/envelope.ts`, `cipher.ts`, `auth.ts` | `crates/protocol/src/auth.rs`, `crates/server/src/auth.rs` (checks) |
| Attachment chunks | `sdk/ts/src/attachments.ts` | `crates/server/src/ingest.rs` (checks) |
| Records and packs | `sdk/ts/src/record.ts` | `crates/protocol/src/record.rs` |
| Column plan and symbol size | `examples/protocol.ts` | `crates/protocol/src/planner.rs` |
| Filter tags | `sdk/ts/src/filter.ts` | `crates/protocol/src/bloom.rs` |
| Sealing, storing, announcing | | `crates/server/src/sealer.rs`, `crates/chain/src/walrus.rs`, `crates/chain/src/gateway.rs` |
| Announce on Sui | | `move/sources/gateway.move` |

The Rust planner and packer reproduce `examples/generate.ts` byte for byte. `crates/protocol/tests/example_quilt.rs` checks this.
