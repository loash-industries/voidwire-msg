# voidwire-msg: the reference gateway

A Voidwire Msg gateway in one binary (spec section 7). It does four jobs:

- accepts signed, encrypted messages from clients;
- serves them live over WebSocket and from history;
- publishes the public feed that other gateways follow;
- seals messages into Walrus quilts, which it announces on Sui with its `GatewayCap`.

It needs Postgres, and nothing else runs alongside it.

## Quick start

With Docker:

```sh
docker compose -f crates/server/compose.yml up -d --build   # Postgres on 127.0.0.1:5433, gateway on :8080
curl localhost:8080/v1/info
```

Or with Cargo, against that Postgres:

```sh
cp .env.example .env
cargo run -p voidwire-msg -- serve --config config/dev.toml
```

This is **unanchored dev mode**: no Sui package, cap or keys needed. Point the SDK, the mock-backed dapp or the SDK's e2e tests (`VOIDWIRE_MSG_GATEWAY_URL=http://localhost:8080 npm run sdk:test`) at it.

## Run modes

| Mode | Config | Sui | Walrus | Use it for |
|---|---|---|---|---|
| Unanchored dev | `config/dev.toml` | Nothing on chain. Any thread is homed here and every sender is a member. Signatures are still checked | Quilts are stored on Walrus testnet but not announced | Building clients before a package exists. `https://msg.voidwire.xyz` runs this mode |
| Localnet | `config/localnet.toml` | The local chain from `move/compose.yml`, with real threads, membership and keys | Bytes go to Walrus testnet. The sealer mints a mock `Blob` with the same ID on localnet and announces it | End-to-end tests with real chain checks |
| Testnet, local | `config/testnet-local.toml` | Sui testnet, using the package and cap in `deploy/testnet/deployment.json` | Walrus testnet | Running a testnet gateway on your machine, on :8082 |
| Testnet | `config/testnet.toml` | Sui testnet, with your own cap | Walrus testnet | A hosted testnet gateway |

The config files are commented; read them for every setting.

### Localnet

`docker compose up` from the repo root starts a Sui localnet, publishes the Move package, then starts this gateway anchored to it:

```sh
docker compose up -d --build relay-localnet   # gateway on :8081
```

It reads the package, cap and sealer key from `deploy/localnet/`, which the publish job writes.

The localnet is new every time it starts. When the chain is regenerated, every ID changes, so restart `relay-localnet`. `config/localnet.toml` sets `[dev] reset_on_new_chain`, so the gateway clears its old data on startup. On any other network, a database holding another chain's or gateway's data stops the gateway from starting.

### Testnet, local

This runs the gateway against the testnet deployment in `deploy/testnet/deployment.json`, with its own Postgres. It's behind the `testnet` profile, because it spends the sealer's testnet SUI, and only one process may use a cap at a time:

```sh
docker compose --profile testnet up -d --build relay-testnet   # gateway on :8082
docker compose --profile testnet logs -f relay-testnet
```

It needs that cap's sealer key in `deploy/testnet/sealer.key`, which is git-ignored. To run your own testnet gateway, follow the next section instead.

### Your own testnet gateway

```sh
cargo build --release -p voidwire-msg
alias voidwire-msg=target/release/voidwire-msg

voidwire-msg keygen                                # prints a suiprivkey1… key and its address
# fund that address from https://faucet.sui.io
export VOIDWIRE_MSG_SEALER_KEY=suiprivkey1...
export VOIDWIRE_MSG_DEPLOYMENT=deploy/testnet/deployment.json
export VOIDWIRE_MSG_PUBLIC_URL=https://relay.example.com
export DATABASE_URL=postgres://...

voidwire-msg mint-cap --config config/testnet.toml # once: prints your GatewayCap ID
export VOIDWIRE_MSG_GATEWAY_ID=0x...
voidwire-msg serve --config config/testnet.toml
```

`mint-cap` spends gas and creates your gateway's identity on chain, so run it once. The sealer key must own the cap, and it does three jobs:

- signs announcements;
- pays their gas;
- signs the proof in `/v1/info` that your public URL belongs to your gateway.

The public Walrus publisher pays for storage, so the sealer needs only SUI.

## HTTP API

The [spec](../../spec/voidwire-msg-spec.md), section 7.2, defines every route and error code. Clients normally use it through the SDK.

| Route | Does |
|---|---|
| `GET /v1/info` | Gateway ID, network, package IDs, accepted formats, limits, feed URL and the URL proof |
| `POST /v1/messages` | Submit a message bundle: the envelope and its attachment chunks |
| `GET /v1/messages/{msg_id}` | One message's record and status |
| `GET /v1/messages/{msg_id}/chunks/{index}` | One attachment chunk |
| `GET /v1/threads/{thread_id}/messages` | Thread history, paged, with a `Quilt-Auth` header. Anyone signed in: records are encrypted, so a non-member sees the thread's shape (senders, replies, positions, sizes) and can't read a message |
| `GET /v1/stream` | WebSocket: live messages for subscribed threads, with replay |
| `GET /v1/feed` | WebSocket: the public feed, with gap-free item IDs |
| `GET /v1/quilts` | Sealed quilts |
| `POST /v1/search` | Quilts whose Bloom filter may contain given threads, addresses or OUs |

### Operations endpoints

| Route | Answers |
|---|---|
| `/health` | `{"status":"OK"}` while the process runs (liveness) |
| `/readiness` | `{"status":"ready"}` when Postgres answers, otherwise 503 |
| `/healthz`, `/readyz` | Older names for the two above |
| `/metrics` | Prometheus text: the `voidwire_msg_*` metrics (spec 7.8) and `voidwire_msg_build_info` |

Every response carries `x-request-id`: the caller's, or a new UUID. Request logs name the method, path and request ID. They never include headers or query strings, which can carry `Quilt-Auth`.

## Commands

| Command | Does |
|---|---|
| `serve` | Runs the gateway. Migrations run first |
| `migrate` | Applies migrations and exits |
| `keygen` | Prints a new Ed25519 sealer key and its address |
| `mint-cap` | Mints a `GatewayCap` owned by the sealer key |
| `info` | Shows the network, the sealer's balance and the cap's chain head |
| `healthcheck` | Exits 0 if `/health` answers on `127.0.0.1:$PORT`, or on `$VOIDWIRE_MSG_HEALTH_ADDR`. The container's `HEALTHCHECK` uses it |

`--config <path>` picks the config file. Without it, the gateway uses `$VOIDWIRE_MSG_CONFIG`, then `config/dev.toml`.

## Environment

The gateway reads a `.env` file in the working directory at startup; [.env.example](../../.env.example) lists every variable.

| Variable | Overrides |
|---|---|
| `VOIDWIRE_MSG_DEPLOYMENT` | Path to a `deploy/<network>/deployment.json`. It fills in the package IDs, Walrus package, cap and GraphQL URL, and Armature's packages and staking registry (below). `walrus_mock: true` selects localnet mode |
| `VOIDWIRE_MSG_GATEWAY_ID` | `gateway.gateway_id` |
| `VOIDWIRE_MSG_SEALER_KEY` | `sui.sealer_key_file`. Takes a `suiprivkey1…` key |
| `VOIDWIRE_MSG_GRAPHQL_URL` | `sui.graphql_url` |
| `VOIDWIRE_MSG_PUBLIC_URL` | `http.public_url`: the URL the proof signs, and where `/v1/info` says the feed is |
| `VOIDWIRE_MSG_CORS_ORIGINS` | `http.cors_origins`, comma-separated |
| `HOST`, `PORT` | The host and port of `http.listen` |
| `DATABASE_URL` | `database.url` |
| `RUST_LOG` | Log filter, for example `info,voidwire_msg=debug` |
| `LOG_LEVEL` | The log level when `RUST_LOG` is unset |
| `LOG_PRETTY_PRINT` | `true` prints text logs instead of JSON lines |

### Armature

Thread scopes that rely on Armature OUs are accepted only when Armature's packages are configured. Each setting is in `[sui]`, and the deployment file fills in any that's empty from the field of the same name. None has its own environment variable.

| Setting | Enables |
|---|---|
| `armature_package_id` | `ou` and `members-ou` threads: Armature's original package ID, whose `ou::OU` they name |
| `armature_staking_package_id` | `ou-stake` threads (ADR 0001), with the two below and `armature_package_id`: `armature_staking`'s original package ID |
| `armature_proposals_package_id` | `armature_proposals`'s original package ID. Its `delegation_ops::DelegationAuth` is the only issuer whose bound delegates admit an OU's board |
| `staking_registry_id` | Armature's shared `StakingRegistry`, the parent of every delegate's and total's ID |

Bound delegates came in an upgrade of each staking package, and a type an upgrade adds is named by that version's ID. So on the first `ou-stake` message the gateway asks GraphQL for the first version of `armature_staking` with `staking::is_bound` and of `armature_proposals` with `delegation_ops::is_ou_delegate`, the checks `move/scripts/publish-testnet.sh` makes.

The gateway checks these settings at startup and refuses to start if one fails:

- `walrus.mode` is `publisher` or `localnet`.
- `max_wait` is at most 23 hours.
- `message_retention` is at least 7 days after sealing, so a late resend still gets `duplicate`.
- `feed_retention` covers `max_wait` plus one hour.
- `renewal` is `none`, because renewal isn't built yet.
- The three `ou-stake` settings are all set or all empty, and if set, so is `armature_package_id`.
- `limits.messages_per_minute_per_thread` is at least 1.

## Spec coverage

**Built:**

- **Submit (7.2).** Checks run in the spec's order:
  1. decode, and an exact-bytes duplicate check;
  2. the clock;
  3. signature and delegation (`seal-session`, `session` and `wallet`);
  4. chunks and `msg_id_taken`;
  5. the home gateway, membership and the key;
  6. quotas.

  Committing the message and appending it to the feed happen in one transaction.
- **Reads.** Message and chunk downloads, thread history open to anyone signed in (encrypted records), quilt listing, Bloom search, the live stream with replay, and the public feed.
- **Sealing (5.6, 7.3).** One sealer runs at a time, under a Postgres advisory lock.
  - Each quilt goes frozen → stored → announced → done, and every step resumes after a crash.
  - Messages are packed into `p<n>` patches in the order they were accepted. A quilt is full at 24 MiB or 50,000 filter tags.
  - The layout is deterministic, and matches the TypeScript reference generator byte for byte.
- **Expired blobs** are burned for their storage deposit.
- **Thread scopes (6.1).** `members`, plus the Armature OU scopes `ou` and `members-ou` when `armature_package_id` is configured, and `ou-stake` when Armature's staking packages are too (see "Armature"). Board membership is re-read every `sui.ou_refresh` (10 s by default), and open streams drop readers who have left.
- **`ou-stake` threads (ADR 0001).** A sender is a member through their account delegate, or, with a `via` extension naming it, through an OU delegate of Armature's `DelegationAuth` whose voting OU has them on its board. The delegate's weight for the current Sui epoch must reach the thread's threshold.
  - Each delegate is read once per Sui epoch, since its weight for the epoch can't change, so a sender with no delegate, or one under the threshold, costs no read until the next epoch. An OU delegate's voter, the OU's `min_vote_power` and the voting OU's board are re-read every `sui.ou_refresh`.
  - The per-minute limit is taken before the membership read, so a non-member's refused attempts count.
  - The live stream checks a reader through their account delegate only: a subscription names no route.
- **Keys.** A message under a stale key is refused with `stale_key`: after a member leaves, or when an OU's encryption epoch moves on. On an `ou-stake` thread any key version that isn't stale is accepted, not only the newest. A key there is stale when the scope's stake changed in a Sui epoch from the key's on, when the threshold changed, or after 7 Sui epochs, and is still accepted for 5 minutes after: from the start of the epoch for the first and last, and from when this gateway first read the new `min_vote_power` for the threshold. The scope's `TotalStake` is read once per Sui epoch.
- **Sui epochs.** The current epoch and its start are read from GraphQL and kept until the epoch's estimated end, then read again every 5 seconds at most until the next epoch begins. zkLogin and `ou-stake` share the clock.
- **Quotas (7.7).** By default, each address may send 30 messages a minute, 500 a day and 5 MB a day, and each thread takes 120 messages a minute from all its senders together (`limits.messages_per_minute_per_thread`). A board admitted by one stake multiplies the per-address quotas, so `ou-stake` threads need the per-thread one.
- **URL proof.** `/v1/info` serves a proof, signed by the cap's owner, that the public URL belongs to the gateway. It's re-signed daily and withdrawn if the cap moves.
- **Wallet schemes.** Ed25519 signatures are checked locally. secp256k1, secp256r1, passkey and multisig are checked through the full node. zkLogin, alone or in a multisig, is checked through the full node too, but only with `gateway.accept_zklogin = true`, which also lists `zklogin` in `/v1/info`. Otherwise it's refused as `unsupported`. A zkLogin delegation stays cached until the estimated end of the Sui epoch it was checked in, then is checked on every use until the node reports the next epoch. One that checked before and fails now is answered `expired` (ADR 0002).
- **Database identity.** The database records which chain, gateway and package it belongs to, so it can't be pointed at the wrong ones.

**Not built yet:**

- `/v1/sponsor`;
- blob renewal;
- the global `daily_budget` and API keys;
- following other gateways' feeds, and NATS;
- following Thread events (thread data is cached for `sui.thread_cache` instead);
- following `StakedParamsUpdated`: the threshold rule's grace runs from when the gateway reads the new value, at most `sui.ou_refresh` late while the OU is in use;
- Postgres TLS;
- the conformance suite.

## Source layout

| File | Role |
|---|---|
| `src/main.rs` | Commands |
| `src/config.rs` | Config file, environment and startup checks |
| `src/ingest.rs` | `POST /v1/messages` |
| `src/api.rs` | Read routes, `/v1/info` and operations endpoints |
| `src/stream.rs`, `src/feed.rs` | Live WebSocket and public feed |
| `src/sealer.rs` | Freezing, building, storing, announcing, finishing, burning and pruning quilts |
| `src/auth.rs` | Delegations, envelope signatures and `Quilt-Auth` |
| `src/threads.rs` | Thread cache, scopes and membership |
| `src/ous.rs` | Armature OU cache: boards and encryption epochs |
| `src/stake.rs` | `ou-stake` threads: membership through delegates, the stale-key rules and their caches |
| `src/epoch.rs` | The current Sui epoch and its start |
| `src/limits.rs` | Quotas |
| `src/proof.rs` | The URL proof |
| `src/db.rs` | Pool and migrations |
| `src/observability.rs`, `src/metrics.rs` | Logging, request IDs and Prometheus metrics |
