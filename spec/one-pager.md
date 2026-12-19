# Quilt Relay: one-pager

*Summary of [quilt-relay-spec.md](quilt-relay-spec.md), Draft v0.4. Where they differ, the spec is right.*

## What it is

Quilt Relay is an open messaging protocol for Sui apps. Messages are end-to-end encrypted, signed by the sender's Sui address and stored on Walrus instead of Sui. Users never need SUI or WAL: gateways pay all gas and storage.

## Why

Storing messages in Sui objects would cost millions of dollars a year at 2.5M messages a day. Walrus is cheap per byte, but only in bulk, because every blob carries about 61 MiB of fixed overhead. Quilt Relay packs about 650 messages into one Walrus **quilt**. The result is about **$9.50 per million messages** with one year of retention.

## How it works

1. The **SDK** compresses the message, encrypts it with the thread key (released by Seal), signs it and posts it to the thread's **home gateway**.
2. The gateway checks the signature and the sender's membership, assigns a position `(term, seq)`, queues the message and publishes it on a public **feed**. Subscribers get it live over WebSocket.
3. A quilt is **sealed** when it's full or when its oldest message has waited 12 hours. The gateway stores it on Walrus, then announces it on Sui with its `GatewayCap`. Its `QuiltSealed` event carries a Bloom filter of the threads, addresses and Armature OUs inside, so readers skip irrelevant quilts.
4. Each quilt links back to the previous quilt from the same gateway and the previous one for each thread. With the thread key, anyone can **rebuild a thread from Sui and Walrus alone**, even with every gateway offline.

Attachments go in the same quilt as their message, with a combined limit of 5 MB.

## Key properties

- **Permissionless gateways.** Anyone can mint a `GatewayCap` and run a gateway. All share one Move package, record format and API.
- **Portable threads.** A thread has one home gateway at a time, recorded on chain. Admins can move a thread to another gateway and keep its history. Any gateway, indexer or client can serve reads.
- **Untrusted gateways.** A gateway can delay or drop messages, but it can't read, forge or quietly reorder them. Senders resubmit anything that never seals.
- **Extensible.** Record types, content kinds and options are string names from a registry, never enums, so clients ignore what they don't recognize instead of breaking.

## What is public

In v1, the sender, thread, timing, reply structure and sizes are public from the moment a gateway accepts a message. Only the content and attachments are private. Edits, deletions, reactions and private threads are planned for phase 2.

## Deliverables and plan

We deliver the spec and registry, a Rust relay server (the reference gateway), a TypeScript SDK, the shared Move package and a free public gateway. Milestones run from M0 (protocol and test vectors) to M5 (audit and mainnet). Still open: the final name, due before M0 ends, and a license, due before public release.
