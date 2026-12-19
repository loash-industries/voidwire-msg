# voidwire-msg (Voidwire Msg)

End-to-end encrypted, batched messaging for Sui apps, stored on Walrus.

This repository holds the Voidwire Msg protocol and a working implementation of it:

- **TypeScript SDK** (`@voidwirexyz/msg-sdk`). Apps use it to send and read messages.
- **Rust gateway** (`voidwire-msg`). It accepts messages, serves them live, and stores them on Walrus.
- **Move package** (`voidwire_msg`). It records threads, members, keys and stored quilts on Sui.
- **Demo dapp**. A forum-style React app built on the SDK.

"Voidwire Msg" is the protocol's working name, so packages, crates and config still use it.

> **Status: pre-release.** The protocol is at Draft v0.5. Everything here runs on Sui testnet and Walrus testnet; nothing is on mainnet. The SDK isn't on npm yet, and APIs may change. The repository has no license yet, so all rights are reserved for now.

## How it works

1. **The SDK prepares the message.** It compresses the message, encrypts it with the thread's key, signs it with the sender's Sui address, and posts it to the thread's *home gateway*. Thread keys are released to members by [Seal](https://docs.sui.io/concepts/cryptography/seal).
2. **The gateway accepts it.** The gateway checks the signature and that the sender is a member. It gives the message a position in the thread and pushes it to subscribers over WebSocket.
3. **The gateway seals and announces it.** It packs many messages into one Walrus *quilt*, stores it, and announces it on Sui with a Bloom filter of the threads and addresses inside. The filter lets readers skip quilts that don't concern them.
4. **Anyone can rebuild a thread.** With the thread key, a thread can be rebuilt from Sui and Walrus alone, even if every gateway is offline.

Gateways can't read, forge or reorder messages; they can only delay or drop them, and senders resubmit anything that never seals. Gateways pay all gas and storage, so users never need SUI or WAL. Anyone can run a gateway: it only needs a `GatewayCap`, which it mints for itself.

In v1 only content and attachments are private. The sender, thread, timing, reply structure and sizes are public. See [spec/one-pager.md](spec/one-pager.md) for a two-minute summary.

## Quick start

You need [Node.js](https://nodejs.org) 22.18 or later. For the gateway you also need Docker or Rust 1.82+.

### Run the demo dapp against a local mock gateway

No Docker, Rust or wallet needed:

```sh
git clone https://github.com/loash-industries/voidwire-msg.git
cd voidwire-msg
npm install
npm run mock-gateway     # terminal 1: an in-memory gateway on :8080
npm run dapp             # terminal 2: http://localhost:5173
```

[examples/dapp/README.md](examples/dapp/README.md) walks through the app.

### Use the hosted dev gateway

`https://msg.voidwire.xyz` runs the Rust gateway in **unanchored dev mode** and accepts browser requests from any origin:

- Nothing is recorded on Sui.
- Every sender counts as a member of every thread.
- Quilts are stored on Walrus testnet but not announced.

Use it to try the SDK without running anything; don't use it for real data.

```sh
curl https://msg.voidwire.xyz/v1/info
npm run dapp:build:test   # builds the dapp against it, see examples/dapp/README.md
```

### Run the real Rust gateway

Postgres and the gateway, in Docker:

```sh
docker compose -f crates/server/compose.yml up -d --build   # gateway on :8080
curl localhost:8080/v1/info
```

The full local stack is a Sui localnet with the Move package published and a gateway anchored to it:

```sh
docker compose up -d --build    # Sui localnet, publish, gateways on :8080 and :8081
```

[crates/server/README.md](crates/server/README.md) covers every run mode, including Sui testnet.

### Send a message from code

```ts
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { DevThreadRegistry, keypairWallet, VoidwireMsgClient } from '@voidwirexyz/msg-sdk';

const registry = new DevThreadRegistry(); // dev-mode threads and keys, in memory
const kp = Ed25519Keypair.generate();
const client = new VoidwireMsgClient({
  wallet: keypairWallet(kp),
  gatewayUrl: 'https://msg.voidwire.xyz',
  threads: registry.forUser(kp.toSuiAddress()),
});

await client.connect(); // one wallet signature for the session
const thread = await client.threads.create({ members: [client.address], label: 'hello' });
await client.messages.send(thread.threadId, { text: 'Hello, Walrus' });
const { messages } = await client.messages.history(thread.threadId);
console.log(messages.map((m) => m.body));
```

[sdk/ts/README.md](sdk/ts/README.md) shows how to install the SDK and covers the testnet (Sui and Seal) setup.

## Repository layout

| Path | What's there | Docs |
|---|---|---|
| `sdk/ts/` | TypeScript SDK and a mock gateway for development | [sdk/ts/README.md](sdk/ts/README.md) |
| `crates/` | Rust workspace: the gateway binary and its protocol and chain libraries | [crates/README.md](crates/README.md) |
| `move/` | The shared Move package, its tests, localnet mocks and publish scripts | [move/README.md](move/README.md) |
| `examples/` | The demo dapp, and a fully worked example quilt with its generator and reader | [examples/README.md](examples/README.md) |
| `spec/` | The protocol spec (Draft v0.5), the name registry, and a one-pager | [spec/voidwire-msg-spec.md](spec/voidwire-msg-spec.md) |
| `docs/` | Explainers: how quilts are packed, how to index and read them, and what users see | below |
| `config/` | Gateway config for each run mode | [crates/server/README.md](crates/server/README.md#run-modes) |
| `deploy/` | Deployment records: package, registry and cap IDs for each network | |

## Documentation

| Read this | To learn |
|---|---|
| [spec/one-pager.md](spec/one-pager.md) | What the protocol is and why, in two minutes |
| [spec/voidwire-msg-spec.md](spec/voidwire-msg-spec.md) | The protocol itself. Sections 5, 6, 7.1, 7.2 and 8.2 are normative; follow them and you interoperate with every other gateway and client |
| [spec/registry.md](spec/registry.md) | Every name the protocol defines (record types, content kinds, ciphers, error codes) and the frozen identifiers |
| [docs/packing.md](docs/packing.md) | How messages and attachments are packed into quilts, with diagrams |
| [docs/consuming.md](docs/consuming.md) | How to build an indexer from Sui events and Walrus patches, and how a client syncs what it can decrypt |
| [docs/user-experiences.md](docs/user-experiences.md) | What users see: signing in, reading, sending, membership changes, errors |

## Development

| Task | Command |
|---|---|
| Install JS dependencies (SDK and dapp workspaces) | `npm install` |
| SDK typecheck and unit tests | `npm run sdk:typecheck && npm run sdk:test` |
| SDK end-to-end tests against a real gateway | `VOIDWIRE_MSG_GATEWAY_URL=http://localhost:8080 npm run sdk:test` |
| SDK tests against the localnet package | `VOIDWIRE_MSG_LOCALNET=1 npm run sdk:test` (local stack running) |
| Build the dapp | `npm run dapp:build` |
| Rust build and tests | `cargo test --workspace` |
| Rust lint | `cargo fmt --check && cargo clippy --workspace --all-targets` |
| Move tests | `cd move && sui move test -e localnet` |

CI (`.github/workflows/sdk.yml`) typechecks and tests the SDK and builds the dapp on every pull request that touches them.

### Contributing

Issues and pull requests are welcome. A few conventions:

- **Change the spec with the code.** If behavior changes, update `spec/voidwire-msg-spec.md` and `spec/registry.md` in the same pull request. The Rust gateway, the SDK and the mock gateway must agree with the spec.
- **Use names, not enums.** Every choice between kinds of thing is a string name from the registry, and every format carries a version. New kinds add a name; they never renumber anything.
- **Pin GitHub Actions** by full commit SHA. The workflow lint checks it.
