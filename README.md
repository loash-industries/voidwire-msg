# Quilt Relay

Batched, end-to-end encrypted messaging for Sui apps, stored on Walrus. "Quilt Relay" is a working name.

Clients encrypt and sign each message and hand it to a relay. The relay batches messages into Walrus quilts, about 645 to a quilt, and announces each sealed quilt on Sui with a Bloom filter of the threads, addresses and Armature OUs inside it. The relay pays all gas and storage, so users never need SUI or WAL. At 1,800 characters a message and one year of retention, storage and gas come to about $9.50 per million messages.

This repo holds the design for now. The relay server, SDK and Move package will follow the layout in spec section 7.1.

| Path | What's there |
|---|---|
| [`spec/quilt-relay-spec.md`](spec/quilt-relay-spec.md) | The protocol and system spec, Draft v0.2 |
| [`docs/packing.md`](docs/packing.md) | How messages and attachments are packed into quilts, with diagrams |
| [`docs/consuming.md`](docs/consuming.md) | How Sui events and Walrus patches become a database, and how a client reads a channel or syncs everything it can decrypt |
| [`docs/user-experiences.md`](docs/user-experiences.md) | What users see: signing in, the conversation list, reading, sending, attachments, membership and OU changes, syncing, errors |
| [`examples/`](examples) | A complete example quilt, the code that builds it and a reader that verifies, decrypts and decompresses it |

## Try the example

```sh
cd examples
npm install
npm run generate          # writes quilt-example.json and out/quilt-42/*.bin
npm run read -- bob       # every message bob can read in the quilt
npm run read -- alice dm  # one thread
```

It needs Node 22.18 or later, for built-in TypeScript and zstd support.
