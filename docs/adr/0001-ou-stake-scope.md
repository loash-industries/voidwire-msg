# ADR 0001: `ou-stake` threads for stake-voting Armature OUs

| | |
|---|---|
| Status | Proposed |
| Date | 2026-12-19 |
| Changes | Spec 5.4, 5.11, 6.1, 6.3, 7.2, 8.2, 8.3, 9, 14.2 and `registry.md` |
| Depends on | [Armature PR 236](https://github.com/loash-industries/armature/pull/236), read at commit `38e79f2` |

## Context

Voidwire Msg v1 scopes a thread to an Armature OU only when a board governs the OU. The `ou` and `members-ou` scopes ask Armature's `ou::is_governance_member`, which is false for every address on a stake-voting OU (spec 6.1). So a stake-voting OU can't have a thread, and nobody can create one for it. Spec 6.1 names this as the first planned new scope, and open question 10 (14.2) defers it past launch.

Three facts about Armature shape the design.

- **A stake-voting OU has no roster.** Holders lock the OU's coin in a stake and point it at a delegate. Delegates vote with the weight staked to them. Armature's docs say `is_governance_member` stays false on purpose: anyone can reach the minimum weight, and unstaking is instant.
- **Votes count a snapshot, not live weight.** `staking::power_at(delegate, epoch)` is a delegate's weight at the end of the epoch before `epoch`. Stake added today counts from tomorrow. A delegate keeps about 17 epochs of this history and prunes the rest.
- **`encrypt_epoch` never advances on a stake-voting OU.** Only board roster changes bump it, so the stale-key rule of the `ou` scope has nothing to follow.

PR 236 adds OUs as voters. An OU, board or stake-voting, can stake its treasury in another stake-voting OU through an *OU delegate*: a delegate bound to the OU, with no cap object. The delegate records an issuer type, the OU it was registered for (the principal) and the OU that may vote with it now (the voter). An OU can hand the vote to a Board SubOU and take it back. After PR 236 the staking package exposes everything this scope reads: `power_at`, `delegate_owner`, `delegate_scope`, `is_bound`, `bound_issuer` and `bound_voter`.

## Decision

Add a thread scope named `ou-stake`.

### 1. Membership

`scope_data` is the OU's ID. An address is a member when a delegate `d` in the OU's staking scope has `power_at(d, current Sui epoch)` at or above the OU's `min_vote_power`, and one of these holds:

- **Account delegate.** `d` isn't bound, and the address is `delegate_owner(d)`.
- **OU delegate.** `d` is bound, its issuer is exactly Armature's `delegation_ops::DelegationAuth`, and the address passes `ou::is_governance_member` on the OU named by `bound_voter(d)`.

Nobody else is a member:

- A holder who stakes to someone else's delegate isn't one.
- A stake-voting OU that votes directly has no board to admit. Its people get in when it assigns the vote to a Board SubOU.
- A bound delegate from any other issuer admits nobody.

The threshold is the OU's own `min_vote_power`, which the OU sets by vote (`SetStakedParams`). A separate forum threshold is left for later (see "Not decided here").

The member set is fixed for a whole Sui epoch, because `power_at` reads the end of the previous one. The exception is the OU-delegate route: a change of voter, or a change to the voting OU's board, takes effect at once.

### 2. Keys

Each key version records the Sui epoch it was created in. A key is stale once the current Sui epoch is later than that. The SDK rotates before sending under a stale key, and the gateway refuses the message with `stale_key`, as on an `ou` thread. Any current member can rotate. A thread nobody posts in doesn't rotate.

Seal's approve functions check current membership for every key version, as in the other scopes. So a new member can read the whole archive, and a member who drops out can fetch no key from Seal.

### 3. Finding and creating the thread

There's no roster to derive candidate thread IDs from, so the ID is derived from the registry and a new key, `OuStakeThreadKey { ou: ID, name: String }`. An OU has one `ou-stake` thread per name, and anyone can compute its ID from the OU's ID and the name. Any current member can create it. The creator chooses nothing about who can read, so being first gives them no power. The thread has no admins.

### 4. Naming the delegate in a message

A sender who is a member through an OU delegate names that delegate in a signed envelope extension, `via`, whose value is the delegate's ID. Gateways and readers then check one delegate instead of searching every OU delegate in the scope. An account delegate's address is derived from the sender, so its messages carry no `via`.

### 5. Thread layout and versioning

The package is still a draft, and its identifiers freeze at the end of M0. Until then we change `Thread`'s layout directly and publish the package again, instead of adding dynamic fields:

- `KeyVersion` gains `sui_epoch: Option<u64>`, set for `ou-stake` threads only.

A fresh publish gives a new package ID. Threads made under the old package stay with it.

To allow layout changes after the freeze, `Thread` becomes a thin shell around a versioned body: `Thread { id, inner: sui::versioned::Versioned }`, holding `ThreadV1` today. A later package version migrates a thread to `ThreadV2` in its `migrate` call. This is separate from the existing `version` field, which gates rules, not layout (6.3). That field moves into the body.

## Move package

New functions in `thread`, generic over the OU's coin `T`. Each takes the OU and the sender's delegate. The `_via` forms also take the voting OU.

| Function | Who | What it does |
|---|---|---|
| `create_ou_stake<T>`, `create_ou_stake_via<T>` | Member | Creates the thread at the ID derived from `OuStakeThreadKey`, with key version 0 recording the current Sui epoch |
| `rotate_key_ou_stake<T>`, `rotate_key_ou_stake_via<T>` | Member | Appends a key version recording the current Sui epoch |
| `seal_approve_ou_stake<T>`, `seal_approve_ou_stake_via<T>` | Seal key servers | Aborts unless the caller is a member and `id` names one of this thread's key versions |

Every one of them checks:

1. The thread's scope is `ou-stake` and its `scope_data` is this OU's ID.
2. The OU is stake-voting, and `T` is its staking coin. Anyone can open the same staking scope under a worthless coin, so a delegate of another coin must not count.
3. The delegate's scope is the OU's staking scope.
4. `power_at(delegate, ctx.epoch())` is at least the OU's `min_vote_power`.
5. For an account delegate: it isn't bound, and its owner is the sender.
6. For an OU delegate: its issuer is exactly `DelegationAuth`, its voter is the OU passed in, and the sender is on that OU's board. Anyone can register a bound delegate under a witness of their own that names any OU, so the issuer check is what makes the delegate Armature's.

The package now links `armature_staking` and `armature_proposals` as well as `armature`. `mocks/armature_staking` is an empty stand-in today and becomes a real interface. `mocks/armature_proposals` is new.

## Spec changes

| Section | Change |
|---|---|
| 5.4 Thread keys | The `ou-stake` stale rule. The derived ID for an OU's `ou-stake` thread, beside the nonce rule for `ou` threads |
| 5.2 Envelope, `registry.md` | The `via` extension. The `ou-stake` scope name |
| 6.1 thread | The scope's row in the scope table, its functions and checks, `OuStakeThreadKey`, `KeyVersion.sui_epoch`, the versioned body. Remove "the first planned addition" |
| 6.3 version and upgrades | Layout versioning through the versioned body. Dynamic fields remain for small additions |
| 7.2 API | `stale_key` on `ou-stake` threads. Membership is cached per Sui epoch, and per `ou_refresh_ms` for the OU-delegate route |
| 8.2 Reading | Checking a sender at a past epoch (below) |
| 8.3 Keys | The SDK fetches many key versions in one Seal request |
| 9 Security | A row for a member of an `ou-stake` thread, and the limits below |
| 14.2 Decided | Question 10 updated: stake-voting OUs are covered by `ou-stake` |
| `docs/user-experiences.md` | Remove "a staked OU can't have one yet" |

### Checking a sender at a past time (8.2)

A reader maps the message's effective time to its Sui epoch `E` and checks the sender's delegate:

1. Its weight at the end of `E - 1` was at least the OU's `min_vote_power` then.
2. For a message with `via`: the delegate's voter at that time was an OU whose board the sender was on, checked as on an `ou` thread.

The delegate object answers step 1 for about the last 15 epochs. It also answers for any earlier epoch not before its oldest kept entry. Before that, a reader needs the staking events (`Staked`, `StakeAdded`, `Redelegated`, `Unstaked`), and `BoundVoterSet` for step 2, from an indexer or archive. A message the reader can't check shows as unverified, not as from a non-member.

## Consequences

**What gets better**

- A stake-voting OU can have threads, and the boards of OUs that vote in it can read them.
- The rule uses the number Armature already counts for votes, so stake borrowed within an epoch buys no access.
- An OU's thread is found from its ID and a name alone, with no roster and no indexer.

**What it costs**

- **Access is bought, not granted.** Anyone who holds `min_vote_power` of stake across one epoch change is a member and can read the whole archive. The thread is only as private as that threshold is expensive, and `min_vote_power` is tuned for voting, so it may be low. Apps must show the threshold in plain words.
- **Losing stake takes up to an epoch to count.** A delegate that drops below the threshold stays a member until the next Sui epoch, about a day.
- **One transaction per active thread per epoch.** The first sender of each epoch rotates the key. Gateways that sponsor transactions should sponsor this one.
- **Many key versions.** A thread active every day adds about 365 a year, and each reader fetches each one from Seal once.
- **Old messages need an indexer to verify.** See 8.2 above.
- **A fresh publish.** The layout change means a new package ID on every network where the package is published.
- **One more read per thread.** With the versioned body, off-chain readers fetch the body as a dynamic field of the Thread.

## Dependencies and release order

1. Armature merges PR 236 and upgrades `armature_staking` to v2, then `armature_proposals` to v2. This must happen before `armature_staking` is made immutable.
2. Voidwire Msg publishes the package with the `ou-stake` scope, linked to those versions.
3. Gateway, then SDK, then apps.

Wanted from Armature, none of it blocking:

- A helper in `delegation_ops` that says whether a delegate is an OU's, so this package doesn't compare type names itself.
- Indexing of delegate weight per epoch, voter changes and `SetStakedParams`.

## Spike results

A localnet spike on 2026-12-19 tested the two things this ADR assumes. It published Armature's `main`, upgraded `armature_staking` and `armature_proposals` to PR 236 (`38e79f2`), and published a test package holding the two approve functions with the six checks above, minus the thread checks. Each case ran as a simulated transaction, which is how a Seal key server evaluates an approve function. All 12 passed.

| Case | Result |
|---|---|
| Owner of an account delegate | Approved |
| Board member of the OU that holds an OU delegate's vote | Approved |
| Stake added in the current epoch | Refused, then approved from the next epoch |
| Someone else's delegate | Refused |
| OU delegate, sender not on the voting OU's board | Refused |
| OU delegate passed as an account delegate, and the reverse | Refused |
| OU delegate with the wrong voting OU | Refused |
| Delegate of a worthless coin in the same staking scope | Refused |
| Look-alike OU delegate from another issuer, naming a real OU | Refused |
| A board OU passed as the thread's OU | Refused |

What this settles:

- **The staking package needs no further read function.** The test package compiled and ran against staking v2 as PR 236 has it. An off-chain reader gets a delegate's owner, live weight and per-epoch history from the object alone.
- **An approve function can take a coin type parameter and read the epoch.** The simulated calls did both. Seal's key server source (`valid_ptb.rs`) limits an approve transaction to Move calls to `seal_approve*` functions of one package with input-only arguments, and says nothing about type arguments.

What it doesn't settle: no Seal key server ran, because there's none on localnet. The first testnet build should fetch a key through a real one.

## Not decided here

- **A forum threshold separate from `min_vote_power`.** It needs an OU proposal type and a handler. `scope_data` can carry it in a later version of the scope.
- **OU migration.** A successor OU keeps its predecessor's staking scope but has a new ID, so the thread doesn't follow it. The spec doesn't cover migration for `ou` threads either.
- **Stake-voting OUs that vote directly in another OU.** Admitting their delegates would need a second hop through their own staking scope.
