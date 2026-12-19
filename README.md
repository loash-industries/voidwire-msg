# Quilt Relay

An open protocol for batched, end-to-end encrypted messaging for Sui apps, stored on Walrus. "Quilt Relay" is a working name.

Clients encrypt and sign each message and hand it to a gateway. Anyone can run a gateway: its only on-chain presence is a `GatewayCap` it mints for itself. All gateways share one Move package, one record format and one API, and a conversation can move from one gateway to another. A gateway batches messages into Walrus quilts, packing many messages into each patch and up to about 18,000 into a quilt, and announces each sealed quilt on Sui with a Bloom filter of the threads, addresses and Armature OUs inside it. Each gateway publishes the messages it accepts on a public feed, so any gateway can serve any conversation live. The gateway pays all gas and storage, so users never need SUI or WAL. Gateways may charge for API use, and the public gateway is free with low rate limits. At 1,800 characters a message and one year of retention, storage and gas come to about $0.76 per million messages at volume, and about $5 a year for a quiet gateway.

Every format is versioned, and every choice between kinds of thing is a string name rather than an enum, so the protocol can grow without breaking older clients or other people's gateways.

This repo holds the design for now. The relay server (our reference gateway), SDK and Move package will follow the layout in spec section 7.9.

| Path | What's there |
|---|---|
| [`spec/quilt-relay-spec.md`](spec/quilt-relay-spec.md) | The protocol and system spec, Draft v0.5 |
| [`spec/registry.md`](spec/registry.md) | Every name the protocol defines (record types, content kinds, ciphers, error codes and so on) and the frozen identifiers |
| [`docs/packing.md`](docs/packing.md) | How messages and attachments are packed into quilts, with diagrams |
| [`docs/consuming.md`](docs/consuming.md) | How Sui events and Walrus patches become a database, and how a client reads a channel or syncs everything it can decrypt |
| [`docs/user-experiences.md`](docs/user-experiences.md) | What users see: signing in, the conversation list, reading, sending, attachments, membership and OU changes, syncing, gateways, errors |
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
