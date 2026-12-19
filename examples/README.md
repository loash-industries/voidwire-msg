# Example quilt

This builds one sealed quilt exactly as the spec (Draft v0.5) describes, then reads it back the way a client would. Everything comes from fixed seeds, so every run produces the same bytes.

The scenario has one gateway, three users and two threads:

- `ops` is scoped to an Armature OU and has alice, bob and carol. It has always been homed on this gateway (term 0) and continues from quilt 41, so its messages here are 0.17 to 0.20.
- `dm` is between alice and bob. It started on another gateway and moved here an hour ago, so this gateway serves term 1 and its messages start at 1.1. The reader accepts their positions only because the Thread object names this gateway for term 1, and this gateway's `GatewayCap` head is this quilt.

The six messages cover the main cases:

| Thread | Position | From | What it shows |
|---|---|---|---|
| ops | 0.17 | alice | A longer message that zstd shrinks, with an OU mention |
| ops | 0.18 | bob | A reply. `reply_to` is in the plaintext envelope |
| dm | 1.1 | bob | A second thread in the same quilt, in its second term |
| dm | 1.2 | alice | A reply in that thread |
| ops | 0.19 | carol | An attachment, `route.png`, stored as two chunk patches |

All six messages go into one pack, the patch `p0`, in the order the gateway accepted them. Each thread's entry in `quilt.meta` gives every message's slot: the pack and its index in the pack.
| ops | 0.20 | alice | App-specific kind `com.example.fleet-ping` with an extension, which readers show as unsupported |

The attachment uses 4,096-byte chunks so the example has more than one chunk. The default is 4 MiB, and a message with all its attachments is at most 5 MB.

Messages are signed with auth type `session`. The SDK's default is `seal-session`, which reuses the Seal session key's wallet signature, but Seal's message format is pinned in M0, so the example uses the delegation text the spec defines.

## Files

| File | What it is |
|---|---|
| `protocol.ts` | BCS types for every record in spec section 5, with no enums, plus record encoding by type name and version, signing, encryption, filter and quilt-planning helpers |
| `generate.ts` | Builds the quilt and writes the outputs below |
| `read-thread.ts` | Parses `quilt.meta`, tests the filter, takes each message from its pack at the slot its thread entry gives, then verifies, decrypts and decompresses one user's messages. It checks signatures against the stored bytes without re-encoding. It works out each message's effective time from the quilt's announcement, and checks at that time that the sender was a member, their delegation was valid and the term was open. It shows anything it doesn't know as unsupported |
| `quilt-example.json` | The whole example as an object of objects: Sui state, the quilt with each patch decoded, and the decrypted threads |
| `out/quilt-42/*.bin` | Each patch's exact `Record` bytes, usable as test vectors |
| `out/keys.json` | The example's thread keys, addresses, and what a reader would get from Sui: the `GatewayCap` and Thread fields, each member's periods, the package ID and the quilt's `announced_at_ms` |

`quilt-example.json` has three top-level parts:

```
sui
  gateway_caps      GatewayCap objects: head and directory before and after this quilt
  threads           Thread objects by object ID: scope, members, key versions, gateway history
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

The records, signatures, positions, encryption, compression, chunk digests, filter and column plan are all real, and `read-thread.ts` checks every one of them.

A few things are stand-ins:

- **Blob IDs and object IDs** are placeholders. Real ones come out of Walrus encoding and Sui.
- **GatewayCaps and Thread objects** are read from `out/keys.json` instead of from Sui. So is the OU thread's membership, which a real client reads from Armature.
- **Patch file names** are the patch identifiers: `p0` for the pack, `m` and the message ID for chunks, and `quilt.meta` and `quilt.dir.0` for the two special patches.
- **QuiltPatchIds and transaction digests** in the feed items are placeholders.
- **Thread keys** are in `out/keys.json` in plain text. In a real deployment they're Seal-encrypted on the Thread object and only reach members' clients.
- **Wallet signatures** come from Ed25519 keys made from fixed seeds. They use the real Sui personal-message format, so a Sui verifier would accept them.
- **Nonces** come from fixed seeds so the output is reproducible. Real clients must use random nonces.
