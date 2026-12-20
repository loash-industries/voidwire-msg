# @voidwirexyz/msg-sdk

The TypeScript client for Voidwire Msg. It handles everything an app needs for encrypted messaging on Sui and Walrus:

- **Sessions.** One wallet signature signs in for the whole session.
- **Threads.** Create threads and manage their members and keys.
- **Sending.** Compression, encryption, signing and attachments, with an outbox that resends anything a gateway hasn't taken.
- **Reading.** Live messages, history, and reads straight from Walrus, each one verified and decrypted.

It runs in browsers and in Node 22.18+. Section 8 of the [spec](https://github.com/loash-industries/voidwire-msg/blob/main/spec/voidwire-msg-spec.md) describes what a client must do; this SDK is the reference implementation.

## Install

```sh
npm install @voidwirexyz/msg-sdk @mysten/sui
```

It ships ES modules and type declarations, so it works with any bundler and in plain Node.

`@mysten/sui` is a peer dependency, as it is for `@mysten/seal`: the SDK uses your app's copy, so its `Transaction`, keypair and client types are the same ones your app passes in.

Every version is built and published from this repo's CI with npm provenance: the package page on npmjs.com links each version to the commit and workflow run that built it, and `npm audit signatures` checks it.

Inside this repo, the dapp uses it as an npm workspace and resolves it to `src/` through the `source` export condition.

## Two ways to run

Threads and their keys come from a **thread backend**. Pick one to match the gateway:

| Backend | Gateway | Threads and keys | Use it for |
|---|---|---|---|
| `DevThreadRegistry` | Unanchored: the mock gateway, the Rust gateway's dev config, or `https://msg.voidwire.xyz` | Kept in memory or `localStorage`. Keys go only to members, but that's enforced by the app, not cryptography | Building and testing UIs without a chain |
| `suiThreads(...)` | Anchored to the Move package, on localnet or testnet | Thread objects on Sui. Keys are encrypted with Seal and released only to members | The real protocol |

Signing, encryption, compression, the gateway API and streaming are the same in both.

## Quick start (dev backend)

```ts
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { DevThreadRegistry, keypairWallet, VoidwireMsgClient } from '@voidwirexyz/msg-sdk';

const registry = new DevThreadRegistry(); // or new DevThreadRegistry(localStorage)

function clientFor(kp: Ed25519Keypair) {
  return new VoidwireMsgClient({
    wallet: keypairWallet(kp),
    gatewayUrl: 'https://msg.voidwire.xyz', // or http://localhost:8080
    threads: registry.forUser(kp.toSuiAddress()),
  });
}

const alice = clientFor(Ed25519Keypair.generate());
const bob = clientFor(Ed25519Keypair.generate());
await Promise.all([alice.connect(), bob.connect()]);

const thread = await alice.threads.create({ members: [alice.address, bob.address], label: 'general' });

const stop = await bob.messages.subscribe([thread.threadId], {
  onMessage: (m) => console.log(m.sender, m.position, m.body),
});

await alice.messages.send(thread.threadId, { text: 'Hello **bob**', format: 'markdown' });
```

To run a gateway locally instead, start the mock with `npm run mock-gateway` from the repo root. It listens on `http://localhost:8080` and needs no Docker or database.

## Testnet (Sui and Seal)

On testnet, threads are objects of the shared Move package and keys go through Seal. Read the package and registry IDs from [deploy/testnet/deployment.json](https://github.com/loash-industries/voidwire-msg/blob/main/deploy/testnet/deployment.json):

```ts
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { fromDeployment, keypairExecutor, keypairWallet, VoidwireMsgClient, suiThreads } from '@voidwirexyz/msg-sdk';
import deployment from './deployment.json';

const sui = new SuiGrpcClient({ network: 'testnet', baseUrl: 'https://fullnode.testnet.sui.io:443' });
const wallet = keypairWallet(kp);

const client = new VoidwireMsgClient({
  wallet,
  gatewayUrl: 'https://your-testnet-gateway.example',
  aggregatorUrl: 'https://aggregator.walrus-testnet.walrus.space',
  auth: { type: 'seal-session', packageId: deployment.original_package_id, suiClient: sui },
  verify: { packageId: deployment.original_package_id, suiClient: sui },
  threads: (c) =>
    suiThreads({
      client: sui,
      ...fromDeployment(deployment),
      executor: keypairExecutor(kp, sui), // signs thread transactions and pays their gas
      session: () => c.session,
      wallet,
    }),
});
```

Things to know:

- **There's no public testnet gateway.** `https://msg.voidwire.xyz` is unanchored, so it can't serve Sui threads. Run your own with `docker compose --profile testnet up relay-testnet`, which listens on `:8082`; see [crates/server/README.md](https://github.com/loash-industries/voidwire-msg/blob/main/crates/server/README.md).
- **Thread changes cost gas.** Creating threads and changing members or keys are Sui transactions, paid by the `executor`. Sending messages is free. Fund testnet addresses from the [faucet](https://faucet.sui.io).
- **One signature covers both.** With `seal-session` (the default on Sui), the wallet signs once, and that signature works for Seal and every gateway. Seal caps a session at 30 minutes, after which `connect()` asks again.
- **Browser wallets work the same way.** For a browser wallet instead of a keypair, pass any object with `address` and `signPersonalMessage(bytes)` as `wallet`, and any `{ address, execute(tx) }` as `executor`.
- **zkLogin wallets need Sui's history to verify.** EVE Vault, Slush and other zkLogin wallets sign in like any other wallet. Their session ends when the wallet's login does (its `max_epoch`), or early if a gateway refuses the login, which drops the session so the app signs in again. The session goes only to gateways that list `zklogin` in `/v1/info`. Otherwise sending throws `UnsupportedWalletError` naming the gateway. Readers check a zkLogin sender as Sui saw it in the message's epoch, through `verify.history`: a Sui GraphQL URL that keeps history, or your own `SuiHistory`. By default it's Mysten's public GraphQL service for `suiClient.network`. With `history: false`, those messages read as `unverified`.

### One thread per OU

An `ou` thread belongs to one Armature OU: its board are the members, checked live by Seal and the gateway, and there are no admins or listed members. Only a board member can create one. When the OU removes a board member, the next sender rotates the key, and the removed member loses every key version.

To give each OU a thread that anyone can find without an indexer, create it with a fixed nonce, and look it up from the board:

```ts
import { ouThreadNonce } from '@voidwirexyz/msg-sdk';

const nonce = ouThreadNonce(ouId, 'social');
// Once, by a board member:
await client.threads.create({ members: [], ou: ouId, nonce });
// Anyone: pass every address that has been on the board, since a former member may have made it.
const [thread] = await client.threads.findOu(ouId, boardAddresses, nonce);
```

`findOu` keeps only `ou` threads of exactly that OU, so nobody outside its board can plant one. If two board members both created one, it returns both, oldest first.

### The forum of a stake-voting OU

An `ou-stake` thread is the forum of an OU that votes by stake: its members are whoever holds at least the thread's threshold in voting power for that OU, checked live by Seal and the gateway. A member qualifies through their own account delegate, or by sitting on the board of an OU whose delegate holds the stake. Each thread has a name, and its ID derives from the OU, the name and the threshold, so anyone can find it without an indexer. Only an account delegate at the OU's proposer weight can create one. These threads need `armatureStakingPackageId` and `stakingRegistryId`, which `fromDeployment` reads from deployment.json.

```ts
// Once, by an account delegate at proposer weight. The threshold is minPower (default 0) or the OU's minimum vote power, whichever is higher.
await client.threads.create({ members: [], ouStake: { ou: ouId, name: 'general', minPower } });
// Anyone:
const thread = await client.threads.findOuStake(ouId, 'general', minPower);
```

Things to know:

- **OU delegates come from your app.** The SDK finds a user's own account delegate itself. It can't find the OU delegates a board member may post through, since one may belong to a parent OU, so pass them as the `ouStakeDelegates(ou, address)` option, from your app or an indexer. Messages sent that way carry a `via` extension naming the delegate.
- **Creating below proposer weight throws `BelowProposerWeightError`**, with the delegate's weight, the threshold and the OU's total stake in `detail`.
- **Keys go stale when stake changes.** When the stake behind the latest key has changed, or the key is 7 epochs old, the next sender rotates it before sending, or sends under it during the 5 minutes the gateway still accepts it while the rotation lands.
- **Senders are checked at the time they sent.** A reader checks a sender's voting power at the end of the epoch before the message's, against the threshold recorded with its key. Without staking history from that time, such as when the stake changed since, the message reads as `unverified`.

## API overview

`VoidwireMsgClient` groups its methods by area. Every message you receive is a `QuiltMessage`, already verified and decrypted. Its `body` is one of:

- `text`;
- `locked`: you aren't a member;
- `unsupported`: a kind this SDK doesn't know.

Its `checks` say whether the signature, membership and position held up.

| Call | Does |
|---|---|
| `connect()` | Signs in: one wallet prompt makes a session key |
| `useSession(s)`, `sessionValid` | Reuse a saved session, or check whether it has expired |
| `threads.create({ members, admins?, label? })` | Creates a thread homed on `gatewayUrl` |
| `threads.create({ members: [], ou, nonce? })` | Creates an `ou` thread: the OU's board are the members, and nobody else. Only a board member can |
| `threads.findOu(ou, creators, nonce)` | Finds an OU's threads made with `nonce` by any of `creators`, oldest first |
| `threads.create({ members: [], ouStake: { ou, name, minPower? } })` | Creates an `ou-stake` thread: members are whoever holds `minPower` in the OU's voting power. Only an account delegate at proposer weight can |
| `threads.findOuStake(ou, name, minPower?)` | Finds an OU's `ou-stake` thread by name and threshold, or `undefined` |
| `threads.get(id)`, `threads.list()` | Read a thread. `list()` works only with the dev backend; on Sui your app tracks its threads |
| `threads.addMembers`, `threads.removeMembers`, `threads.listMembers` | Manage members. Removing someone rotates the key in the same transaction |
| `threads.canRead(id)` | Says whether this user can get the latest key, and why not |
| `messages.send(id, { text, format?, replyTo?, attachments?, mentions? })` | Sends through the outbox and returns `{ msgId, state, position }` |
| `messages.subscribe(ids, handlers, { after? })` | Live messages over WebSocket. Returns an unsubscribe function |
| `messages.history(id, { before?, after?, limit? })` | A page of history, oldest first, with `next` and any `gaps` |
| `messages.replies(id, msgId)` | One reply chain |
| `messages.fromWalrus(id, items)` | Reads sealed messages from Walrus without trusting a gateway |
| `messages.retryPending()` | Resends everything still in the outbox. Safe: resends reuse the `msg_id` |
| `attachments.download(msg, i)` | Fetches, checks and decrypts one attachment |
| `gateways.info(url)`, `gateways.remember(id, url)` | Gateway discovery, for threads homed elsewhere |
| `close()` | Closes streams |

Leaving, admin changes and other thread transactions are on `client.backend.admin`.

### Errors

Gateway refusals throw `GatewayError` with the spec's error `code`, such as `not_member`, `stale_key` or `rate_limited`; the codes are listed in [spec/registry.md](https://github.com/loash-industries/voidwire-msg/blob/main/spec/registry.md). The client also throws its own errors:

- `SessionExpiredError`: call `connect()` again.
- `NoGatewayUrlError`: the thread's home gateway has no URL the client knows. Ask the user for one, then call `gateways.remember`.
- `NoAccessError`: the user isn't a member.
- `BundleTooLargeError`: the message and its attachments are over the gateway's limit.
- `GatewayProofError`: the gateway at a URL couldn't prove that it owns it.
- `BelowProposerWeightError`: creating an `ou-stake` thread needs an account delegate at the OU's proposer weight.

### Lower-level building blocks

The package also exports the protocol's pieces, for indexers, other gateways and tests. These are records, envelopes, BCS layouts, filter tags, positions, URL proofs and announcement decoding; see `src/index.ts`. `GatewayHttp` and `GatewayStream` are the raw gateway API clients.

## Mock gateway

`dev/mock-gateway.ts` is an in-memory gateway that behaves like the Rust gateway's unanchored dev mode. It checks signatures and serves the same HTTP and WebSocket API. Its sealing is simulated: nothing goes to Walrus or Sui.

```sh
npm run mock-gateway                          # from the repo root, on :8080
npm run mock-gateway -- --port 9000 --seal-after 20s
```

In tests, `startMockGateway({ port: 0 })` starts one in-process.

## Development

From the repo root:

```sh
npm install
npm run sdk:typecheck
npm run sdk:test                                         # unit tests and e2e against the mock
VOIDWIRE_MSG_GATEWAY_URL=http://localhost:8080 npm run sdk:test # e2e against a real unanchored gateway
VOIDWIRE_MSG_LOCALNET=1 npm run sdk:test                        # the Sui backend against the localnet package
```

`npm run build -w @voidwirexyz/msg-sdk` writes `dist/`, which is what's published.

The localnet tests need the local stack running (`docker compose up -d`, see [move/README.md](https://github.com/loash-industries/voidwire-msg/blob/main/move/README.md#local-stack)).

| Path | Contents |
|---|---|
| `src/client.ts` | `VoidwireMsgClient` |
| `src/threads/` | Thread backends: `dev.ts` and `sui.ts` (Move calls, Seal), with shared types |
| `src/gateway/` | Gateway HTTP and WebSocket clients, URL proofs |
| `src/envelope.ts`, `src/record.ts`, `src/content.ts` | Message envelopes, stored records and content encoding |
| `src/auth.ts` | Wallets, session delegations and request signing |
| `src/outbox.ts` | Delivery and resend |
| `src/attachments.ts`, `src/cipher.ts`, `src/zstd.ts` | Chunking, encryption and compression |
| `src/filter.ts`, `src/announcements.ts` | Bloom filter tags and `QuiltSealed` events |
| `dev/mock-gateway.ts` | The mock gateway |
| `test/` | Vitest suites. `*.localnet.test.ts` run only with `VOIDWIRE_MSG_LOCALNET=1` |

## Releases

Merging to `main` releases a new version when a commit is scoped `sdk`. The version comes from the commit type:

| Commit | Release |
|---|---|
| `fix(sdk): …`, `perf(sdk): …` | patch |
| `feat(sdk): …` | minor |
| `feat(sdk)!: …`, or `BREAKING CHANGE:` in the body | major |

Other commits, including unscoped `feat:` and `fix:`, don't release the SDK. CI tags the commit `msg-sdk-vX.Y.Z`, creates a GitHub Release and stages the version on npm. A maintainer then approves it with 2FA (`npm stage approve <id>`; the run's summary page has the command), and only then can anyone install it.
