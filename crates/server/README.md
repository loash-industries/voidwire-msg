# quilt-relay: the reference gateway

A Quilt Relay gateway (spec section 7) in one binary. It accepts signed, encrypted messages, serves them live and from history, publishes the public feed, and seals them into Walrus quilts that it announces on Sui with its `GatewayCap`.

It follows loash-industries' `template-rust-stack-api`: axum with the tower-http middleware stack (request IDs, tracing, timeouts, gzip), JSON logs, `/health` and `/readiness`, Prometheus metrics through `rust-observability`, a cargo-chef Dockerfile, and the template's `rustfmt.toml` and `clippy.toml`. Beyond that it keeps a short dependency tree, so builds stay fast: tokio-postgres with a small pool of its own, and ring for hashing and Ed25519. Sui is reached through GraphQL, Walrus through the publisher's HTTP API, and BCS, transactions and signatures are hand-written in `crates/protocol` and `crates/chain`.

`rust-observability` is a private git dependency. Cargo fetches it with your git credentials (`gh auth setup-git` is enough); Docker builds take a token as a BuildKit secret:

```sh
GIT_AUTH_TOKEN=$(gh auth token) docker compose up -d --build
```

## Run modes

| Mode | Config | Sui | Walrus | Use |
|---|---|---|---|---|
| Unanchored dev | `config/dev.toml` | Nothing on chain. Any thread is homed here and every sender is a member. Signatures are still checked | Quilts are stored on Walrus testnet but not announced | Building clients before a package exists |
| Localnet | `config/localnet.toml` | The local chain from `move/compose.yml`, with real threads, membership and keys | Bytes go to Walrus testnet. The sealer mints a mock `Blob` with the same ID on localnet and announces it | End-to-end tests with real chain checks |
| Testnet, local | `config/testnet-local.toml` | Sui testnet, with the package and cap from `deploy/testnet/deployment.json` | Walrus testnet. The publisher sends the sealer the real `Blob`, which it announces | Running the testnet gateway on your machine, on :8082 |
| Testnet | `config/testnet.toml` | The same | Walrus testnet | The public test gateway |

### Unanchored dev

```sh
docker compose -f crates/server/compose.yml up -d --build   # Postgres on 127.0.0.1:5433, gateway on :8080
# or, against that Postgres:
cargo run -p quilt-relay -- serve --config config/dev.toml
curl localhost:8080/v1/info
```

### Localnet

`crates/server/compose.localnet.yml` is included from the root `docker-compose.yml`. It waits for `move-publish`, then reads the package, cap and sealer key from `deploy/localnet`:

```sh
docker compose up -d --build relay-localnet     # gateway on :8081
```

After the chain is regenerated, restart `relay-localnet`. Every ID changes, so its database no longer matches the chain. `config/localnet.toml` sets `[dev] reset_on_new_chain`, so the relay deletes its old data on startup. On any other network, a database that holds another chain's or gateway's data stops the relay from starting.

### Testnet, local

`crates/server/compose.testnet.yml` runs the testnet gateway with its own Postgres. It's behind the `testnet` profile, so a plain `docker compose up` doesn't start it: it spends the sealer's testnet SUI, and only one process may use a cap at a time.

```sh
docker compose --profile testnet up -d --build relay-testnet   # gateway on :8082
docker compose --profile testnet logs -f relay-testnet
```

It reads the package and cap ID from `deploy/testnet/deployment.json` and the sealer key from `deploy/testnet/sealer.key`, which git ignores. `max_wait` is 10 minutes, so you can see a message sealed. The public publisher pays for Walrus storage, so the sealer needs only SUI for gas.

### Testnet

```sh
export QUILT_RELAY_DEPLOYMENT=deploy/testnet/deployment.json
export QUILT_RELAY_SEALER_KEY=suiprivkey1...      # from `quilt-relay keygen`, funded from the faucet
export QUILT_RELAY_PUBLIC_URL=https://relay.example
export DATABASE_URL=postgres://...
quilt-relay mint-cap --config config/testnet.toml # once: prints the GatewayCap ID
export QUILT_RELAY_GATEWAY_ID=0x...               # until deployment.json records it
quilt-relay serve --config config/testnet.toml
```

`mint-cap` spends gas and creates the gateway's identity on chain, so run it once, deliberately. The sealer key must own the cap. It signs announcements, pays their gas, and signs the URL proof in `/v1/info`.

## Commands

| Command | Does |
|---|---|
| `serve` | Runs the gateway. Migrations run first |
| `migrate` | Applies migrations and exits |
| `keygen` | Prints a new Ed25519 sealer key and its address |
| `mint-cap` | Mints a `GatewayCap` owned by the sealer key |
| `info` | Shows the network, the sealer's balance, and the cap's chain head |
| `healthcheck` | Exits 0 if `/health` answers on `127.0.0.1:$PORT` (or `$QUILT_RELAY_HEALTH_ADDR`). Used by the container's `HEALTHCHECK` |

`--config <path>` picks the config file. Without it, the gateway uses `$QUILT_RELAY_CONFIG`, then `config/dev.toml`.

## Environment

| Variable | Overrides |
|---|---|
| `QUILT_RELAY_DEPLOYMENT` | A `deploy/<network>/deployment.json`. It fills in the package IDs, Walrus package, cap and GraphQL URL. `walrus_mock: true` selects localnet mode |
| `QUILT_RELAY_GATEWAY_ID` | `gateway.gateway_id` |
| `QUILT_RELAY_SEALER_KEY` | `sui.sealer_key_file`. A `suiprivkey1…` key |
| `QUILT_RELAY_GRAPHQL_URL` | `sui.graphql_url` |
| `QUILT_RELAY_PUBLIC_URL` | `http.public_url`, the URL the proof signs |
| `QUILT_RELAY_CORS_ORIGINS` | `http.cors_origins`, comma-separated |
| `HOST`, `PORT` | The host and port of `http.listen` |
| `DATABASE_URL` | `database.url` |
| `RUST_LOG` | Log filter, for example `info` or `info,quilt_relay=debug` |
| `LOG_LEVEL` | Log level when `RUST_LOG` is unset: `error`, `warn`, `info`, `debug` or `trace` |
| `LOG_PRETTY_PRINT` | `true` prints text logs instead of JSON lines |
| `SERVICE_NAME`, `ENV` | The `service_id` and `env` labels on the standard metrics (default `quilt-relay`, `dev`) |

A `.env` file in the working directory is read at startup; `.env.example` lists the variables.

## Operations endpoints

| Route | Answers |
|---|---|
| `/health` | `{"status":"OK"}` while the process runs (liveness) |
| `/readiness` | `{"status":"ready"}` when Postgres answers, else 503 (readiness) |
| `/healthz`, `/readyz` | The older names of the two above |
| `/metrics` | Prometheus text: the standard `rust-observability` metrics (HTTP rate, errors and latency by route template, in-flight requests, `build_info`), then the gateway's own `quilt_relay_*` metrics (spec 7.8) |

Every response carries `x-request-id`: the caller's, or a new UUID. Request logs name the method, path and request ID, never headers or query strings, which can carry `Quilt-Auth`.

Settings are checked at startup:
- `walrus.mode` is `publisher` or `localnet`.
- `max_wait` is at most 23 hours.
- `message_retention` is at least 7 days, counted from sealing, so a late resend still gets `duplicate`.
- `feed_retention` covers `max_wait` plus one hour.
- `renewal` must be `none`, since renewal isn't built yet.

## What it implements

- **Submit (7.2).** It runs the v0.5 order: decode, an exact-bytes duplicate check, the clock, signature and delegation (`seal-session`, `session` and `wallet`), chunks, `msg_id_taken`, the home gateway, membership, the key, then quotas. Commit and the feed append share one transaction.
- **Reads.** It serves `/v1/messages`, chunk downloads, `/v1/threads/{id}/messages` (members only, with `Quilt-Auth`), `/v1/quilts`, `/v1/search` (Bloom), `/v1/stream` (live, with replay) and `/v1/feed` (the public feed, with gap-free IDs).
- **Sealing (5.6, 7.3).** One sealer runs at a time, under a Postgres advisory lock. Each quilt goes frozen → stored → announced → done, and every step can resume after a crash.
  - Messages are packed into `p<n>` patches in accept order, at the smallest symbol size where everything fits. Chunks stay patches of their own, and each message's slot goes in `ThreadEntry.slots` and in the read API.
  - A quilt is full at `max_quilt_bytes` (24 MiB) or 50,000 filter tags. A bundle that would push the quilt past the grid's 666-patch limit starts the next quilt.
  - Oversize bundles follow the v0.5 rule, and directories go out on schedule.
  - Announce waits until `last_received_ms` is behind the Sui clock.
  - The layout and meta are deterministic. The packer matches the reference generator's `p0` byte for byte.
- **Expired Blobs** are burned for their deposit once Walrus's epoch reaches their end epoch.
- **Chain reads.** It reads Thread objects of both the v0.4 and v0.5 layouts, detected from their bytes. Membership uses v0.5 periods, and a message is refused with `stale_key` while `rotation_due` is set. A thread that isn't found yet is looked for again for about 3 seconds, since clients often call right after creating one, before the indexer has it. A message under the key version after the newest one the gateway sees waits the same way, since its sender has just rotated.
- **Scopes (6.1).** It accepts `members`, `ou` and `members-ou` threads. The two OU scopes need Armature's package ID (`sui.armature_package_id`, or `armature_package_id` in the deployment file), and aren't advertised without it.
  - Board membership follows the spec's data rule: the address is a key of the OU's `governance.members` and its last tenure has no `left`. OUs are read as JSON, so both Armature layouts work: `governance` as a struct, or as the `Board`/`Staked` enum.
  - Each OU is read again every `sui.ou_refresh` (10 s by default, `ou_refresh_ms` in `/v1/info`). Board answers are kept while its `roster_version` stays the same.
  - A key is `stale_key` when an `ou` thread's key records an older `encrypt_epoch` than the OU's, or when any OU attached to a `members-ou` thread has passed the epoch recorded for the key (`thread.key-ou-epochs`) or has none recorded.
  - Filter tags follow 5.7: the thread, the sender, each OU whose board counts, and every address member when address members and attached OUs number 9 or fewer.
  - `/v1/stream` checks each subscribed thread again every `sui.ou_refresh`, for every scope, and drops the ones the reader has left with an `error` frame naming the thread.
- **Quotas (7.7).** It caps each address at 30 messages a minute, 500 a day and 5 MB a day by default.
- **Database identity.** The database records the chain, gateway and package it belongs to.
- **URL proof.** A `UrlProof` signed by the cap's owner is served in `/v1/info` and re-signed daily. It's withdrawn if the cap moves.
- **Wallet schemes.** It accepts Ed25519 locally, and secp256k1, secp256r1, passkey and multisig through the full node. zkLogin is refused, including inside a multisig.

Not built yet: `/v1/sponsor`, renewal, the global `daily_budget` and API keys (7.7), following other gateways' feeds, NATS, Thread event following (thread data is cached for `sui.thread_cache`), Postgres TLS and the conformance suite.

## Layout

| File | Role |
|---|---|
| `src/ingest.rs` | `POST /v1/messages` |
| `src/api.rs` | Read routes and `/v1/info` |
| `src/stream.rs`, `src/feed.rs` | Live WebSocket and public feed |
| `src/sealer.rs` | Freezing, building, storing, announcing, finishing, burning and pruning |
| `src/auth.rs` | Delegations, envelope signatures and `Quilt-Auth` |
| `src/threads.rs` | Thread cache, scopes and membership |
| `src/ous.rs` | Armature OU cache: boards and encryption epochs |
| `src/proof.rs` | The URL proof |
| `src/db.rs` | Pool and migrations |
| `src/observability.rs` | Logging and request IDs |
| `src/metrics.rs` | `rust-observability` and the gateway's own metrics |
| `src/config.rs` | Config file, environment and checks |
