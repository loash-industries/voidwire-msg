# voidwire_msg Move package

The one Move package every gateway and client shares (spec section 6). It has three modules:

- `gateway`: `GatewayCap` and quilt announcements.
- `thread`: Thread objects, membership, keys, home gateways and the Seal policy.
- `version`: the package version gate.

Apps rarely call it directly: the [TypeScript SDK](../sdk/ts/README.md)'s Sui backend builds every thread transaction, and the [gateway](../crates/server/README.md) mints its cap and announces quilts. Read on if you're integrating at the Move level, indexing its events, or running the local stack.

The current testnet deployment is in [`deploy/testnet/deployment.json`](../deploy/testnet/deployment.json), and its IDs are listed in [spec/registry.md](../spec/registry.md#deployments).

| Network | MVR name | Package (original ID) | `ThreadRegistry` |
|---|---|---|---|
| testnet | `@voidwire/msg-c8-live-v0` (not registered yet) | `0x31d94dea1d5ed98ad29172b3f3f4f2238d4e7114b42f076c78e09d35bbe7df91` | `0x648ef26309cd180fafcf239ca1aa32689bb86f382f39d15c9f702af0e690abb3` |

The MVR names follow the loash-industries scheme, `@<namespace>/<package>-c<cycle>-<world-env>-v<N>` on testnet. The testnet lineage links Armature's cycle 8 `live` package (`@armature/framework-c8-live-v0`), so it's labelled `c8-live`. An upgrade keeps the name. A fresh publish takes the next `-v<N>`. Mainnet will be `@voidwire/msg-v0`. The package was published as `quilt_relay` and renamed in source only. The named address isn't stored on chain, so upgrades are unaffected.

```
move/
  sources/        gateway.move, thread.move, version.move
  tests/          unit tests (130)
  mocks/walrus/   localnet stand-in for walrus::blob, same Blob layout
  mocks/armature/ Armature's ou interface: a mock on localnet, the real package on testnet
  mocks/armature_staking/ empty stand-in for armature_staking, which real Armature links
  scripts/        publish-localnet.sh, smoke-localnet.sh, publish-testnet.sh, upgrade-testnet.sh, derive_thread_id.py
  compose.yml     Sui localnet and the publish job, included by ../docker-compose.yml
  Dockerfile      Sui CLI 1.86.1 with jq, curl, git, python3 and Postgres
```

## Build and test

```sh
sui move build -e localnet   # against the mocks
sui move build -e testnet    # against real Walrus and Armature
sui move test  -e localnet   # the tests need the mocks to make Blobs and OUs
```

## Environments

| Build env | Walrus | Armature | Published with |
|---|---|---|---|
| `localnet` | `mocks/walrus`, published as its own package | `mocks/armature` and `mocks/armature_staking`, each published as its own package | `sui client test-publish` in `scripts/publish-localnet.sh` |
| `testnet` | `MystenLabs/walrus` `testnet-contracts/walrus` | Real package `0x32b1f98d…9a32` (Armature's `live` package, which holds the orgs), through `mocks/armature/Published.toml` | `scripts/publish-testnet.sh`, then `scripts/upgrade-testnet.sh` |
| `mainnet` | `MystenLabs/walrus` `mainnet-contracts/walrus` | Not set up. Armature isn't on mainnet yet | |

Real Walrus can't certify a blob on localnet without a storage committee. So on localnet, `walrus::blob::new_certified(blob_id: u256, size: u64, end_epoch: u32, ctx): Blob` stands in for register, upload and certify. The mock's `Blob` and `Storage` have the real field layout.

On testnet, `voidwire_msg` uses only three things from Armature: `ou::OU`, `ou::is_governance_member` and `ou::encrypt_epoch`. `mocks/armature` declares them with the real signatures, and its `Published.toml` points at the real package. Its source doesn't match Armature's bytecode, so the testnet publish skips dependency verification. Real Armature links `armature_staking` (`0xdaadaa80…8ed7`), so anything that links Armature must have it in its graph too, or the publish fails with `InvalidLinkage`. `mocks/armature_staking` is an empty package that holds its place, and its `Published.toml` points at the real one. The mock's `OU` and `governance::GovernanceConfig` have the real layout: `GovernanceConfig` is an enum, `Board { members, member_count, roster_version }` or `Staked { … }`, and `OU` ends with `min_version`. So off-chain readers of the board work the same on localnet. A new board's members join at roster version 0, as in Armature. `ou::mock_create(board)`, `mock_create_staked`, `mock_add_member`, `mock_remove_member` and `mock_bump_epoch` stand in for Armature's governance; a removal advances `encrypt_epoch`, and nobody is on a staked OU's board.

## Local stack

From the repo root:

```sh
docker compose up -d                 # Sui localnet, then publish, then everything else
docker compose run --rm move-smoke   # on-chain checks of the current deployment
docker compose down -v
```

`sui` runs a fresh localnet each time it starts:

| Port | Service | Notes |
|---|---|---|
| 9000 | gRPC | This node image serves no JSON-RPC. `/health` answers for liveness |
| 9123 | Faucet | `POST /v2/gas` with `{"FixedAmountRequest":{"recipient":"0x…"}}` |
| 9125 | GraphQL at `/graphql` | Backed by an indexer with a throwaway Postgres inside the container, so it starts empty with each new chain. Objects and events, filterable by type, are available a second or two after a transaction |

The `sui` service reports healthy once all three answer. `move-publish` then does the following and exits:

1. Publishes the two mocks and `voidwire_msg`.
2. Funds a new sealer key and mints its `GatewayCap`.
3. Writes `deploy/localnet/deployment.json` and `deploy/localnet/sealer.key`.

Other services should wait for it:

```yaml
depends_on:
  move-publish:
    condition: service_completed_successfully
volumes:
  - ./deploy/localnet:/deploy:ro
```

`move-smoke` has no `depends_on`, so running it never restarts the chain under running services. It mints its own `GatewayCap` from a fresh address, so it never touches the relay's cap, sealer key or gas. `scripts/smoke-localnet.sh` also serves as a set of working PTB examples. It shows:

- minting a mock Blob and announcing it with a filter in two chunks;
- computing a thread's ID and creating it with key 0 in one transaction;
- rotating with a Seal header the package accepts, and one it refuses;
- dry-running `seal_approve`;
- creating a `members-ou` thread with a mock OU, building `OuEpochs` in the same PTB;
- rotating it as a board member and as a listed member, and dry-running `seal_approve_members_ou`;
- reading `thread.ous` and `thread.key-ou-epochs` through GraphQL by their `String` names.

## deployment.json

| Field | localnet | testnet |
|---|---|---|
| `network`, `chain_id` | `localnet`, new each run | `testnet`, `4c78adac` |
| `rpc_url`, `grpc_url` | `http://sui:9000` inside Compose | `https://fullnode.testnet.sui.io:443` |
| `graphql_url` | `http://sui:9125/graphql` | `https://graphql.testnet.sui.io/graphql` |
| `host` | The same URLs from the host, `localhost` | Absent |
| `faucet_url` | `http://sui:9123` | Absent |
| `package_id`, `original_package_id` | Equal until an upgrade | |
| `upgrade_cap_id` | Owned by the publisher | Owned by the publisher |
| `thread_registry_id` | Shared `thread::ThreadRegistry`, the parent of every thread's ID | Same |
| `gateway_cap_id` | Minted for `sealer_address`, whose key is in `sealer.key` (`suiprivkey1…`) | `null` until a gateway operator mints one |
| `walrus_package_id` | The mock's ID | Walrus's original ID, `0xd84704c1…0c66`, which `Blob`'s type uses |
| `armature_package_id` | The mock's ID | `0x32b1f98d…9a32` |
| `walrus_mock`, `armature_mock` | `true` | `false` |
| `seal` | `null`, since no Seal servers run on localnet | `{ key_servers: [two Mysten testnet servers], threshold: 2 }`, as spec 5.4 sets |

## Interface

Clock arguments are always `0x6`. Error codes are per module.

### gateway

| Function | Notes |
|---|---|
| `mint(clock, ctx): ID` | The cap goes to the sender |
| `transfer(cap, to, ctx)` | Emits `GatewayTransferred` |
| `announce(cap, blob: &Blob, quilt_seq, prev_blob_id: Option<u256>, dir_buckets: u16, meta_version: u16, first_received_ms, last_received_ms, message_count: u32, filter_type: String, filter_chunks: vector<vector<u8>>, ext: vector<u8>, clock, ctx)` | `filter_chunks` are concatenated. If `dir_buckets > 0`, the cap records the directory |
| `migrate(cap)` | Holder only, after an upgrade |
| `is_valid_name(&String): bool` | `[a-z0-9][a-z0-9._-]*`, at most 64 bytes |

`announce` aborts with:

| Code | Name | When |
|---|---|---|
| 0 | `ENotCertified` | The Blob isn't certified |
| 1 | `EDeletableBlob` | The Blob is deletable |
| 2 | `EWrongQuiltSeq` | `quilt_seq` isn't the cap's `quilt_seq + 1` |
| 3 | `EWrongPrev` | `prev_blob_id` isn't the cap's head |
| 4 | `EAlreadyHead` | The Blob is already the head |
| 5 | `EBadTimes` | First is after last, or last is after the Sui clock |
| 6 | `EBadName` | `filter_type` isn't a valid name |

`GatewayCap` layout: `{ id, version, quilt_seq, head: Option<u256>, directory: Option<u256>, dir_buckets: u16, created_at_ms }`.

Events:

- `GatewayMinted { gateway, owner, created_at_ms }`
- `GatewayTransferred { gateway, from, to }`
- `QuiltSealed { gateway, package_version, blob_id, blob_object_id, end_epoch, announced_at_ms, quilt_seq, prev_blob_id, dir_buckets: u16, meta_version: u16, first_received_ms, last_received_ms, message_count: u32, filter_type, filter, ext }`, as in spec 5.8

### thread

A thread is created with its first key in one transaction (spec 5.4). Its ID is a derived object of the shared `ThreadRegistry`, keyed by `ThreadKey { creator: address, nonce: u64 }`, where `creator` is the sender and `nonce` is a random u64. The client computes the ID first, Seal-encrypts key 0 to `thread_id ‖ u32_le(0)`, and then calls `create`, `create_ou` or `create_members_ou`. `scripts/derive_thread_id.py` is a reference implementation of the hash, and `derive_thread_id(registry, creator, nonce)` computes it on chain.

There are three scopes. `members` threads are read by listed addresses, `ou` threads by one OU's board, and `members-ou` threads by both: listed addresses and the boards of up to 8 attached OUs. `members-ou` was built as a compatible upgrade, so its state lives in dynamic fields (see Layouts).

| Function | Caller | Notes |
|---|---|---|
| `create(registry, nonce, admins, members, encrypted_key, gateway, clock, ctx): ID` | Anyone | A `members` thread with key 0 and term 0 at `gateway`. Needs at least one admin, and every admin in `members`. Duplicates are ignored. The creator is a member only if listed; if not, the thread starts with `rotation_due` set, since the creator knows key 0 |
| `create_ou(registry, nonce, ou, encrypted_key, gateway, clock, ctx): ID` | OU governance member | An `ou` thread with no admins or members. Key 0 records the OU's `encrypt_epoch` |
| `create_members_ou(registry, nonce, admins, members, epochs, encrypted_key, gateway, clock, ctx): ID` | Anyone | As `create`, for a `members-ou` thread with the OUs in `epochs` attached, 1 to 8 of them. Sets `rotation_due` if the creator is neither listed nor on an attached board |
| `add_members(thread, addresses, clock, ctx)` | Admin | `members` and `members-ou`. Skips current members. A former member gets a new period |
| `remove_members(thread, addresses, expected_version, new_encrypted_key, clock, ctx)` | Admin | `members` scope. Closes their periods, takes any admin role, and adds key `expected_version`. Aborts if the caller is listed or someone isn't a current member |
| `remove_members_members_ou(thread, addresses, expected_version, epochs, new_encrypted_key, clock, ctx)` | Admin | The same for `members-ou`. `epochs` covers exactly the attached OUs |
| `leave(thread, clock, ctx)` | Member | `members` and `members-ou`. Closes the caller's period, drops their admin role and sets `rotation_due`. Aborts if they're the last admin, unless they're also the last member of a `members` thread. A `members-ou` thread's last admin never leaves: they add another admin first |
| `add_admins(thread, addresses, clock, ctx)` | Admin | Current members only. Skips current admins |
| `remove_admins(thread, addresses, clock, ctx)` | Admin | They stay members. Aborts if no admin would be left |
| `rotate_key(thread, expected_version, new_encrypted_key, clock, ctx)` | Member | `members` scope. Clears `rotation_due` |
| `rotate_key_members_ou(thread, expected_version, epochs, new_encrypted_key, clock, ctx)` | Member, or on an attached board | `members-ou` scope. `epochs` covers exactly the attached OUs, whose epochs are recorded for the new key. Clears `rotation_due` |
| `rotate_key_ou(thread, ou, expected_version, new_encrypted_key, clock, ctx)` | OU governance member | Records the OU's `encrypt_epoch`. Clears `rotation_due` |
| `set_gateway(thread, next, clock, ctx)` | Admin | `members` and `members-ou`. Starts a new term. Aborts if `next` is already home |
| `set_gateway_ou(thread, ou, next, clock, ctx)` | OU governance member | |
| `migrate(thread)`, `migrate_registry(registry)` | Anyone | After an upgrade. Until the registry is migrated, the new package can't create threads; after, the old one can't |
| `ou_epochs_new(ctx): OuEpochs`, `ou_epochs_add(epochs, ou, ctx)` | Anyone | Build the `OuEpochs` the `members-ou` calls take: one `ou_epochs_add` per OU, in the same PTB. Records each OU's `encrypt_epoch` and whether the sender is on its board. Aborts on a repeated OU or another sender |
| `add_ous(thread, epochs, clock, ctx)` | Admin | `members-ou`. Attaches the OUs in `epochs`, or opens a new period for one attached before, and records their epochs for the current key. Skips attached OUs. Doesn't rotate. At most 8 attached, 32 ever |
| `remove_ous(thread, ous, expected_version, epochs, new_encrypted_key, clock, ctx)` | Admin | `members-ou`. Closes their periods and adds key `expected_version`. `epochs` covers exactly the OUs left. Aborts if none would be left |
| `seal_approve(id, thread, ctx)` | Seal key servers | `entry`. `members` and `members-ou`. `id` is exactly `thread_id ‖ u32_le(v)` for an existing `v`, and the sender is a current member |
| `seal_approve_ou(id, thread, ou, ctx)` | Seal key servers | `entry`. `ou` scope. Same, with OU governance membership |
| `seal_approve_members_ou(id, thread, ou, ctx)` | Seal key servers | `entry`. `members-ou` scope. Same, with governance membership of an attached OU |

Each nonce works once per creator, for every `create*` together. A reused one aborts in `sui::derived_object` with `EObjectAlreadyExists`.

Every call that adds a key, the `create*` calls included, aborts unless `expected_version` equals `key_count`, so of two racing rotations the second aborts. It also aborts unless the ciphertext starts with the Seal `EncryptedObject` header for this thread and version. That's 70 bytes in BCS: `0x00` (version), the package's original ID (32 bytes), `0x24` (the identity's length, 36), then `thread_id ‖ u32_le(version)`. At least one byte must follow. Either Seal DEM, AES-GCM or HMAC-CTR, passes.

View functions:

- `derive_thread_id(registry, creator, nonce): ID` and `key_id(thread_id, key_version): vector<u8>`, the Seal identity.
- Members: `is_member(addr)`, `was_member_at(addr, at_ms)` and `member_periods(addr)`, with `period_added_at_ms` and `period_removed_at_ms` on each period. Also `member_added_by(addr)` and `member_count`.
- Admins and scope: `is_admin(addr)`, `admins`, `scope`, `scope_data`.
- Keys: `key_count`, `rotation_due`, and `key(v)`, which returns `(encrypted_key, created_at_ms, created_by, ou_epoch)`.
- Gateways: `term`, `home_gateway`, `gateway_at(term)`.
- `members-ou`: `attached_ous`, `is_ou_attached(ou_id)`, `ou_periods(ou_id)`, and `key_ou_epochs(v)`, which returns `(ous, epochs)`. Empty for other scopes.
- Thread: `creator`, `created_at_ms`, `version`.

Layouts (spec 6.1):

```
ThreadRegistry { id, version }
ThreadKey { creator: address, nonce: u64 }
Thread { id, version, creator, scope: String, scope_data, admins: VecSet<address>,
  members: Table<address, MemberInfo { periods: vector<MemberPeriod { added_at_ms, removed_at_ms: Option<u64> }>, added_by }>,
  member_count,
  keys: Table<u32, KeyVersion { encrypted_key, created_at_ms, created_by, ou_epoch: Option<u64> }>,
  key_count: u32 (at least 1), rotation_due: bool,
  gateways: vector<GatewayTerm { gateway: ID, started_at_ms }>, created_at_ms }
```

A `members-ou` thread also has two dynamic fields on its own `id`, each named by a `std::string::String`:

```
"thread.ous": VecMap<ID, OuAttachment { periods: vector<MemberPeriod>, added_by }>
"thread.key-ou-epochs": Table<u32, VecMap<ID, u64>>    key version → OU → encrypt_epoch
```

OU entries are never deleted; an OU is attached while its last period is open. A key is stale if `rotation_due` is set, or an attached OU's `encrypt_epoch` is above the one recorded for the key, or none is recorded.

Types an upgrade adds are defined at the ID of the package version that added them, not the original ID. The current testnet and localnet packages were published with `members-ou` already in them, so all their types, `OuAttachment`, `OuEpochs`, `OuEpoch`, `OusChanged` and `KeyOuEpochsSet` included, are `<original ID>::thread::…`. After a later upgrade, the types it adds are `<that version's ID>::thread::…` while the older ones keep the original ID, so filter events by the right one.

`members` and `keys` serialize as `{ id, size }`. Read an entry as a dynamic field of that `id`, with name type `address` or `u32`. Member entries are never deleted, and `size` counts everyone who has ever been a member, while `member_count` counts current members. A member was in the thread at time `t` if some period has `added_at_ms <= t` and either no `removed_at_ms` or one after `t`.

Events:

- `ThreadCreated { thread_id, creator, scope, scope_data, admins, gateway, created_at_ms }`, then `MembersChanged` for the first members of a `members` or `members-ou` thread, `OusChanged` for its OUs, then `KeyRotated` for key 0 and `KeyOuEpochsSet`
- `MembersChanged { thread_id, added, removed, by, member_count, rotation_due, at_ms }`. Also emitted for the initial members. `rotation_due` is the thread's flag after the change: true after `leave`, false after `remove_members`, which rotates.
- `AdminsChanged { thread_id, added, removed, by, at_ms }`. Also emitted when a removed or departing member loses the role.
- `KeyRotated { thread_id, key_version: u32, ou_epoch, by, at_ms }`
- `GatewayChanged { thread_id, term: u32, gateway: ID, previous: ID, by, started_at_ms }`
- `OusChanged { thread_id, added: vector<ID>, removed: vector<ID>, by, rotation_due, at_ms }`, for a `members-ou` thread, at creation too
- `KeyOuEpochsSet { thread_id, key_version: u32, ous: vector<ID>, epochs: vector<u64> }`, beside `KeyRotated` (whose `ou_epoch` is none for `members-ou`), and from `add_ous` for the OUs it adds

Abort codes:

| Code | Name | When |
|---|---|---|
| 0, 1 | | Retired |
| 2 | `EWrongScope` | The call is for another scope |
| 3 | `ENotAdmin` | The caller isn't an admin |
| 4 | `ENotMember` | The caller, or an address named, isn't a current member |
| 5 | `ENotGovernanceMember` | The caller isn't on the OU's board |
| 6 | `EWrongOU` | The OU passed isn't the thread's |
| 7 | `EWrongKeyVersion` | `expected_version` isn't `key_count` |
| 8 | `EBadKeyCiphertext` | The ciphertext's Seal header isn't for this package, thread and version |
| 9 | `ENoAdmin` | `create` with no admin |
| 10 | `ESameGateway` | `next` is already the home gateway |
| 11 | `ENotAnAdmin` | `remove_admins` names someone who isn't an admin |
| 12 | `ENoAccess` | `seal_approve*` refused |
| 13 | `EAdminNotMember` | An admin given to `create` isn't in `members` |
| 14 | | Retired |
| 15 | `ERemovesSelf` | `remove_members*` names the caller |
| 16 | `ELastAdmin` | `leave` or `remove_admins` would leave members, or any `members-ou` thread, with no admin |
| 17 | `ENoOu` | A `members-ou` thread would have no attached OU |
| 18 | `ETooManyOus` | More than 8 OUs attached, or more than 32 ever |
| 19 | `EDuplicateOu` | `ou_epochs_add` repeats an OU |
| 20 | `EWrongSender` | The `OuEpochs` was built by another sender |
| 21 | `EOusMismatch` | The `OuEpochs` doesn't cover exactly the attached OUs (the remaining ones, for `remove_ous`) |
| 22 | `EOuNotAttached` | `remove_ous` names an OU that isn't attached |

### version

`current(): u64`. Error codes: `EWrongVersion` is 0, `ENotUpgrade` is 1.

## Spec conformance

The package follows spec v0.5, section 6. Two choices first made here are now in the spec:

- `ThreadRegistry` has a `version`, with `migrate_registry` (6.1, 6.3).
- A creator outside `members` leaves `rotation_due` set (6.1).

The spec lists no abort codes. The tables above are the reference.
