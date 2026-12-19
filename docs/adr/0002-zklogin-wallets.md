# ADR 0002: zkLogin wallets, checked against Sui's history

| | |
|---|---|
| Status | Proposed |
| Date | 2026-12-19 |
| Changes | Spec 1.1, 3, 5.2, 5.5, 5.11, 7.2, 8.1, 8.2, 8.3, 9, 11, 12, 13, 14.2, Appendix A, `registry.md` and `docs/user-experiences.md` |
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

Accept the `zklogin` wallet scheme in v1, alone and inside a multisig. That covers the wallet signature on both delegation types and on `wallet` auth, in envelopes and in requests. It doesn't cover a gateway's URL proof (Decision 5).

### 1. The rule

A zkLogin signature counts at time `t` if Sui would have accepted it in the epoch `E` that contains `t`:

- `E` is at most `max_epoch`, and `max_epoch` is at most `E + 30`.
- The provider key it names was in Sui's key set at `E`'s reference checkpoint.
- The ephemeral signature, the proof and the address all check, as Sui checks them.

`E` contains `t` when `t` is at or after `E`'s start and before the next epoch's start, by Sui's own epoch timestamps. `E`'s reference checkpoint is its second-to-last checkpoint, or the latest checkpoint while `E` is the current epoch.

For a delegation or `wallet` auth on an envelope, `t` is the message's effective time (5.5), which readers already use for delegation expiry and membership. For a gateway, `t` is now. A multisig that holds a zkLogin signature or key is checked the same way, even when the zkLogin key didn't sign, and the limits on `max_epoch` apply to each zkLogin member that signed.

The rule names an epoch, not an instant. Within an epoch Sui only adds keys, and removes none until the last transaction. That transaction closes the epoch's last checkpoint, which holds a few other transactions before it. So the set at the checkpoint before is the largest the epoch had, bar a key Sui first adds in the last checkpoint itself. Such a key counts from the next epoch. Every key in the set is one validators saw the provider publish. Pinning the rule to a checkpoint gives every reader the same answer, and one lookup per epoch then serves every message a wallet login signs for in it.

### 2. How a reader checks a zkLogin signature

1. Map the message's effective time to its Sui epoch `E`, as ADR 0001 does for stake.
2. Take `E`'s reference checkpoint. The last checkpoint of a past epoch holds the end-of-epoch transaction, which has already removed the keys Sui drops for `E + 1`, so the reader takes the one before. `epoch(epochId: E) { checkpoints(last: 2) }` returns both. For the current epoch the reader asks for the epoch in the same query as the check, and uses the answer only if it's still `E`.
3. Run `verifySignature` scoped to that checkpoint, over the signed text as a personal message: `checkpoint(sequenceNumber: N) { query { verifySignature(...) { success } } }`.
4. Cache the answer per wallet login and epoch. A wallet login is a zkLogin signature without its ephemeral signature: the proof and its inputs, `max_epoch` and the ephemeral public key. Every signature the wallet makes until its user logs in again shares them. Once one signature of a login has passed for `E`, another from the same login and address passes for `E` if its ephemeral signature checks, and the reader checks that locally. A multisig holding zkLogin has no such shortcut, and is cached per signature and epoch.
5. Don't cache a refusal for the current epoch. Sui may still add the provider's key before the epoch ends.

So a page of history costs one call per sender login per epoch, however many sessions the sender had. That matters under the default `seal-session`, where a sender active all day signs up to 48 delegations. `wallet` auth, which carries a new wallet signature on every message, costs a reader no more.

What the reader shows:

- A signature that passes shows as verified.
- If `E` is past `max_epoch`, the login had ended by then. The message shows as unverified, as with an expired delegation (5.5), and the reader asks no source.
- A signature the source refuses for any other reason fails, and the message shows as failed.
- A reader with no source for `E`'s history shows the message as unverified, as it does today for every zkLogin message.

Any source that gives the same answer will do: another GraphQL service, or the reader's own verifier given Sui's keys at that checkpoint.

### 3. Sessions

A zkLogin delegation is good until the first of three things:

- its own expiry
- the end of its `max_epoch`
- the end of the epoch in which Sui drops the provider key it names

Neither delegation format changes, since `max_epoch` is inside the wallet signature.

**What the SDK knows at sign-in.** The SDK reads `max_epoch` with `parseZkLoginSignature` from `@mysten/sui/zklogin`. For a multisig it takes the lowest `max_epoch` among the zkLogin members that signed. It caps the session at the estimated end of that epoch: the current epoch's start, plus the epoch length once for each epoch left. Sui ends an epoch no sooner than its start plus its length, so the estimate is never late while the length stays the same. The SDK renews before the cap. A user who signs in late in the login's last epoch gets a short session, minutes at worst, and the wallet has to log in again before it can sign another.

**What it can't know.** A provider retires a signing key when it likes, and Sui drops the key at the end of the first epoch in which validators don't see it published. The session then ends early. The gateway refuses it (below), and the SDK drops the session and asks the user to sign in again, which sends them through the wallet's own login. In the spike, Sui dropped a Google key at the end of epoch 1214, the epoch after the sample was signed.

**Gateways.** A gateway checks a zkLogin delegation live, as it already checks passkey and multisig ones. It keeps the answer until the estimated end of the epoch it was checked in, not until the delegation expires. From then on it checks again on every use, asking for the epoch in the same query, until its source reports the next epoch. An answer for the old epoch covers that one request only. So the keys of an old epoch carry into a new one for no longer than the source lags Sui, a few seconds.

A gateway checks each `wallet`-auth message live, one call per message, since each carries a new wallet signature.

A gateway answers `expired` when a zkLogin delegation it accepted in an earlier epoch no longer checks, and `bad_signature` when it has no record of having accepted it. Under a zkLogin session the SDK takes either as the session's end.

### 4. Advertising

A gateway that takes zkLogin lists `zklogin` in `accepts.wallet_schemes` in `/v1/info` (7.2). The list covers requests as well as envelopes, since both carry the delegation. So a gateway that doesn't list `zklogin` refuses a zkLogin user's live stream and gateway history as well as their messages.

The SDK sends a zkLogin delegation only to gateways that list it. Otherwise it reports which gateway refused. Sealed history still reads from Walrus, and live messages from any gateway that lists `zklogin` and follows the home gateway's feed.

### 5. URL proofs stay on keypair schemes

A gateway's URL proof (7.2) is signed with a keypair scheme, or a multisig of them. The SDK refuses one that holds zkLogin. The SDK checks a proof as of now, a proof lasts 7 days, and a gateway signs a new one unattended. A zkLogin signature would lapse at its `max_epoch`, and a zkLogin wallet can't sign without its user.

## Alternatives

- **The delegation as a Sui transaction.** The wallet signs a transaction calling a new `session::delegate`, which records the session key in an object or an event. Validators check zkLogin once, and readers check the record. With an object, no history source is needed. It costs a new auth type, a Move change, a sponsored transaction and an extra prompt per session, and a sponsor path for users who have no session yet, since `/v1/sponsor` takes session auth. Kept in reserve in case history sources prove unreliable.
- **The gateway vouches for the signature.** Readers don't take a gateway's word (5.5, 8.2).
- **A key registry in this package.** Move can't read `0x7`, so whoever posted the keys would have to be trusted.
- **Checking against today's keys**, as `@mysten/sui`'s `verifyPersonalMessageSignature` does. Every zkLogin message would turn unverified once its `max_epoch` passed, a few days after it was sent.

## Spec changes

| Section | Change |
|---|---|
| 1.1 Changes in v0.5 | The line on wallet schemes: v1 accepts zkLogin wallets too |
| 3 Goals and non-goals | Remove zkLogin wallets from the non-goals |
| 5.2 Envelope | `zklogin`, and multisig holding it, become v1. Replace the paragraph on zkLogin with the rule (Decision 1), the three ends of a session and the gateway's cache (Decision 3). "Each can be checked from the signature alone, at any time" now applies to keypair schemes only |
| 5.5 Stored messages, 11 Cost model | A zkLogin sender's session auth is about 1.2 KB, against about 290 bytes, and their typical stored message about 2.3 KB, against 1.4 KB |
| 5.11 Rebuilding a thread | A reader with no history source can't check zkLogin senders, and shows their messages as unverified |
| 7.2 API | `zklogin` in the `/v1/info` example's `wallet_schemes`, which covers request auth as well as envelopes. `expired` for a zkLogin delegation that has lapsed. A URL proof is signed with a keypair scheme or a multisig of them (Decision 5) |
| 8.1 Sending, 8.3 Keys | The SDK caps a zkLogin session at the estimated end of `max_epoch`, ends it when a gateway refuses a lapsed login, and sends it only to gateways that list `zklogin` |
| 8.2 Reading | The five steps of Decision 2, and what the reader shows. Among the reasons a message shows as unverified, replace `zklogin` with a zkLogin sender in an epoch no history source covers. The SDK takes a Sui GraphQL endpoint as a setting |
| 9 Security | The history source as a party, and the threats below |
| 12 Testing | zkLogin vectors: valid in its epoch, past `max_epoch`, beyond the 30-epoch limit, a dropped provider key, a multisig holding zkLogin, and two signatures of one login |
| 13 Milestones | Remove zkLogin from phase 2. M0 adds zkLogin test vectors |
| 14.2 Decided | Question 23: zkLogin wallets are in v1, checked as Sui saw them in the message's epoch |
| Appendix A | The 30-epoch limit on `max_epoch`, from Sui's `zklogin_max_epoch_upper_bound_delta` |
| `registry.md` | `zklogin`: checked with Sui's keys and epoch at the message's effective time, status v1. `multisig`: may hold `zklogin` |
| `docs/user-experiences.md` | See "User experience" |

### Security (9)

The history source joins the parties. It can misreport whether a zkLogin login was valid at an epoch, so a reader that trusts a lying source can show a forged zkLogin message as verified, or a real one as failed. It can't affect keypair senders. It's trusted as the full node that serves `QuiltSealed` events already is. The reader's local check of an ephemeral signature (Decision 2) takes nothing on trust.

| Threat | Mitigation |
|---|---|
| The ephemeral key leaks after `max_epoch` | Readers check at the message's effective epoch, so the key can't sign for later messages. A gateway colluding with the thief can still backdate by up to 24 hours, as with any expired delegation (5.5) |
| A provider's signing key leaks | Someone who also knows a user's account ID and salt can sign as that user until Sui drops the key. That's zkLogin's own exposure on Sui. Readers check against the keys Sui held at the time, so the exposure ends when Sui drops the key |
| The history source lies or is wrong | A reader can ask a second source, or verify for itself from Sui's key history |

## User experience

**Today.** A zkLogin user approves a wallet prompt, gets an error, and can't open, read or send in any conversation through the SDK.

**After this change**, for zkLogin users:

- Signing in takes the same one prompt as any other wallet, and so does sending.
- A session ends when the wallet's own zkLogin login does. Each wallet chooses how long that is, up to 30 epochs. It was 2 to 3 days in the one sample below, which isn't EVE Vault's. That only cuts short the 7-day Voidwire session, and the wallet asks the user to log in again at that point anyway. The 30-minute Seal session is unchanged.
- Signing in late in the login's last epoch gives a short session, minutes at worst.
- Rarely, a session ends early because the login provider retired the key behind it. The app asks the user to sign in again.
- A conversation whose gateway doesn't take zkLogin yet refuses their messages, their live stream and its recent history, and the app names the gateway. Its admins can move the conversation. Stored history still loads from Walrus.

For everyone reading their messages:

- Every zkLogin sender takes one lookup per login per epoch, new messages included. Keypair, passkey and multisig senders take none, since the app checks them itself.
- The lookup is cached after that. Scrolling far back may show a brief "verifying" state the first time. Showing the text with a pending mark, as for unsealed positions, avoids holding it back.
- With no history source, the message still shows, marked as unverified. The app should say it couldn't check the sender, not that the message failed.
- Anyone can see which login provider a zkLogin sender uses, such as `auth.evefrontier.com` or Google. Nobody can see the account.

Changes to `docs/user-experiences.md`:

- **1 Signing in.** zkLogin wallets sign in the same way. Their session ends when the wallet's login does, which each wallet sets.
- **3 Reading.** Messages from zkLogin senders may show as verifying first.
- **9 What others can see.** Anyone can see a zkLogin sender's login provider.
- **10 When something goes wrong.** Three rows:
  - When the app can't check a message's zkLogin sender, the message shows, marked as unverified.
  - When the conversation's gateway doesn't take zkLogin wallets, sending and reading through it fail with the gateway named, and admins get a way to move the conversation.
  - When a zkLogin session ends early, the app asks the user to sign in again.

## Consequences

**What gets better**

- zkLogin users, EVE Vault's and Slush's included, can sign in, read and send, with one prompt like everyone else.
- Armature's forum stops showing EVE Vault users an error that contradicts itself.
- Nothing changes in the Move package, the envelope or the delegation formats. Readers that predate this already show zkLogin messages as unverified, so the change is additive.

**What it costs**

- **Old zkLogin messages need a history source to verify.** Mysten's public services keep history from genesis today, and state no retention promise. Without a source those messages show as unverified. Keypair senders aren't affected.
- **Bigger messages.** The spike's zkLogin signature is 974 bytes, against 97 for Ed25519, and every message carries its delegation. A typical stored message grows from about 1.4 KB to about 2.3 KB, so storing a zkLogin sender's messages costs about 60% more. The public gateway's 500-message daily limit still binds before its 5 MB one.
- **Shorter long sessions.** A 7-day `session` delegation lasts only until `max_epoch` ends, or until Sui drops the provider key, which nobody can predict.
- **The login provider is public** in every message a zkLogin sender sends.
- **More calls to Sui.** One per sender login per epoch for readers. For gateways, one per zkLogin delegation per epoch, and one per `wallet`-auth message.
- **Readers need a GraphQL endpoint.** The SDK reads Sui over gRPC today. Checking zkLogin senders adds a Sui GraphQL URL as a setting, with Mysten's public service as the default. Each reader's app calls it directly, under that service's rate limits.
- **A gap at each epoch change.** For as long as a gateway's source lags Sui, a few seconds, the gateway may accept a message on the old epoch's keys. If Sui dropped the sender's provider key at that change, readers show the message as failed.
- **Old readers show zkLogin messages as unverified** until their apps upgrade. That sets the release order.

## Dependencies and release order

1. Spec, registry and test vectors, with zkLogin vectors taken from testnet.
2. An SDK release that verifies zkLogin, and sends zkLogin delegations to gateways that list `zklogin`. Apps upgrade, Armature first.
3. The public gateway accepts zkLogin and lists it in `/v1/info`, once the apps that read its conversations have upgraded. If it goes first, other users see zkLogin users' first messages as unverified.

Nothing is needed from Armature, Seal or Sui. Readers need a Sui GraphQL service that keeps history, or a verifier of their own. Apps that set no endpoint get Mysten's public service.

## Spike results

On 2026-12-19, against Mysten's public testnet GraphQL, using zkLogin transaction `5Hh1yfUgdRREZuYamyUvqkEw2wJgVZeCx73XyNxySqVY` at checkpoint 380,000,000 (2026-09-05, epoch 1213, `max_epoch` 1215):

| Check | Result |
|---|---|
| `verifySignature` as of today (epoch 1318) | Refused: "ZKLogin expired at epoch 1215, current epoch 1318" |
| As of checkpoint 380,000,000 | Valid |
| As of the second-to-last checkpoint of epoch 1213, and of epoch 1215 | Valid |
| As of the second-to-last checkpoint of epoch 1216 | Refused: expired at epoch 1215 |
| As of the second-to-last checkpoint of epoch 1184 | Refused: "ZKLogin max epoch too large 1215, current epoch 1184, max accepted: 1214" |
| As of the second-to-last checkpoint of epoch 1185 | Valid |
| The last checkpoint of epochs 1213 to 1216 | Each ends with the `EndOfEpochTransaction`, after 2 to 10 other transactions |
| Length of epochs 1213 to 1216 | 24 hours plus 11 to 64 ms |
| The sample's provider key (Google, `f10f8740…`) in today's `0x7` | Absent |
| The key object under `0x7`, read by its ID as of past checkpoints | Returns the key set of that checkpoint. Listing `0x7`'s dynamic fields as of a past checkpoint is refused: "Request is outside consistent range" |
| Google key `d6a0e659…`, last seen by validators in epoch 1213 | In the set at the second-to-last checkpoint of epoch 1214, among 64 keys. Gone at the last one, which holds 63 |
| `availableRange` of `verifySignature` | From checkpoint 0, on testnet and on mainnet |
| Size of the zkLogin signature | 974 bytes |

What this settles:

- A reader can check an old zkLogin signature with no new cryptography and no archive of its own.
- The reference checkpoint gives the right answer at both ends: valid through `max_epoch`, refused after it.
- The service takes the provider keys from the checkpoint's scope. The sample's key is gone from today's `0x7`, and the signature still verifies as of 2026-09-05.
- The service applies the 30-epoch limit against the scoped epoch.
- Sui drops a key in the epoch's last checkpoint, at the end of the first epoch in which validators didn't see it. The second-to-last checkpoint still holds it.
- An epoch runs no shorter than its length, so the SDK's estimate of an epoch's end isn't late.
- A verifier of our own can read past key sets from the same service, by the key object's ID.

What it doesn't settle:

- The sample signs a transaction, not a personal message. The first build should check a delegation signed by EVE Vault on testnet, and read the `max_epoch` EVE Vault sets.
- No multisig holding a zkLogin key was tried.
- No sample was signed with a key Sui dropped before the sample's `max_epoch`. A vector where the provider key goes away between two messages of one session is wanted.
- The local check of an ephemeral signature (Decision 2) wasn't tried. The first build should check it against two delegations of one wallet login.
- Whether the service takes Sui's other zkLogin settings, such as the list of supported providers, from the scoped epoch. If it takes today's, an old answer could change after a Sui upgrade.
- How long the public services keep history. `availableRange` says from genesis today, and nothing promises it.

## Not decided here

- **A history source of our own.** Either a GraphQL service with full history, or an SDK verifier built on Groth16, Poseidon and a key history read from past versions of `0x7`. Needed only if the public services stop keeping history.
- **The delegation as a transaction** (see "Alternatives"), if history sources prove unreliable.
- **Telling a lapsed login from a forgery.** A message accepted after Sui dropped its provider key shows as failed, like a forged one. A reader could check the epoch before and show it as unverified instead, at the cost of a second lookup on every failure.
- **A local check in the gateway.** The gateway asks Sui about every `wallet`-auth message from a zkLogin sender. It could use the reader's login cache (Decision 2) and check ephemeral signatures itself.
- **Naming the login provider in the UI**, for example "signed in with EVE Frontier". That's for apps to decide.
