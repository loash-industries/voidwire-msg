# ADR 0002: zkLogin wallets, checked against Sui's history

| | |
|---|---|
| Status | Proposed |
| Date | 2026-12-19 |
| Changes | Spec 3, 5.2, 5.11, 7.2, 8.1, 8.2, 8.3, 9, 13, 14.2, `registry.md` and `docs/user-experiences.md` |
| Depends on | A Sui GraphQL service that keeps history. Mysten's public testnet and mainnet services do today (see "Spike results") |

## Context

Voidwire Msg v1 refuses zkLogin wallet signatures, alone or inside a multisig (5.2). The spec's reason is that a zkLogin signature is valid only up to its `max_epoch`, and only against the OAuth provider keys Sui held when it was made. Sui's live state keeps only the current keys, so a reader couldn't check an old message without an archive of past keys. Question 23 (14.2) and the phase 2 list (13) defer zkLogin until readers have one.

That locks zkLogin users, EVE Vault's and Slush's included, out of more than sending. The SDK's `connect()` asks the wallet to sign, then refuses the session and drops it ([client.ts](../../sdk/ts/src/client.ts)). Live streams, gateway history and sending all need that session. Armature's forum shows these users "zkLogin wallets are not accepted in v1. Sign in with a keypair or extension wallet." EVE Vault is an extension wallet, so the message contradicts itself. Armature's own sign-in accepts the same wallets, because it checks the signature once, right away.

Six facts about zkLogin shape the design.

- **There's no long-lived key.** A zkLogin signature holds a short-lived ephemeral key's signature, a zero-knowledge proof that an OAuth provider's token binds that key to the address, and `max_epoch`, the last Sui epoch the ephemeral key may sign in. The address is derived from the provider (`iss`) and a seed. Nobody can check the signature from its bytes alone.
- **Checking it needs Sui's state at the time.** A verifier needs the provider's public key, a JWK named by `iss` and a key ID, and the current epoch. The epoch must be at most `max_epoch`, and `max_epoch` at most 30 epochs after it (`zklogin_max_epoch_upper_bound_delta`).
- **Provider keys live in one global object.** `AuthenticatorState` at `0x7` holds every key Sui accepts, for every zkLogin address. Validators add keys during an epoch, through consensus. They remove keys only in the epoch's last transaction, dropping any they didn't see the provider publish during that epoch (`max_age_of_jwk_in_epochs` is 1), unless that would leave the provider with none. On 2026-12-19 testnet held 71 keys from 19 issuers, among them `auth.evefrontier.com`, `test.auth.evefrontier.com` and `ptu.auth.evefrontier.com`.
- **Move can't read those keys.** The `sui::authenticator_state` module "is not currently accessible from user contracts". So this package can't check zkLogin on chain, or keep a record of keys anyone could trust.
- **Sui GraphQL can check a signature as Sui saw it at a past checkpoint.** `verifySignature` takes the epoch and the provider keys from the query's scope, and `Checkpoint.query` sets that scope to a checkpoint. Mysten's public services report history from checkpoint 0 on both networks. That is the archive 5.2 says readers lack.
- **Seal already accepts zkLogin.** A Seal key server checks the session signature through a Sui full node when the request arrives, and the full node handles zkLogin. Only Voidwire's later checks are missing.

## Decision

Accept the `zklogin` wallet scheme in v1, alone and inside a multisig.

### 1. The rule

A zkLogin signature counts at time `t` if Sui would have accepted it in the epoch `E` that contains `t`:

- `E` is at most `max_epoch`, and `max_epoch` is at most `E + 30`.
- The provider key it names was in Sui's key set during `E`, before the epoch's last transaction.
- The ephemeral signature, the proof and the address all check, as Sui checks them.

For a delegation, `t` is the message's effective time (5.5), which readers already use for delegation expiry and membership. For a gateway, `t` is now. A zkLogin key inside a multisig follows the same rule.

The rule names an epoch, not an instant. Within an epoch Sui only adds keys, and removes none until the last transaction. So the set just before that transaction is the largest the epoch had, and every key in it is one validators saw the provider publish. One lookup per epoch then serves every message a session sends in it.

### 2. How a reader checks a zkLogin delegation

1. Map the message's effective time to its Sui epoch `E`, as ADR 0001 does for stake.
2. Take `E`'s reference checkpoint: the latest checkpoint if `E` is the current epoch, and otherwise the second-to-last checkpoint of `E`. The last one holds the end-of-epoch transaction, which has already removed the keys Sui drops for `E + 1`. `epoch(epochId: E) { checkpoints(last: 2) }` returns both.
3. Run `verifySignature` scoped to that checkpoint, over the delegation's signed text as a personal message: `checkpoint(sequenceNumber: N) { query { verifySignature(...) { success } } }`.
4. Cache the answer per delegation and epoch. A delegation covers many messages, and one reference checkpoint serves every zkLogin sender, so a page of history costs one call per sender session per epoch.

A reader with no source for `E`'s history shows the message as unverified, as it does today for every zkLogin message. Any source that gives the same answer will do: another GraphQL service, or the reader's own verifier given Sui's keys at that checkpoint.

### 3. Sessions

A zkLogin delegation is good until its own expiry or the end of its `max_epoch`, whichever comes first. Neither delegation format changes, since `max_epoch` is inside the wallet signature. The SDK reads it with `parseZkLoginSignature` from `@mysten/sui/zklogin`, caps the session there, and renews before it runs out.

A gateway checks a zkLogin delegation live, as it already checks passkey and multisig ones. It caches the answer until the epoch ends, not until the delegation expires.

### 4. Advertising

A gateway that takes zkLogin lists `zklogin` in `accepts.wallet_schemes` in `/v1/info` (7.2). The SDK sends a zkLogin delegation only to gateways that list it. Otherwise it reports which gateway refused.

## Alternatives

- **The delegation as a Sui transaction.** The wallet signs a transaction calling a new `session::delegate`, which records the session key in an object or an event. Validators check zkLogin once, and readers check the record. With an object, no history source is needed. It costs a new auth type, a Move change, a sponsored transaction and an extra prompt per session, and a sponsor path for users who have no session yet, since `/v1/sponsor` takes session auth. Kept in reserve in case history sources prove unreliable.
- **The gateway vouches for the signature.** Readers don't take a gateway's word (5.5, 8.2).
- **A key registry in this package.** Move can't read `0x7`, so whoever posted the keys would have to be trusted.
- **Checking against today's keys**, as `@mysten/sui`'s `verifyPersonalMessageSignature` does. Every zkLogin message would turn unverified once its `max_epoch` passed, a few days after it was sent.

## Spec changes

| Section | Change |
|---|---|
| 3 Goals and non-goals | Remove zkLogin wallets from the non-goals |
| 5.2 Envelope | `zklogin`, and multisig holding it, become v1. Replace the paragraph on zkLogin with the rule (Decision 1) and the session limit (Decision 3). "Each can be checked from the signature alone, at any time" now applies to keypair schemes only |
| 5.11 Rebuilding a thread | A reader with no history source can't check zkLogin senders, and shows their messages as unverified |
| 7.2 API | `zklogin` in the `/v1/info` example's `wallet_schemes` |
| 8.1 Sending, 8.3 Keys | The SDK caps a zkLogin session at the end of `max_epoch`, and sends it only to gateways that list `zklogin` |
| 8.2 Reading | The four steps of Decision 2. Among the reasons a message shows as unverified, replace `zklogin` with a zkLogin sender in an epoch no history source covers |
| 9 Security | The history source as a party, and the threats below |
| 13 Milestones | Remove zkLogin from phase 2. M0 adds zkLogin test vectors |
| 14.2 Decided | Question 23: zkLogin wallets are in v1, checked as Sui saw them in the message's epoch |
| `registry.md` | `zklogin`: checked with Sui's keys and epoch at the message's effective time, status v1. `multisig`: may hold `zklogin` |
| `docs/user-experiences.md` | See "User experience" |

### Security (9)

The history source joins the parties. It can misreport whether a zkLogin delegation was valid at an epoch, so a reader that trusts a lying source can show a forged zkLogin message as verified, or a real one as unverified. It can't affect keypair senders. It's trusted as the full node that serves `QuiltSealed` events already is.

| Threat | Mitigation |
|---|---|
| The ephemeral key leaks after `max_epoch` | Readers check at the message's effective epoch, so the key can't sign for later messages. A gateway colluding with the thief can still backdate by up to 24 hours, as with any expired delegation (5.5) |
| A provider's signing key leaks | Someone who also knows a user's account ID and salt can sign as that user until Sui drops the key. That's zkLogin's own exposure on Sui. Readers check against the keys Sui held at the time, so the exposure ends when Sui drops the key |
| The history source lies or is wrong | A reader can ask a second source, or verify for itself from Sui's key history |

## User experience

**Today.** A zkLogin user approves a wallet prompt, gets an error, and can't open, read or send in any conversation through the SDK.

**After this change**, for zkLogin users:

- Signing in takes the same one prompt as any other wallet, and so does sending.
- A session ends when the wallet's own zkLogin login does: 2 to 3 days after signing in the sample below. That only cuts short the 7-day Voidwire session, and the wallet asks the user to log in again at that point anyway. The 30-minute Seal session is unchanged.
- A conversation whose gateway doesn't take zkLogin yet refuses their messages, and the app names the gateway. Its admins can move the conversation.

For everyone reading their messages:

- New and recent messages verify as quickly as passkey and multisig senders' do now.
- Older history from zkLogin senders takes one lookup per sender session per epoch, then it's cached. Scrolling far back may show a brief "verifying" state the first time. Showing the text with a pending mark, as for unsealed positions, avoids holding it back.
- With no history source, the message still shows, marked as unverified. The app should say it couldn't check the sender, not that the message failed.
- Anyone can see which login provider a zkLogin sender uses, such as `auth.evefrontier.com` or Google. Nobody can see the account.

Changes to `docs/user-experiences.md`:

- **1 Signing in.** zkLogin wallets sign in the same way. Their session ends when the wallet's login does.
- **3 Reading.** Older messages from zkLogin senders may show as verifying first.
- **9 What others can see.** Anyone can see a zkLogin sender's login provider.
- **10 When something goes wrong.** Two rows. When the app can't check an older message's zkLogin sender, the message shows, marked as unverified. When the conversation's gateway doesn't take zkLogin wallets, sending fails with the gateway named, and admins get a way to move the conversation.

## Consequences

**What gets better**

- zkLogin users, EVE Vault's and Slush's included, can sign in, read and send, with one prompt like everyone else.
- Armature's forum stops showing EVE Vault users an error that contradicts itself.
- Nothing changes in the Move package, the envelope or the delegation formats. Readers that predate this already show zkLogin messages as unverified, so the change is additive.

**What it costs**

- **Old zkLogin messages need a history source to verify.** Mysten's public services keep history from genesis today, and state no retention promise. Without a source those messages show as unverified. Keypair senders aren't affected.
- **Bigger messages.** The spike's zkLogin signature is 974 bytes, against 97 for Ed25519, and every message carries its delegation. A typical stored message grows from about 1.4 KB to about 2.3 KB, so storing a zkLogin sender's messages costs about 60% more. The public gateway's 500-message daily limit still binds before its 5 MB one.
- **Shorter long sessions.** A 7-day `session` delegation lasts only until `max_epoch` ends.
- **The login provider is public** in every message a zkLogin sender sends.
- **More calls to Sui.** One per sender session per epoch for readers, and one per new zkLogin delegation per epoch for gateways.
- **Old readers show zkLogin messages as unverified** until their apps upgrade. That sets the release order.

## Dependencies and release order

1. Spec, registry and test vectors, with zkLogin vectors taken from testnet.
2. An SDK release that verifies zkLogin, and sends zkLogin delegations to gateways that list `zklogin`. Apps upgrade, Armature first.
3. The public gateway accepts zkLogin and lists it in `/v1/info`, once the apps that read its conversations have upgraded. If it goes first, other users see zkLogin users' first messages as unverified.

Nothing is needed from Armature, Seal or Sui. Readers need a Sui GraphQL service that keeps history, or a verifier of their own.

## Spike results

On 2026-12-19, against Mysten's public testnet GraphQL, using zkLogin transaction `5Hh1yfUgdRREZuYamyUvqkEw2wJgVZeCx73XyNxySqVY` at checkpoint 380,000,000 (2026-09-05, epoch 1213, `max_epoch` 1215):

| Check | Result |
|---|---|
| `verifySignature` as of today (epoch 1318) | Refused: "ZKLogin expired at epoch 1215, current epoch 1318" |
| As of checkpoint 380,000,000 | Valid |
| As of the second-to-last checkpoint of epoch 1213, and of epoch 1215 | Valid |
| As of the second-to-last checkpoint of epoch 1216 | Refused: expired at epoch 1215 |
| The last checkpoint of epochs 1213, 1215 and 1216 | Each ends with the `EndOfEpochTransaction` |
| `availableRange` of `verifySignature` | From checkpoint 0, on testnet and on mainnet |
| Size of the zkLogin signature | 974 bytes |

What this settles:

- A reader can check an old zkLogin signature with no new cryptography and no archive of its own.
- The reference checkpoint gives the right answer at both ends: valid through `max_epoch`, refused after it.

What it doesn't settle:

- The sample signs a transaction, not a personal message. The first build should check a delegation signed by EVE Vault on testnet.
- No multisig holding a zkLogin key was tried.
- No sample crossed a key Sui dropped. A vector where the provider key goes away between two messages of one session is wanted.
- How long the public services keep history. `availableRange` says from genesis today, and nothing promises it.

## Not decided here

- **A history source of our own.** Either a GraphQL service with full history, or an SDK verifier built on Groth16, Poseidon and a key history read from past versions of `0x7`. Needed only if the public services stop keeping history.
- **The delegation as a transaction** (see "Alternatives"), if history sources prove unreliable.
- **Naming the login provider in the UI**, for example "signed in with EVE Frontier". That's for apps to decide.
