# Example quilt

This builds one sealed quilt exactly as the spec describes, then reads it back the way a client would. Everything comes from fixed seeds, so every run produces the same bytes.

The scenario has three users and two threads:

- `ops` is scoped to an Armature OU and has alice, bob and carol. It continues from quilt 41, so its messages here are seq 17 to 20.
- `dm` is between alice and bob, and starts in this quilt at seq 1.

The six messages cover the main cases:

| Thread | Seq | From | What it shows |
|---|---|---|---|
| ops | 17 | alice | A longer message that zstd shrinks, with an OU mention |
| ops | 18 | bob | A reply (`reply_to`) |
| dm | 1 | bob | A second thread in the same quilt |
| dm | 2 | alice | A reply in that thread |
| ops | 19 | carol | An attachment, `route.png`, stored as two chunk patches |
| ops | 20 | alice | App-specific kind 0x8001 with an extension, which readers show as unsupported |

The attachment uses 4,096-byte chunks so the example has more than one chunk. The default is 4 MiB.

## Files

| File | What it is |
|---|---|
| `protocol.ts` | BCS types for every record in spec section 5, plus signing, encryption, filter and quilt-planning helpers |
| `generate.ts` | Builds the quilt and writes the outputs below |
| `read-thread.ts` | Parses `~meta`, tests the filter, then verifies, decrypts and decompresses one user's messages |
| `quilt-example.json` | The whole example as an object of objects: Sui state, the quilt with each patch decoded, and the decrypted threads |
| `out/quilt-42/*.bin` | Each patch's exact `Record` bytes, usable as test vectors |
| `out/keys.json` | The example's thread keys and addresses |

`quilt-example.json` has three top-level parts:

```
sui
  threads           Thread objects by object ID: scope, members, key versions
  shard_heads       ShardHead before and after this quilt
  events            the QuiltSealed event, filter included
walrus
  quilts
    <blob_id>       symbol size, columns, billed units
      patches
        <name>      column range, size and the decoded Record
decrypted_threads
  <thread_id>
    messages
      <seq>         what the reader sees after decrypting
```

## What's real and what isn't

The records, signatures, receipts, encryption, compression, chunk digests, filter and column plan are all real, and `read-thread.ts` checks every one of them.

A few things are stand-ins:

- **Blob IDs** are placeholders. Real ones come out of Walrus encoding.
- **Thread keys** are in `out/keys.json` in plain text. In a real deployment they're Seal-encrypted on the Thread object and only reach members' clients.
- **Wallet signatures** come from Ed25519 keys made from fixed seeds. They use the real Sui personal-message format, so a Sui verifier would accept them.
- **Nonces** come from fixed seeds so the output is reproducible. Real clients must use random nonces.
