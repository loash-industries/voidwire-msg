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
  tests/          unit tests (179)
  mocks/walrus/   localnet stand-in for walrus::blob, same Blob layout
  mocks/armature/ Armature's ou and governance interface: a mock on localnet, the real package on testnet
  mocks/armature_staking/   Armature's delegates and stake totals: a mock on localnet, the real package on testnet
  mocks/armature_proposals/ Armature's delegation_ops::is_ou_delegate: a mock on localnet, not linked on testnet yet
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
| `localnet` | `mocks/walrus`, published as its own package | `mocks/armature_staking`, `mocks/armature` and `mocks/armature_proposals`, each published as its own package | `sui client test-publish` in `scripts/publish-localnet.sh` |
| `testnet` | `MystenLabs/walrus` `testnet-contracts/walrus` | Real package `0x32b1f98d…9a32` (Armature's `live` package, which holds the orgs), through `mocks/armature/Published.toml` | `scripts/publish-testnet.sh`, then `scripts/upgrade-testnet.sh` |
| `mainnet` | `MystenLabs/walrus` `mainnet-contracts/walrus` | Not set up. Armature isn't on mainnet yet | |

Real Walrus can't certify a blob on localnet without a storage committee. So on localnet, `walrus::blob::new_certified(blob_id: u256, size: u64, end_epoch: u32, ctx): Blob` stands in for register, upload and certify. The mock's `Blob` and `Storage` have the real field layout.

`voidwire_msg` uses these things from Armature:

- `armature`: `ou::OU`, `ou::is_governance_member`, `ou::encrypt_epoch` and `ou::governance`, and for `ou-stake` threads the staked accessors of `governance::GovernanceConfig` (`is_staked`, `staked_coin`, `staked_scope`, `min_vote_power`, `min_propose_bps`).
- `armature_staking`, for `ou-stake` threads: `Delegate<T>`, `TotalStake<T>`, `power_at`, `total_at`, and the accessors `delegate_scope`, `delegate_owner`, `total_scope`, `is_bound` and `bound_voter`.
- `armature_proposals`, for `ou-stake` threads: `delegation_ops::is_ou_delegate`.

Each mock declares them with the real signatures, as of Armature PR 236 (commit `6b40f7c`). The mocks' sources don't match Armature's bytecode, so the testnet publish skips dependency verification. On testnet, `mocks/armature/Published.toml` and `mocks/armature_staking/Published.toml` point at the real packages. Real Armature links `armature_staking` (`0xdaadaa80…8ed7`), so anything that links Armature must have it in its graph too, or the publish fails with `InvalidLinkage`.

**The `ou-stake` scope can't be published to testnet yet.** Testnet's `armature_staking` is still v1, which has no bound delegates. `delegation_ops` ships in the `armature_proposals` upgrade that contains PR 236, so `mocks/armature_proposals` has no `Published.toml` yet. `sui move build -e testnet` compiles, but a publish can't link until Armature releases those upgrades. Then `mocks/armature_staking/Published.toml` takes the new `published-at`, and `mocks/armature_proposals` gets a `Published.toml` from Armature's own (`live` environment, original ID `0xab440115…735b`).

The mocks' types have the real layouts, so off-chain readers work the same on localnet:

- `governance::GovernanceConfig` is an enum, `Board { members, member_count, roster_version }` or `Staked { coin, scope, min_quorum, min_vote_power, min_propose_bps, executors }`, and `OU` ends with `min_version`.
- `staking::Delegate<T> { id, scope, owner, power, history }` and `TotalStake<T> { id, scope, power, history }` live at IDs derived from the shared `StakingRegistry`. Bound delegates carry a `Binding { issuer, principal, voter }` dynamic field. `power_at`, `total_at`, `register_delegate`, `register_bound_delegate`, `set_bound_voter` and `init_scope` are the real logic.

A new board's members join at roster version 0, as in Armature. These stand in for Armature's governance and staking:

- `ou::mock_create(board)`, `mock_add_member`, `mock_remove_member` and `mock_bump_epoch`. A removal advances `encrypt_epoch`.
- `ou::mock_create_staked` and `mock_create_staked_for<T>(min_vote_power, min_propose_bps)`, whose scope is the OU's own ID, and `mock_set_staked_params`. Nobody is on a staked OU's board.
- `staking::mock_stake`, `mock_unstake` and `mock_redelegate`, which move power without coins. `mock_redelegate` leaves the total alone, as Armature's account `redelegate` does.
- `delegation_ops::mock_register_ou_delegate` and `mock_assign_voter`, for the proposal handlers that alone can make Armature's `DelegationAuth` witness.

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

1. Publishes the mocks and `voidwire_msg`.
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
- making a mock stake-voting OU with an account delegate and an OU delegate, and waiting one Sui epoch (a minute on localnet) for their stake to count;
- creating an `ou-stake` thread at the ID derived from its name, with the `StakeMember` built in the same PTB, dry-running `seal_approve_ou_stake` and `seal_approve_ou_stake_via`, and rotating;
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
| `armature_staking_package_id`, `armature_proposals_package_id` | The mocks' IDs | The original IDs in `mocks/armature_staking/Published.toml` and `mocks/armature_proposals/Published.toml`, `0xdaadaa80…8ed7` and `0xab440115…735b`. Absent until the `ou-stake` publish |
| `staking_registry_id` | The staking mock's shared `StakingRegistry`, the parent of every delegate's and total's ID | The `live` `StakingRegistry`, `0xfadf4c08…1a34`. Absent until the `ou-stake` publish |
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

There are four scopes:

- `members` threads are read by listed addresses.
- `ou` threads are read by one OU's board.
- `members-ou` threads are read by both: listed addresses and the boards of up to 8 attached OUs. `members-ou` was built as a compatible upgrade, so its state lives in dynamic fields (see Layouts).
- `ou-stake` threads are read by the delegates of a stake-voting OU whose weight reaches the thread's threshold (ADR 0001). That's the owner of an account delegate, or anyone on the board of the OU an OU delegate votes for. Stakers who only delegate get no access. There are no admins or members: the stake decides.

`ou-stake` threads, and `ou` threads made with `create_ou_named`, are found by name instead of a nonce. Their ID is derived from `ScopedThreadKey { scope, scope_data, name }`, so a reader who knows the OU and the name finds the thread in one read. `derive_scoped_thread_id(registry, scope, scope_data, name)` computes it on chain, and `scripts/derive_thread_id.py ou-stake …` and `ou-named …` off chain.

An `ou-stake` thread's `scope_data` is `ou_stake_scope_data(ou, min_power)`: the OU's 32 bytes, then `u64_le(min_power)`. Its threshold is the higher of the OU's `min_vote_power` and `min_power`, read when each call runs. So `min_power` 0 follows the OU, and another `min_power` gives another thread under the same name. A delegate's weight is `staking::power_at(delegate, ctx.epoch())`, its weight at the end of the previous Sui epoch, so stake added today counts from tomorrow.

Every `ou-stake` call takes a `StakeMember`, which the sender builds in the same PTB with `stake_member<T>(ou, delegate)` for an account delegate or `stake_member_via<T>(ou, delegate, voting_ou)` for an OU delegate. `T` is the OU's staking coin. It has `drop` only, so it can't outlive the transaction.

| Function | Caller | Notes |
|---|---|---|
| `create(registry, nonce, admins, members, encrypted_key, gateway, clock, ctx): ID` | Anyone | A `members` thread with key 0 and term 0 at `gateway`. Needs at least one admin, and every admin in `members`. Duplicates are ignored. The creator is a member only if listed; if not, the thread starts with `rotation_due` set, since the creator knows key 0 |
| `create_ou(registry, nonce, ou, encrypted_key, gateway, clock, ctx): ID` | OU governance member | An `ou` thread with no admins or members. Key 0 records the OU's `encrypt_epoch` |
| `create_ou_named(registry, name, ou, encrypted_key, gateway, clock, ctx): ID` | OU governance member | As `create_ou`, found by `name`. `EBadName` unless `name` is a name. A name works once per OU |
| `stake_member<T>(ou, delegate, ctx): StakeMember` | Owner of an account delegate | `ENotStaked`, `EWrongCoin`, `EWrongStakeScope`, or `ENotOwnDelegate` if the delegate is bound or someone else's |
| `stake_member_via<T>(ou, delegate, voting_ou, ctx): StakeMember` | On `voting_ou`'s board | The same first three, then `ENotOuDelegate` unless Armature's `delegation_ops` registered the delegate, `EWrongVoter` unless `voting_ou` is its voter, and `ENotGovernanceMember` |
| `create_ou_stake<T>(registry, member, total, name, min_power, encrypted_key, gateway, clock, ctx): ID` | Account delegate at proposer weight | An `ou-stake` thread with no admins or members. `total` is the scope's `TotalStake<T>`. Needs the threshold, and at least `min_propose_bps` of `total_at` for this epoch. A name works once per OU and `min_power`. Key 0 records the Sui epoch and threshold |
| `rotate_key_ou_stake(thread, member, expected_version, new_encrypted_key, clock, ctx)` | Member at the threshold | Records the Sui epoch and threshold. Rate-limited: once per address per Sui epoch and threshold, and 8 times per delegate. A new threshold resets both. Creating doesn't count |
| `set_gateway_ou_stake<T>(thread, member, total, next, clock, ctx)` | Account delegate at proposer weight | As `create_ou_stake`'s check |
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
| `seal_approve_ou_stake<T>(id, thread, ou, delegate, ctx)` | Seal key servers | `entry`. `ou-stake` scope. `stake_member`'s checks, then `ENoAccess` unless `ou` is the thread's, the weight reaches the threshold and `id` names an existing key version |
| `seal_approve_ou_stake_via<T>(id, thread, ou, delegate, voting_ou, ctx)` | Seal key servers | `entry`. The same through `stake_member_via` |

Each nonce works once per creator, for every nonce-based `create*` together, and each name once per scope and `scope_data`. A reused one aborts in `sui::derived_object` with `EObjectAlreadyExists`.

The package doesn't decide when an `ou-stake` key is stale. The SDK and the gateway do, off chain, from the Thread, the OU and the scope's `TotalStake` (ADR 0001): a key is stale if the scope's stake changed in or after its Sui epoch, if the threshold changed, or once it's 7 epochs old, each with 5 minutes' grace. Any key that isn't stale is valid, not only the latest.

Every call that adds a key, the `create*` calls included, aborts unless `expected_version` equals `key_count`, so of two racing rotations the second aborts. It also aborts unless the ciphertext starts with the Seal `EncryptedObject` header for this thread and version. That's 70 bytes in BCS: `0x00` (version), the package's original ID (32 bytes), `0x24` (the identity's length, 36), then `thread_id ‖ u32_le(version)`. At least one byte must follow. Either Seal DEM, AES-GCM or HMAC-CTR, passes.

View functions:

- `derive_thread_id(registry, creator, nonce): ID`, `derive_scoped_thread_id(registry, scope, scope_data, name): ID`, `ou_stake_scope_data(ou, min_power)`, and `key_id(thread_id, key_version): vector<u8>`, the Seal identity.
- Members: `is_member(addr)`, `was_member_at(addr, at_ms)` and `member_periods(addr)`, with `period_added_at_ms` and `period_removed_at_ms` on each period. Also `member_added_by(addr)` and `member_count`.
- Admins and scope: `is_admin(addr)`, `admins`, `scope`, `scope_data`.
- Keys: `key_count`, `rotation_due`, `key(v)`, which returns `(encrypted_key, created_at_ms, created_by, ou_epoch)`, and `key_stamp(v)`, which returns `(sui_epoch, min_power)`. `min_power` is the threshold at the time, on `ou-stake` threads only.
- `ou-stake`: `ou_stake_scope()`, which returns `(ou, min_power)`, `ou_stake_threshold(ou)`, and `may_rotate(member)`, which says whether the rate limit allows a rotation now. On a `StakeMember`: `stake_member_ou`, `stake_member_delegate`, `stake_member_is_account` and `stake_member_weight`.
- Gateways: `term`, `home_gateway`, `gateway_at(term)`.
- `members-ou`: `attached_ous`, `is_ou_attached(ou_id)`, `ou_periods(ou_id)`, and `key_ou_epochs(v)`, which returns `(ous, epochs)`. Empty for other scopes.
- Thread: `creator`, `created_at_ms`, `version`.

Layouts (spec 6.1):

```
ThreadRegistry { id, version }
ThreadKey { creator: address, nonce: u64 }
ScopedThreadKey { scope: String, scope_data: vector<u8>, name: String }
OuStakeScope { ou: ID, min_power: u64 }    an ou-stake thread's scope_data, in BCS
Thread { id, version, creator, scope: String, scope_data, admins: VecSet<address>,
  members: Table<address, MemberInfo { periods: vector<MemberPeriod { added_at_ms, removed_at_ms: Option<u64> }>, added_by }>,
  member_count,
  keys: Table<u32, KeyVersion { encrypted_key, created_at_ms, created_by, ou_epoch: Option<u64>,
    sui_epoch: u64, min_power: Option<u64> }>,
  key_count: u32 (at least 1), rotation_due: bool,
  gateways: vector<GatewayTerm { gateway: ID, started_at_ms }>, created_at_ms }
```

A `members-ou` thread also has two dynamic fields on its own `id`, each named by a `std::string::String`:

```
"thread.ous": VecMap<ID, OuAttachment { periods: vector<MemberPeriod>, added_by }>
"thread.key-ou-epochs": Table<u32, VecMap<ID, u64>>    key version → OU → encrypt_epoch
```

OU entries are never deleted; an OU is attached while its last period is open. A key is stale if `rotation_due` is set, or an attached OU's `encrypt_epoch` is above the one recorded for the key, or none is recorded.

An `ou-stake` thread has the rate limit's state in one more:

```
"thread.rotations": Rotations { by_address: Table<address, RotationMark>, by_delegate: Table<ID, RotationMark> }
RotationMark { sui_epoch, threshold, count }    the last rotation's epoch and threshold, and how many at them
```

`sui_epoch` and `min_power` on `KeyVersion` and `KeyRotated` came with the `ou-stake` publish, which leaves `Thread` as it was. So a reader that supports older packages tells the two `KeyVersion` layouts apart by length: the newer one only appends fields.

Types an upgrade adds are defined at the ID of the package version that added them, not the original ID. The current testnet and localnet packages were published with `members-ou` already in them, so all their types, `OuAttachment`, `OuEpochs`, `OuEpoch`, `OusChanged` and `KeyOuEpochsSet` included, are `<original ID>::thread::…`. After a later upgrade, the types it adds are `<that version's ID>::thread::…` while the older ones keep the original ID, so filter events by the right one.

`members` and `keys` serialize as `{ id, size }`. Read an entry as a dynamic field of that `id`, with name type `address` or `u32`. Member entries are never deleted, and `size` counts everyone who has ever been a member, while `member_count` counts current members. A member was in the thread at time `t` if some period has `added_at_ms <= t` and either no `removed_at_ms` or one after `t`.

Events:

- `ThreadCreated { thread_id, creator, scope, scope_data, admins, gateway, created_at_ms }`, then `MembersChanged` for the first members of a `members` or `members-ou` thread, `OusChanged` for its OUs, then `KeyRotated` for key 0 and `KeyOuEpochsSet`
- `MembersChanged { thread_id, added, removed, by, member_count, rotation_due, at_ms }`. Also emitted for the initial members. `rotation_due` is the thread's flag after the change: true after `leave`, false after `remove_members`, which rotates.
- `AdminsChanged { thread_id, added, removed, by, at_ms }`. Also emitted when a removed or departing member loses the role.
- `KeyRotated { thread_id, key_version: u32, ou_epoch, by, at_ms, sui_epoch, min_power: Option<u64> }`, the last two as on the `KeyVersion`, so a follower of events can apply the `ou-stake` stale rules without reading the key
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
| 23 | `EBadName` | A thread name isn't `[a-z0-9][a-z0-9._-]*`, 1 to 64 bytes |
| 24 | `ENotStaked` | The OU isn't stake-voting |
| 25 | `EWrongCoin` | The delegate's or total's coin isn't the OU's staking coin |
| 26 | `EWrongStakeScope` | The delegate's or total's staking scope isn't the OU's |
| 27 | `ENotOwnDelegate` | `stake_member`: the delegate is bound, or isn't the sender's |
| 28 | `ENotOuDelegate` | `stake_member_via`: Armature's `delegation_ops` didn't register the delegate |
| 29 | `EWrongVoter` | `stake_member_via`: `voting_ou` isn't the delegate's voter |
| 30 | `EBelowThreshold` | The delegate's weight is below the thread's threshold |
| 31 | `ENotAccountDelegate` | Creating or moving an `ou-stake` thread through an OU delegate |
| 32 | `EBelowProposerWeight` | The delegate's weight is below `min_propose_bps` of the scope's total |
| 33 | `ERotationLimit` | The sender already rotated at this Sui epoch and threshold, or the members through their delegate did 8 times |

### version

`current(): u64`. Error codes: `EWrongVersion` is 0, `ENotUpgrade` is 1.

## Spec conformance

The package follows spec v0.5, section 6. Two choices first made here are now in the spec:

- `ThreadRegistry` has a `version`, with `migrate_registry` (6.1, 6.3).
- A creator outside `members` leaves `rotation_due` set (6.1).

The `ou-stake` scope and threads found by name follow [ADR 0001](../docs/adr/0001-ou-stake-scope.md), which the spec doesn't cover yet.

The spec lists no abort codes. The tables above are the reference.
