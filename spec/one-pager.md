# Voidwire Msg: one-pager

*Summary of [voidwire-msg-spec.md](voidwire-msg-spec.md), Draft v0.5. Where they differ, the spec is right.*

## What it is

Voidwire Msg is an open messaging protocol for Sui apps:

- **Encrypted.** Messages are end-to-end encrypted.
- **Signed.** Each message is signed by the sender's Sui address.
- **On Walrus.** Messages are stored on Walrus instead of Sui.
- **No tokens for users.** Users never need SUI or WAL: gateways pay all gas and storage.

## Why

Storing messages in Sui objects would cost millions of dollars a year at 2.5 million messages a day. Walrus is cheap per byte, but only in bulk, because every blob carries about 61 MiB of fixed overhead.

So Voidwire Msg batches messages into a Walrus **quilt**: many messages per patch, up to about 18,000 messages in a 24 MiB quilt. At volume that comes to about **$0.76 per million messages**, with one year of retention. A quiet gateway pays a floor of about $4 to $5 a year.

## How it works

1. **Send.** The **SDK** compresses the message, encrypts it with the thread key (released by Seal), signs it, and posts it to the thread's **home gateway**.
2. **Accept.** The gateway checks the signature and that the sender is a member. It assigns the message a position `(term, seq)` and publishes it on a public **feed**. Subscribers get it live over WebSocket.
3. **Seal.** The gateway seals a quilt when it's full, or when its oldest message has waited 12 hours. It stores the quilt on Walrus, then announces it on Sui with its `GatewayCap`. The `QuiltSealed` event carries a Bloom filter of the threads, addresses and Armature OUs inside, so readers skip quilts that don't concern them.
4. **Rebuild.** Each quilt links back to the previous quilt from the same gateway, and to the previous one for each thread. With the thread key, anyone can **rebuild a thread from Sui and Walrus alone**, even with every gateway offline.

A message and its attachments go in the same quilt, with a combined limit of 5 MB.

## Who can read a thread

A thread's scope decides who's a member:

- **`members`**: a list of addresses kept on the Thread object.
- **`ou`**: the governance board of one Armature OU, checked live.
- **`members-ou`**: a list of addresses plus the boards of up to 8 OUs.

When someone loses access, the thread's key rotates, so they can't read new messages:

- If an admin removes them, the key rotates in the same transaction.
- If they leave, or drop off an OU board, the next sender rotates the key before sending.

## Key properties

- **Permissionless gateways.** Anyone can mint a `GatewayCap` and run a gateway. All share one Move package, record format and API.
- **Portable threads.** A thread has one home gateway at a time, recorded on chain. Admins can move a thread to another gateway and keep its history. Any gateway, indexer or client can serve reads.
- **Untrusted gateways.** A gateway can delay or drop messages, but it can't read, forge or quietly reorder them. Senders resubmit anything that never seals.
- **Extensible.** Record types, content kinds and options are string names from a registry, never enums. Clients ignore names they don't recognize instead of breaking.

## What is public

In v1, these are public from the moment a gateway accepts a message:

- the sender;
- the thread;
- timing;
- reply structure;
- sizes.

Only the content and attachments are private. Edits, deletions, reactions and private threads are planned for phase 2.

## Status

Everything below is in [this repository](../README.md) and runs on Sui testnet and Walrus testnet:

| Deliverable | State |
|---|---|
| Spec and [registry](registry.md) | Draft v0.5 |
| Move package | Published on testnet, with `members-ou` ([move/README.md](../move/README.md)) |
| Rust gateway | Accepts, streams and seals messages. Not built yet: sponsored transactions, renewal and following other gateways' feeds ([crates/server/README.md](../crates/server/README.md)) |
| TypeScript SDK | Sending, attachments, live and history reads, and the Sui and Seal thread backend. Not on npm yet ([sdk/ts/README.md](../sdk/ts/README.md)) |
| Public gateway | A dev-mode gateway at `https://msg.voidwire.xyz`. It's unanchored: nothing is announced on Sui, and membership isn't enforced |

Milestones run from M0 (protocol and test vectors) to M5 (audit and mainnet). Still open: the final name, due before M0 ends, and a license, due before public release.
