# ADR 0001: `ou-stake` threads for stake-voting Armature OUs

| | |
|---|---|
| Status | Accepted, 2026-12-20 |
| Date | 2026-12-19 |
| Changes | Spec 5.2, 5.4, 5.7, 5.11, 5.12, 6.1, 7.2, 7.4, 7.7, 7.9, 8.2, 8.3, 9, 11, 12, 14.2, Appendix B, `registry.md` and `docs/user-experiences.md` |
| Depends on | [Armature PR 236](https://github.com/loash-industries/armature/pull/236), read at commit `38e79f2`, and a further change to `armature_staking` that isn't proposed yet (see "Dependencies and release order") |
| Related | [ADR 0003](0003-versioned-thread-body.md), the versioned thread body, which was split out of this one |

## Context

Voidwire Msg v1 scopes a thread to an Armature OU only when a board governs the OU. The `ou` and `members-ou` scopes ask Armature's `ou::is_governance_member`, which is false for every address on a stake-voting OU (spec 6.1). So a stake-voting OU can't have a thread, and nobody can create one for it. Spec 6.1 names this as the first planned new scope, and open question 10 (14.2) defers it past launch.

Four facts about Armature shape the design.

- **A stake-voting OU has no roster.** Holders lock the OU's coin in a stake and point it at a delegate. Delegates vote with the weight staked to them. Armature's docs say `is_governance_member` stays false on purpose: anyone can reach the minimum weight, and unstaking is instant.
- **Votes count a snapshot, not live weight.** `staking::power_at(delegate, epoch)` is a delegate's weight at the end of the epoch before `epoch`. Stake added today counts from tomorrow. A delegate keeps about 17 epochs of this history and prunes the rest.
- **`encrypt_epoch` never advances on a stake-voting OU.** Only board roster changes bump it, so the stale-key rule of the `ou` scope has nothing to follow.
- **A scope records when its stake changed, but not when it moved.** Every stake, top-up and unstake writes the current Sui epoch into the history of the scope's `TotalStake`. Redelegation moves weight between two delegates without touching the `TotalStake`, so it leaves no trace there.

PR 236 adds OUs as voters. An OU, board or stake-voting, can stake its treasury in another stake-voting OU through an *OU delegate*: a delegate bound to the OU, with no cap object. The delegate records an issuer type, the OU it was registered for (the principal) and the OU that may vote with it now (the voter). An OU can hand the vote to a Board SubOU and take it back. After PR 236 the staking package exposes everything this scope reads: `power_at`, `total_at`, `delegate_owner`, `delegate_scope`, `is_bound`, `bound_issuer` and `bound_voter`.

## Decision

Add a thread scope named `ou-stake`.

### 1. Membership

`scope_data` is BCS of `OuStakeScope { ou: ID, min_power: u64 }`. The thread's threshold is the higher of the OU's `min_vote_power` and the thread's `min_power`.

An address is a member when a delegate `d` in the OU's staking scope has `power_at(d, current Sui epoch)` at or above the threshold, and one of these holds:

- **Account delegate.** `d` isn't bound, and the address is `delegate_owner(d)`.
- **OU delegate.** `d` is bound, its issuer is exactly Armature's `delegation_ops::DelegationAuth`, and the address passes `ou::is_governance_member` on the OU named by `bound_voter(d)`.

Nobody else is a member:

- A holder who stakes to someone else's delegate isn't one.
- A stake-voting OU that votes directly has no board to admit. Its people get in when it assigns the vote to a Board SubOU.
- A bound delegate from any other issuer admits nobody.

The OU sets `min_vote_power` by vote (`SetStakedParams`). It's tuned for voting, and Armature allows it to be as low as one unit. `min_power` lets a thread ask for more:

- It's part of the thread's ID (Decision 3), so whoever creates the thread doesn't choose it. A thread at another `min_power` is another thread.
- A `min_power` of 0 means the OU's own threshold.
- Which `min_power` an OU's community uses is a convention between its apps, like the thread's name. A threshold the OU sets by vote is left for later (see "Not decided here").

The member set is fixed for a whole Sui epoch, because `power_at` reads the end of the previous one. Two things take effect at once:

- On the OU-delegate route, a change of voter, or a change to the voting OU's board.
- A change to the OU's `min_vote_power`, when it's above the thread's `min_power`.

### 2. Keys

A rotation makes a new data key. It doesn't touch stored messages, which stay readable under the key versions they were sent with. It exists so that someone who has dropped out, and kept a copy of the old key, can't read what's sent afterwards.

So a thread rotates only when someone may have dropped out. Each key version records the Sui epoch it was created in and the thread's threshold at that time. A key is stale when any of these holds:

- **Stake changed.** The scope's `TotalStake` has a history entry for a Sui epoch that is the key's epoch or later, and earlier than the current one. A change in epoch `D` alters the member set from `D + 1`, so a key made in `D` or before is stale from `D + 1`. During `D` itself nobody has dropped out yet, and the key stays good.
- **The threshold changed.** The thread's threshold differs from the one the key records. This applies when the threshold changes, not at the next epoch.
- **Age.** The current Sui epoch is more than 7 later than the key's.

The SDK and the gateway check these from three objects: the Thread, the OU and the scope's `TotalStake`, whose ID is derived from the staking registry, the coin and the scope. No indexer is needed. The package doesn't enforce staleness, as on an `ou` thread: the SDK rotates before sending under a stale key, and the gateway refuses the message with `stale_key`. Any current member can rotate. A thread nobody posts in doesn't rotate.

**Any key that isn't stale is valid.** On other scopes a gateway accepts only the latest key version. Here it accepts any key version that isn't stale, and the SDK sends under the newest one it can decrypt. Membership is open, nobody can remove a member, and the package can't tell whether a stored key decrypts. If only the latest key counted, one member could lock everyone out by storing junk keys. This way a junk key costs honest senders at most one more rotation each time the keys go stale.

**The package limits rotations.** On one thread, an address rotates at most once per Sui epoch and threshold, and the addresses that are members through one delegate rotate at most 8 times between them. The thread keeps the counts in a dynamic field, `thread.rotations`. Creating the thread doesn't count.

- Without a limit, a member who pays their own gas could add key versions without end. Key versions are never deleted, the SDK tries each newer one, and a reader of the archive fetches every one from Seal. So a few SUI of junk keys would raise every reader's Seal load for good. A gateway's quotas don't stop this, since they cover only the rotations it sponsors.
- The limit never blocks an honest member. Within one Sui epoch a key goes stale only when the threshold changes, and a new threshold gives every address and delegate a new allowance.
- The limit per delegate is for OU delegates, where one stake admits a whole board. A board member who stores a junk key uses one of the 8, and the rest of the board can still rotate. Eight board members acting together can use up their delegate's allowance for the epoch. Members through other delegates can still rotate.

**A stale key is accepted for 5 more minutes.** Every thread of an OU goes stale at the same epoch change. Without the grace, each would stop until someone's rotation landed. With it, the SDK rotates in the background and keeps sending.

- The grace applies to all three rules.
- For the stake and age rules it runs from the start of the Sui epoch in which the key became stale.
- For the threshold rule it runs from the transaction that changed `min_vote_power`, which a gateway takes from the `StakedParamsUpdated` event. A gateway that doesn't follow the event counts from when it first read the new value, at most `ou_refresh_ms` later.
- A message sent in those 5 minutes is under a key that someone who has just dropped out may hold. That is the price of not stopping every thread at each epoch change.

The stake rule is coarse. It can't tell a member who dropped out from a holder who added stake, so any stake, top-up or unstake in the scope makes every active thread of the OU rotate once, from the next epoch. In an OU whose stake changes every day, an active thread rotates every day. In an OU whose stake is quiet, it rotates every 7 epochs.

The age limit covers what the other two rules can't see:

- a redelegation, until Armature records it (see "Dependencies and release order")
- a change of voter on an OU delegate, until Armature records it
- a member removed from the board of a voting OU. Armature advances that OU's `encrypt_epoch` when it happens, but this scope doesn't follow it yet (see "Not decided here")
- a threshold that was changed and changed back with no rotation in between

In each of these, someone who dropped out can read new messages for up to 7 epochs, under a key they kept. Seven is a first choice. A lower number shortens that and costs more rotations, and 1 gives a rotation every epoch.

Seal's approve functions check current membership for every key version, as in the other scopes. So a new member can read the whole archive, and a member who drops out can fetch no key from Seal.

### 3. Finding and creating the thread

There's no roster to derive candidate thread IDs from, so the ID is derived from the registry and a new key, `ScopedThreadKey { scope: String, scope_data: vector<u8>, name: String }`. For an `ou-stake` thread `scope_data` holds the OU and `min_power`, so an OU has one thread per name and `min_power`, and anyone can compute its ID.

- `name` is a name as spec 5 defines one: `[a-z0-9][a-z0-9._-]*`, at most 64 bytes. Creation aborts on anything else.
- Only a member who could move the thread can create it: the owner of an account delegate at proposer weight (Decision 4).
  - The creator chooses the first home gateway, and nothing on chain checks that the gateway exists (spec 5.12). The ID has no creator in it, so the first thread made under a name is the only one there will ever be.
  - If any member could create, anyone who held the threshold across one epoch change could make every likely name at a gateway nobody runs. Where no delegate reaches the proposer bar, those names would be lost for good.
  - If no delegate reaches the bar, the OU has no threads, just as it can't receive a proposal.
- The creator chooses the first key and the first home gateway, and nothing about who can read. A junk first key is replaced by a rotation, and a bad gateway by a move (Decision 4).
- The thread has no admins.

`ou` threads that are found by name use the same key. A board member creates one with `create_ou_named`, at the ID derived from `ScopedThreadKey { "ou", ou_id, name }`. That replaces the nonce rule in spec 5.4, under which a reader derives a candidate ID for every current and former board member and takes the oldest. `create_ou` with a nonce stays, for `ou` threads that aren't found by name.

### 4. Moving the thread

The spec leaves moving a thread to its admins (5.12), and an `ou-stake` thread has none. The owner of an account delegate may move it when the delegate's weight is at least `min_propose_bps` of the scope's total, read as `power_at` and `total_at` for the current epoch. This is proposer weight.

- That's part of the bar Armature sets for making a proposal, and the OU sets it by vote.
- Any lower bar would let whoever bought the threshold take the thread to a gateway of their own.
- If no account delegate reaches the bar, the thread can't move, just as the OU can't receive a proposal.
- A member through an OU delegate can't move the thread, whatever the delegate's weight. Armature uses a bound delegate's weight only through `CastDelegateVote`, a proposal the voting OU's board has to pass. Letting one board member act on that weight alone would set a lower bar than Armature does. The same holds for creating the thread (Decision 3).

Moving a thread by an OU proposal is left for later. That would also let an OU delegate's weight count, through a vote of its board.

### 5. Naming the route in a message

A sender who is a member through an OU delegate names the route in a signed envelope extension, `via`. Its value is BCS of `Vec<Hop>`, where `Hop { type: String, id: Vec<u8> }`. Today it holds one hop of type `delegate`, whose `id` is the delegate's ID. Gateways and readers then check one delegate instead of searching every OU delegate in the scope.

- It's a list of typed hops, following the spec's rule that a kind is always a name with its bytes (5). A later route, such as the second hop under "Not decided here", adds a hop or a hop type, not a new extension.
- It's `critical`. A reader who can't follow the route can't check the sender.
- A message with `via` is checked through that route only. A message without one is checked through the sender's account delegate only, whose address is derived from the sender. So every reader reaches the same answer.

### 6. Thread layout

The package is still a draft, and its identifiers freeze at the end of M0. Until then we change layouts directly and publish the package again, instead of adding dynamic fields:

- `KeyVersion` gains `sui_epoch: u64`, set on every key version in every scope, and `min_power: Option<u64>`, the thread's threshold, set on `ou-stake` threads.
- `KeyRotated` gains the same two fields, so a gateway that follows events applies the stale rules without reading the key.
- An `ou-stake` thread has a dynamic field `thread.rotations`, named in the registry as the `members-ou` fields are. It holds, for each address and each delegate that has rotated the thread, the Sui epoch and threshold of its latest rotation, and for a delegate how many rotations it has made at that epoch and threshold.

A fresh publish gives a new package ID. Threads made under the old package stay with it.

An earlier draft of this ADR also made `Thread` a shell around a versioned body. That's now [ADR 0003](0003-versioned-thread-body.md). This scope doesn't need it. If 0003 is accepted, it goes in the same fresh publish as this scope, so the package is published once.

## Move package

Membership is proved once per transaction. A builder checks the sender against the OU and their delegate, and returns a `StakeMember`. The function that acts takes it. `StakeMember` has `drop` only, as `OuEpochs` does, so only this module makes one and it can't outlive the transaction. A later route into the scope adds one builder and one approve function, and nothing else.

| Function | Who | What it does |
|---|---|---|
| `stake_member<T>(ou, delegate)`, `stake_member_via<T>(ou, delegate, voting_ou)` | Anyone | Runs checks 2 to 6 below and returns a `StakeMember`. It records the OU, its staking scope and coin, its `min_vote_power` and `min_propose_bps`, the sender, the delegate, whether it's an account delegate or an OU delegate, and its weight |
| `create_ou_stake<T>(registry, member, total, name, min_power, encrypted_key, gateway, clock)` | Owner of an account delegate at proposer weight | Creates the thread at the ID derived from `ScopedThreadKey`, with key version 0 recording the current Sui epoch and the thread's threshold. Aborts on a bad `name`, and under the same conditions as `set_gateway_ou_stake` |
| `rotate_key_ou_stake(thread, member, expected_version, new_encrypted_key, clock)` | Member | Appends a key version recording the current Sui epoch and the thread's threshold. Aborts if the sender has already rotated this thread in this Sui epoch at this threshold, or if members through the same delegate have done so 8 times |
| `set_gateway_ou_stake<T>(thread, member, total, next, clock)` | Owner of an account delegate at proposer weight | Appends a term at `next`. Aborts unless the member came through an account delegate, `total` is the scope's `TotalStake` for the OU's coin, and the member's weight is at least `min_propose_bps` of `total_at` |
| `seal_approve_ou_stake<T>(id, thread, ou, delegate)`, `seal_approve_ou_stake_via<T>(id, thread, ou, delegate, voting_ou)` | Seal key servers | Aborts unless the caller is a member and `id` names one of this thread's key versions |
| `create_ou_named(registry, name, ou, encrypted_key, gateway, clock)` | OU governance member | As `create_ou`, at the ID derived from `ScopedThreadKey` |

The approve functions can't take a `StakeMember`. A Seal key server accepts only calls to `seal_approve*` functions whose arguments are all transaction inputs, so each approve function runs the checks itself.

The checks:

1. The thread's scope is `ou-stake` and its `scope_data` names this OU. A builder doesn't see the thread, so the function that acts compares the thread's OU with the one in the `StakeMember`.
2. The OU is stake-voting, and `T` is its staking coin, compared as `type_name::with_defining_ids<T>()`, the way Armature's `staked_voting` does. Anyone can open the same staking scope under a worthless coin, so a delegate of another coin must not count.
3. The delegate's scope is the OU's staking scope.
4. `power_at(delegate, ctx.epoch())` is at least the thread's threshold. A builder records the weight, and the function that acts compares it.
5. For an account delegate: it isn't bound, and its owner is the sender.
6. For an OU delegate: its issuer is exactly `DelegationAuth`, its voter is the OU passed in, and the sender is on that OU's board. Anyone can register a bound delegate under a witness of their own that names any OU, so the issuer check is what makes the delegate Armature's.

Only `create_ou_stake` and `set_gateway_ou_stake` read the `TotalStake`. None of them checks whether a key is stale. The SDK and the gateway do that off chain (Decision 2).

The package now links `armature_staking` and `armature_proposals` as well as `armature`. `mocks/armature_staking` is an empty stand-in today and becomes a real interface. `mocks/armature_proposals` is new.

## Spec changes

| Section | Change |
|---|---|
| 5.2 Envelope, `registry.md` | The `via` extension and its hop type `delegate`. The `ou-stake` scope name |
| 5.4 Thread keys | The three `ou-stake` stale rules: stake changed, threshold changed, age. Any key that isn't stale is valid on an `ou-stake` thread. The on-chain rotation limit. The ID derived from `ScopedThreadKey` for `ou-stake` threads and named `ou` threads, in place of the nonce rule |
| 5.7 Relevance filter | An `ou-stake` message adds the thread, the sender and the OU, as an `ou` message does |
| 5.11 Rebuilding a thread | Membership on an `ou-stake` thread needs staking events once the sender's delegate no longer holds the epoch |
| 5.12 Home gateways and terms | Who creates and who moves an `ou-stake` thread (Decisions 3 and 4) |
| 6.1 thread | The scope's row in the scope table, the builders, functions and checks, `ScopedThreadKey`, `create_ou_named`, the new `KeyVersion` and `KeyRotated` fields, the `thread.rotations` dynamic field. Remove "the first planned addition" |
| 7.2 API | `stale_key` on `ou-stake` threads under the three rules, for any key that isn't stale, with the 5-minute grace and where it starts for each rule. The gateway reads each scope's `TotalStake` once per Sui epoch, since its entries for past epochs are never rewritten. Membership is cached per Sui epoch, and per `ou_refresh_ms` for the OU-delegate route and the OU's `min_vote_power`. On an `ou-stake` thread the per-address burst limit comes before the membership read, and "not a member" through an account delegate is cached for the epoch. `ou-stake` in `/v1/info` `scopes`, and the per-thread rate limit |
| 7.4 Treasury and sponsorship, 7.7 Abuse controls | A gateway sponsors one rotation per thread and key version, within a rotation quota per address and per thread. A per-thread message rate limit, with a default |
| 7.9 Reference implementation | Config for the staking and proposals package IDs, which enable the scope |
| 8.2 Reading | Checking a sender at a past epoch (below) |
| 8.3 Keys | The SDK fetches many key versions in one Seal request, within Seal's limits |
| 9 Security | A row for a member of an `ou-stake` thread, and the limits below, the 5-minute grace among them |
| 11 Cost model | The rotation cost of an `ou-stake` thread |
| 12 Testing | Move unit tests for the scope, and an end-to-end test of the stale rules across an epoch change |
| 14.2 Decided | Question 10 updated: stake-voting OUs are covered by `ou-stake` |
| Appendix B, `registry.md` | The `ou-thread` domain separator goes, with the nonce rule. The dynamic field name `thread.rotations` |
| `docs/user-experiences.md` | Remove "a staked OU can't have one yet" |

### Checking a sender at a past time (8.2)

A reader maps the message's effective time to its Sui epoch `E` and checks the sender's delegate:

1. Its weight at the end of `E - 1` was at least the threshold recorded on the key version the message was sent under. The Thread object holds that, so the threshold needs no events.
2. For a message with `via`: the delegate's voter at that time was an OU whose board the sender was on, checked as on an `ou` thread.

The delegate object answers step 1 for about the last 15 epochs. It also answers for any earlier epoch not before its oldest kept entry. Before that, a reader needs the staking events (`Staked`, `StakeAdded`, `Redelegated`, `Unstaked`), and `BoundVoterSet` for step 2, from an indexer or archive. A message the reader can't check shows as unverified, not as from a non-member.

## Consequences

**What gets better**

- A stake-voting OU can have threads, and the boards of OUs that vote in it can read them.
- The rule uses the number Armature already counts for votes, so stake borrowed within an epoch buys no access.
- An OU's thread is found from its ID, a name and a `min_power` alone, with no roster and no indexer. A named `ou` thread is found the same way, in one read.
- One member can't lock the others out with a junk key or flood the thread with key versions, and a thread at a bad gateway can be moved.
- Nobody below proposer weight can take a thread's name or choose its gateway.

**What it costs**

- **Access is bought, not granted.** Anyone who holds the threshold in stake across one epoch change is a member and can read the whole archive.
  - Minutes are enough. Armature's docs say stake held across the epoch change counts in full, and that turnout, the execution delay and the freeze are its defence against rented votes. A thread has none of those.
  - One stake admits a whole board. An OU delegate at the threshold admits everyone on the voting OU's board, and creating a board OU is open to anyone.
  - Quotas are per address, so a board multiplies them. That's why the scope needs the per-thread rate limit.
  - `min_power` raises the price. Apps must show the threshold in plain words.
- **Holders are pushed to self-delegate.** A holder who stakes to someone else's delegate gets in only by moving that stake to a delegate of their own. That takes weight from active delegates and lowers the turnout Armature relies on.
- **Losing stake takes up to an epoch to count.** A delegate that drops below the threshold stays a member until the next Sui epoch, about a day.
- **One transaction per active thread whenever its key goes stale.** That's after each epoch in which the scope's stake changed, and at least every 7 epochs.
  - By the spec's estimate (6.1) a key version locks about 0.004 SUI for good, which is what storing about 2,800 messages costs at volume (11). The figure isn't measured yet.
  - A thread active every day costs between about $0.11 and $0.79 a year, at SUI's price in section 11.
  - Gateways that sponsor transactions should sponsor this one. The relay server has no sponsor endpoint yet, so until it does the sender pays.
  - Anyone can stake one unit each epoch and make every active thread of the OU rotate daily. That is the most this can cost.
- **Some drop-outs keep reading for up to 7 epochs.** A redelegation, a change of voter and a board removal in a voting OU don't make the key stale. Only the age limit does (Decision 2). The first two go away once Armature records them.
- **Every drop-out can read up to 5 more minutes of messages.** A stale key is accepted for that long, so the thread doesn't stop at each epoch change (Decision 2).
- **Many key versions.** A thread active every day adds between about 52 and 365 a year, depending on how often the OU's stake changes. Each reader fetches each one from Seal once.
  - Junk keys add to that, within the rotation limit: one per Sui epoch for each account delegate at the threshold that a hostile member owns, and 8 for each OU delegate.
  - A Seal key server takes at most 100 approve calls and 55,000 computation units per request, so a year of daily rotation is at least four requests per server.
  - Mainnet key servers will be permissioned, and their fees aren't known.
- **An OU may be unable to create or move a thread.** If no account delegate holds `min_propose_bps` of the total, nobody can create a thread, or move one off a gateway that shuts down.
  - An OU delegate's weight doesn't count for either. An OU whose stake sits mostly with OU delegates relies on the account delegates it has.
- **Only large delegates create threads.** A member below proposer weight asks one to make the thread. Every name and every `min_power` is a separate thread, so each needs its own creation.
- **A member through an OU delegate has to know their delegate.** It belongs to the OU that staked, which may be the parent of the OU whose board they sit on. The SDK takes it from the app or an indexer.
- **Old messages need an indexer to verify.** See 8.2 above.
- **A fresh publish.** The layout change means a new package ID on every network where the package is published. The SDK's lookup of an OU's `ou` thread (commit `3ccb2ca`) changes to the new key.

## Dependencies and release order

1. Armature merges PR 236 and upgrades `armature_staking`, then `armature_proposals`, to the versions that contain it. This must happen before `armature_staking` is made immutable. Done on 2026-12-20 on Armature's `live` environment: `armature_staking` v2 at `0xc3ff3cb9…87c3` and `armature_proposals` v2 at `0xbfbc37ad…d776`, from PR 236's merge, which includes the `redelegate_held` and `set_bound_voter` traces below.
2. Voidwire Msg publishes the package with the `ou-stake` scope, linked to those versions, in the same fresh publish as ADR 0003's versioned body.
3. Gateway, then SDK, then apps.

Wanted from Armature, blocking for a mainnet publish:

- **Every change to a delegate's weight or voter leaves a trace on the scope's `TotalStake`.** `redelegate`, `redelegate_held` and `set_bound_voter` take the `TotalStake` and record the current Sui epoch in its history, as staking and unstaking do. The stake rule (Decision 2) then sees redelegations and voter changes, and the age limit is left covering board removals in a voting OU.
  - `redelegate_held` and `set_bound_voter` are new in PR 236, so they can take the extra argument before it merges.
  - `redelegate` is already published. An upgrade can't change its arguments, and the old function stays callable at the original package ID, because the package has no version gate. So this part needs a fresh publish of `armature_staking`, such as its first mainnet publish. On the testnet package a redelegation stays covered by the age limit only.
  - It has to land before `armature_staking` is made immutable.

Wanted from Armature, not blocking:

- A helper in `delegation_ops` that says whether a delegate is an OU's, so this package doesn't compare type names itself.
- Indexing of delegate weight per epoch, voter changes and `StakedParamsUpdated`.
- Anything a later scope for holders would need, said before the staking package is immutable. A `Stake` doesn't record when it was made, so such a scope couldn't tell a stake held for a week from one made a minute ago.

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

What it doesn't settle:

- No Seal key server ran, because there's none on localnet. The first testnet build should fetch a key through a real one.
- It didn't test the stake rule (Decision 2), which was added after it and rests on a reading of the staking source. A second spike should show that a stake, a top-up and an unstake each put an entry for that epoch in the `TotalStake` history, that a redelegation doesn't, and that pruning of that history never hides a change from a key that should see it.
- It didn't test the builders, `set_gateway_ou_stake`, the proposer bar on creation, the rotation limit or the thread's own threshold, which were also added after it. The second spike should cover them, and measure how many `seal_approve_ou_stake_via` calls fit in one Seal request.
- The staking package needs no further read function, but it does need the change under "Dependencies and release order" before a mainnet publish.

## Alternatives

- **Rotate every epoch.** The first draft: a key is stale once the Sui epoch has moved on. It's simpler and leaves drop-outs at most a day, but an active thread pays for a rotation every day whether or not anything changed, about $0.79 a year against $0.11 in a quiet OU.
- **A change counter in the staking package.** A counter added in an upgrade wouldn't do. Anyone dropping out could unstake through the original package ID, whose code doesn't know the counter. The `TotalStake` history is written by every version of the package, which is why the stake rule reads that.
- **Carry each wrapped key in the quilt, not on the Thread.** About 400 bytes in a quilt costs next to nothing, against 0.004 SUI on chain. But `key_version`, `stale_key` and the key history on the Thread would all change, for every scope.
- **Only the latest key is valid, as on other scopes.** One member could then lock everyone out with junk keys, and nobody can remove a member here.
- **Let any member move the thread, or nobody.** The first lets whoever bought the threshold take the thread. The second lets the creator pick its gateway for good.
- **Let any member create the thread.** An earlier draft of this ADR. Stake is returned on unstaking and `min_vote_power` can be one unit, so for the price of gas anyone could create every likely name at a gateway nobody runs (Decision 3).
- **Have a gateway claim a thread with its cap, and let any member move a thread nobody has claimed.** That would leave creation open. But minting a cap is open too, so someone taking a name would claim the thread with a gateway of their own.
- **Count an OU delegate's weight for creating and moving.** Any one board member of the voting OU could then act on weight that Armature lets the board use only by a vote (Decision 4).
- **No limit on rotations, or a limit per thread.** With none, junk keys cost every reader Seal requests for good. With one per thread, whoever uses it up first locks the others out, which is what "any key that isn't stale is valid" exists to prevent.
- **Paired `_via` forms of every function.** The first draft. Each new route into the scope would double every function again. The builders keep that to the approve functions, where Seal requires it.
- **A separate package per scope.** The thread package would then link no Armature package. But a Seal session key is made for one package, so a user in threads of two scopes would sign twice at login, against the spec's one prompt (5.2).

## Not decided here

- **A threshold the OU sets by vote.** It needs an OU proposal type and a handler. Until then `min_power` is a convention between apps.
- **Moving a thread by an OU proposal.** The same. It's also how an OU delegate's weight could come to count for creating or moving a thread.
- **Following a voting OU's `encrypt_epoch`.** Armature advances it when a board member is removed. A rotation through `via` could record the voting OU's `encrypt_epoch` on the thread, as a `members-ou` thread records its OUs' epochs, and a later advance would make the key stale without waiting for the age limit. Three things need an answer first:
  - It covers only the voting OUs whose members have rotated the thread.
  - A gateway would read every voting OU a thread has recorded, and nothing bounds how many there are.
  - Anyone can make a board OU, stake through it and remove a member whenever they like. The rule would have to count at most once per Sui epoch, or it would force more rotations than the limit in Decision 2 allows.
- **OU migration.** A successor OU keeps its predecessor's staking scope but has a new ID, so the thread doesn't follow it. Worse, the approve functions take the OU, so if Armature destroys the predecessor, as its docs describe, nobody can fetch any key of the thread again. Scoping the thread to the staking scope, not the OU, would carry it over, and needs a look at the time when both OUs exist. The spec doesn't cover migration for `ou` threads either.
- **Stake-voting OUs that vote directly in another OU.** Admitting their delegates would need a second hop through their own staking scope. `via` has room for it.
- **Fewer Seal requests for a long archive.** Each rotation could also store the previous key encrypted under the new one, so a reader asks Seal for the newest key only. Access wouldn't change, since a current member already gets every version.
- **The numbers.** The age limit of 7 epochs, the limit of 8 rotations per delegate, the default per-thread rate limit and the rotation quotas.
