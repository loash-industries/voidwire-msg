# Examples

| Example | What it shows | Start here |
|---|---|---|
| [`dapp/`](dapp) | A forum-style React app on the SDK: two accounts, communities, posts, comments, attachments and live delivery | [dapp/README.md](dapp/README.md) |
| Example quilt (this folder) | One sealed quilt built byte for byte as the spec describes, and a reader that verifies and decrypts it without the SDK | Below |

# Example quilt

A self-contained walkthrough of the storage format. `generate.ts` builds one sealed quilt exactly as the spec (Draft v0.5) describes. `read-thread.ts` reads it back the way a client would, checking every signature, position and digest.

Everything comes from fixed seeds, so every run produces the same bytes. That makes the output usable as **test vectors** for another implementation. The Rust crate `voidwire-msg-protocol` checks itself against these files.

## Run it

You need Node 22.18 or later, for built-in TypeScript and zstd support. This folder has its own `package.json`, separate from the root workspace:

```sh
cd examples
npm install
npm run generate          # writes quilt-example.json and out/quilt-42/*.bin
npm run read -- bob       # every message bob can read in the quilt
npm run read -- alice dm  # one thread
```

## The scenario

One gateway, three users (alice, bob, carol) and two threads:

- **`ops`** is scoped to an Armature OU and has all three users. It has always been homed on this gateway (term 0) and continues from quilt 41, so its messages here are 0.17 to 0.20.
- **`dm`** is between alice and bob. It started on another gateway and moved here an hour ago, so this gateway serves its term 1 and its messages start at 1.1. The reader accepts their positions only because two things on chain agree: the Thread object names this gateway for term 1, and this gateway's `GatewayCap` head is this quilt.

Six messages cover the main cases:

| Thread | Position | From | What it shows |
|---|---|---|---|
| ops | 0.17 | alice | A longer message that zstd shrinks, with an OU mention |
| ops | 0.18 | bob | A reply: `reply_to` is in the plaintext envelope |
| dm | 1.1 | bob | A second thread in the same quilt, in its second term |
| dm | 1.2 | alice | A reply in that thread |
| ops | 0.19 | carol | An attachment, `route.png`, stored as two chunk patches |
| ops | 0.20 | alice | An app-specific kind, `com.example.fleet-ping`, with an extension. Readers show it as unsupported |

All six messages go into one pack, the patch `p0`, in the order the gateway accepted them. Each thread's entry in `quilt.meta` gives every message's slot: the pack and its index in the pack. [docs/packing.md](../docs/packing.md) explains the layout with diagrams.

The attachment uses 4,096-byte chunks so the example has more than one chunk. Real chunks are 4 MiB by default, and a message with its attachments is at most 5 MB.

Messages are signed with auth type `session`, whose delegation text the spec defines. The SDK defaults to `seal-session`, which reuses the Seal session key's signature, but Seal's message format isn't pinned yet.

## Files

| File | What it is |
|---|---|
| `protocol.ts` | BCS types for every record in spec section 5, plus helpers for encoding, signing, encryption, the filter and quilt planning |
| `generate.ts` | Builds the quilt and writes the outputs below |
| `read-thread.ts` | A reader that follows the spec. It takes one user's messages and checks each against the Sui state as of the quilt's announcement |
| `quilt-example.json` | The whole example as one object: Sui state, the quilt with each patch decoded, and the decrypted threads |
| `out/quilt-42/*.bin` | Each patch's exact `Record` bytes, usable as test vectors |
| `out/keys.json` | Thread keys, addresses, and what a reader would get from Sui: the `GatewayCap` and Thread fields, each member's periods, the package ID and the quilt's `announced_at_ms` |

`read-thread.ts` works through each message like this:

1. Parses `quilt.meta` and tests the Bloom filter.
2. Takes each message from its pack at the slot its thread entry gives.
3. Checks the signature against the stored bytes, without re-encoding.
4. Works out the message's effective time from the quilt's announcement, then checks that at that time the sender was a member, the delegation was valid and the term was open.
5. Decrypts and decompresses the content, and shows anything it doesn't recognize as unsupported.

`quilt-example.json` is laid out like this:

```
sui
  gateway_caps      GatewayCap objects: head and directory before and after this quilt
  threads           Thread objects by ID: scope, members, key versions, gateway history
  events            the QuiltSealed event, filter included
feed
  <subject>         the .sealed item for each thread: msg_id to its pack's QuiltPatchId and slot
walrus
  quilts
    <blob_id>       symbol size, columns, billed units
      patches
        <name>      column range, size and the decoded Record
decrypted_threads
  <thread_id>
    messages
      <term.seq>    what the reader sees after decrypting
```

## What's real and what isn't

The records, signatures, positions, encryption, compression, chunk digests, filter and column plan are all real, and `read-thread.ts` checks every one of them. Some things are stand-ins:

- **Blob IDs, object IDs, QuiltPatchIds and transaction digests** are placeholders. Real ones come from Walrus and Sui.
- **GatewayCaps, Thread objects and the OU board** are read from `out/keys.json` instead of from Sui and Armature.
- **Patch file names** are the patch identifiers:
  - `p0` for the pack;
  - `m` plus the message ID for chunks;
  - `quilt.meta` and `quilt.dir.0` for the two special patches.
- **Thread keys** are stored in plain text in `out/keys.json`. In a real deployment they're Seal-encrypted on the Thread object and reach only members' clients.
- **Wallet keys** are Ed25519 keys made from fixed seeds. The signatures use the real Sui personal-message format, so a Sui verifier would accept them.
- **Nonces** come from fixed seeds so the output is reproducible. Real clients must use random nonces.
