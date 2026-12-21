# ADR 0004: Following every gateway, with signed feed items

| | |
|---|---|
| Status | Proposed |
| Date | 2026-12-20 |
| Changes | Spec 1.1, 4, 5.5, 5.12, 6.2, 7.1, 7.2, 7.5, 8.1, 8.2, 9, 12, 13, 14.2, Appendices A and B, and `registry.md` |
| Depends on | A compatible upgrade of the `gateway` module on testnet, and the checkpoint indexer of spec 7.5, which isn't built yet |

## Context

The spec already lets any gateway serve any thread. The `live` role "may cover any other thread, from other gateways' feeds or from sealed quilts" (7.1). The indexer "indexes every gateway that announces a quilt" and follows their feeds (7.5). M3 lists "feed following and relaying, chain backfill" (13). None of it is built. This gateway serves only threads homed here, and its history API says so: "It follows no other feeds yet" ([api.rs](../../crates/server/src/api.rs)).

Following every gateway runs into three gaps.

- **Nothing on chain says where a gateway is** (4). URLs travel off chain, and 14.2 #18 rules out a curated list. A gateway can find every other gateway's quilts from `QuiltSealed` events, but not their feeds.
- **Feed positions aren't signed.** A `.msg` item carries a `StoredMessage`, whose position and `received_at_ms` are "the gateway's word" until the quilt is announced (5.5). That's fine when a gateway follows the home gateway directly, because the home gateway is the one whose word it is. Once relays forward what other relays forwarded, any hop can reorder a thread, give a real signed envelope a false position, or send its false copy first, so that the honest one is then dropped as a duplicate. Live order becomes only as honest as the worst relay on the path. The quilt corrects it once sealed, up to 24 hours later.
- **The chain alone is late.** From `QuiltSealed` events and Walrus, a gateway can find every sealed message with no URL at all, but only once it's sealed. That takes up to `max_wait_ms` plus the hour of grace, which is 24 hours (7.1).

v0.4 removed receipts and the cap's receipt keys (1.2, 14.2 #20). The reason given was that "senders lose signed proof of acceptance, which had no enforcement venue without bonds". That still holds for senders. What's new is a reader that needs the proof: a relay that never spoke to the home gateway.

This makes gateways a federated relay mesh. It doesn't change who writes: each thread still has one home gateway, which alone accepts and sequences its messages (5.12).

## Decision

A gateway may list its URL and a feed key on its cap. A listed gateway signs a receipt for every message it accepts. A relay forwards a signed item from any source, home gateway or relay, unless it already holds that position. It fills in from the chain whatever no feed gave it, and announces each message's quilt as it does today.

### 1. Listing a gateway on its cap

A gateway lists itself by writing a `Listing` to its `GatewayCap` as the dynamic field `gateway.listing` (6.3). The listing holds the gateway's base URL and the public half of its feed key. See "Move package" for the struct and functions.

- **Finding a thread's gateway needs no events.** `Thread.gateways` names the home gateway's cap ID, and a dynamic field's ID derives from its parent's ID and key. A reader that has a Thread reads its home gateway's listing in one more object read.
- **Finding every gateway needs events.** `GatewayListed` and `GatewayUnlisted` come through the checkpoint indexer (7.5).
- **Listing is open and optional.** Any cap holder lists, at the cost of gas and the field's storage deposit. Nobody curates the list. A gateway that doesn't list still conforms, but its unsealed messages are relayed only one hop (3).
- **A follower checks the URL.** Before following a listed URL, a follower reads its `/v1/info` and checks that `gateway` is the listed cap. That stops a listing pointing at someone else's server. The URL proof (7.2) is unchanged, and the SDK still checks it before publishing.
- **Moving the cap removes the listing.** `transfer` drops it, so the new holder lists again with a feed key the old operator doesn't know.

### 2. Receipts

A listed gateway signs a `Receipt` for every message it accepts, once it has assigned `seq` and before it answers:

```rust
struct Receipt {                 // signed with the gateway's feed key
    version: u16,                // 1
    gateway: Address,
    thread_id: Address,
    term: u32,
    seq: u64,
    msg_id: [u8; 16],
    received_at_ms: u64,
    record_digest: [u8; 32],     // blake2b of the StoredMessage's encoded Record
    ext: Vec<Extension>,
}
```

The signature is Ed25519 over `blake2b("voidwire-msg/v1/receipt" ‖ BCS(Receipt))`, with the key in the gateway's listing. `thread_id` is in the clear because an envelope's fixed prefix holds `version`, `gateway` and `msg_id` but not the thread (5.9), so a relay can bind the receipt to the subject without reading the envelope.

The receipt goes:

- in the `.msg` feed item, as `receipt` and `sig` beside the existing fields:
  ```json
  { "position": "0.41", "record": "<base64url Record>", "chunks": [4194304],
    "receipt": "<base64url BCS Receipt>", "sig": "<base64url 64 bytes>" }
  ```
- in the 202 answer to a submission, and in a 409 `duplicate`, so the sender holds it
- in `/v1/stream` `message` frames for accepted messages, when the serving gateway has it

Receipts stay off Walrus. Once a quilt is announced, the announcement vouches for the position, as today (5.5).

A receipt doesn't make a position final. It makes it the home gateway's signed word, and the quilt still wins (5.5). It does add one thing: two valid receipts from one gateway for the same `(thread_id, term, seq)` with different `record_digest`, or for the same `msg_id` at different positions, prove before sealing that the gateway equivocated.

A gateway rotates its feed key by listing again with a new one. The old key keeps verifying receipts with `received_at_ms` at or before the rotation for 24 hours, the longest a message waits for its announcement (5.5). After a leak, `revoke_prev_feed_key` ends the old key at once. Honest receipts it signed then stop verifying, and their messages stay provisional until sealed.

### 3. Relaying feed items

A relay handles each `.msg` item the same way, whether it came from the home gateway or from another relay:

1. Parse the subject's gateway `G` and thread `T`.
2. Check that the receipt decodes, names `G` and `T`, matches the item's `position`, and that `record_digest` is the digest of the item's `record`.
3. Verify `sig` against `G`'s listing: the current feed key, or the previous one within its window. On a failure, read the listing again before refusing, since the relay's copy may be older than a rotation.
4. Check that `G` is `Thread.gateways[term].gateway` for `T`. Check also that the term was still open at `received_at_ms`, as 5.12 defines it.
5. If the relay already holds `(G, T, term, seq)`, stop. With the same `record_digest` it's a duplicate. With a different one, it's proof of equivocation, which the relay keeps and doesn't forward.
6. Store the message. Append the item to its own feed **under the same subject with the same data**, and deliver it to stream subscribers.

A relay never forwards a `.msg` item without a valid receipt. An unlisted gateway's items reach the stream clients of the gateways that follow it directly, and go no further.

The key is the position, not `msg_id`. It's what the receipt vouches for, it orders the thread, and a second message at one position is the misbehavior a relay must catch. Positions are durable in the relay's database, so loops end. Each relay forwards each position at most once, however many paths reach it.

A relay forwards a `.sealed` or `.quilt` item after reading the transaction named by `tx_digest` and checking that its `QuiltSealed` event names `G` and the item's `blob_id`. It reads one transaction per quilt and caches the result. Its key is `(G, blob_id, T)` for `.sealed` and `(G, quilt_seq)` for `.quilt`. It doesn't check slots unless it has read the quilt's `quilt.meta`. Readers check them as 5.5 says.

### 4. Filling in from the chain

The relay's checkpoint indexer keeps `QuiltSealed` from every gateway it follows (5). For each event:

1. Test the event's filter with the tags of the threads the relay serves. Most quilts miss, at no cost.
2. On a hit, read `quilt.meta`, compare it with the event (5.8), and take the thread's `ThreadEntry`. Drop it if the Thread doesn't name the event's gateway for that term (5.5).
3. Fetch the packs holding messages the relay doesn't have, and store them as sealed, with `blob_id`, `quilt_patch_id`, slot and `tx_digest`.
4. Mark sealed the messages it already had, and deliver both kinds to stream subscribers.
5. Append the `.sealed` item, built from the event and `quilt.meta`, if it hasn't forwarded one for `(G, blob_id, T)`.

A relay never makes a `.msg` item from a quilt, since it holds no receipt for it. A feed follower that missed a message learns where it landed from `.sealed` and reads it from Walrus. On a `cursor_expired` from a feed, the relay falls back to this path for that gateway.

### 5. What a relay follows

A relay follows in one of two modes, set by its operator and shown as `feed.follow` in `/v1/info`:

- **`demand`, the default.** It serves the threads in its interest set: those with an open stream subscription here, those read through its history API in the last 24 hours, and any the operator pins. It follows each one's current home gateway, found by its listing, and subscribes per thread while that fits the home gateway's limit on patterns per connection (64 in this server), or to `voidwire-msg.v1.<G>.>` beyond it. Its chain indexer tests filters for those threads only.
- **`all`.** It follows every listed gateway's whole feed, and indexes every gateway that announces a quilt. That's the whole network's volume, ciphertext included. It's for indexers and well-funded relays.

In either mode the relay follows `G` directly when it can. If `G`'s URL fails, it follows `G`'s subjects at a relay whose `feed.relays` lists `G`. Thanks to (3), it trusts that relay for nothing but delivery. It caps the gateways it follows at `max_peers` (Appendix A), and keeps a deny list.

The history API's `includes_unsealed` (7.2) is true for a thread homed elsewhere while the relay is caught up on its home gateway's feed.

### 6. Clients

- The SDK keeps each message's receipt in its outbox. A message that doesn't seal within `max_wait_ms` plus grace is reported with the receipt, signed proof that the gateway took it (8.1).
- The SDK verifies receipts on provisional messages from any gateway, against the home gateway's listing. It discards a frame whose receipt fails and reports the gateway that served it. A message with no receipt shows as accepted and provisional, as today.
- The SDK may read a thread from several gateways at once, and merge by position.
- When a thread moves (5.12), the SDK can take the new gateway's URL from its listing, beside one it knows, one in a `wrong_gateway` error, or one the user enters. It still checks the URL proof before publishing.

## Move package

In the `gateway` module, as a compatible upgrade (6.3):

```move
/// The value of the dynamic field `gateway.listing` on a GatewayCap.
public struct Listing has store, drop {
    url: String,                       // base URL, in the UrlProof form (7.2)
    feed_key_scheme: String,           // "ed25519" in v1
    feed_key: vector<u8>,
    prev_feed_key: Option<vector<u8>>,
    prev_until_ms: u64,                // prev_feed_key verifies receipts until then
    listed_at_ms: u64,
}

public struct GatewayListed has copy, drop {
    gateway: ID,
    url: String,
    feed_key_scheme: String,
    feed_key: vector<u8>,
    listed_at_ms: u64,
}

public struct GatewayUnlisted has copy, drop {
    gateway: ID,
    unlisted_at_ms: u64,
}
```

| Function | Caller | Effect |
|---|---|---|
| `list(cap, url, feed_key_scheme, feed_key, clock)` | Cap holder | Creates or replaces the listing. A new key moves the old one to `prev_feed_key`, valid for 24 hours. Emits `GatewayListed` |
| `revoke_prev_feed_key(cap, clock)` | Cap holder | Drops `prev_feed_key` at once. Emits `GatewayListed` |
| `unlist(cap, clock)` | Cap holder | Removes the listing. Emits `GatewayUnlisted` |
| `transfer(cap, to)` | Cap holder | Signature unchanged. Now also removes the listing, emitting `GatewayUnlisted` |
| `listing(cap)` | Anyone | Returns `Option<Listing>`'s fields, for other packages |

Every mutating function checks the cap's version (6.3). `list` refuses a URL over 256 bytes or one that doesn't start with `http://` or `https://`, and refuses a scheme other than `ed25519` or an `ed25519` key that isn't 32 bytes. Followers check the rest of the URL against `/v1/info`.

## Alternatives

- **Sign each item with the cap owner's key.** That key is the sealer's hot key and lives in a KMS (6.2, 7.4). One KMS call per accepted message adds latency to every send, and costs per call. A separate feed key keeps that key's exposure where it is.
- **A feed key delegated off chain**, signed by the cap owner like the URL proof, and carried in `/v1/info` and a new `.key` subject. This needs no Move change. But a relay has to read the cap's owner from Sui anyway, rotation history has to be gossiped, and the URL is still off chain. Kept in reserve in case the upgrade is unwelcome.
- **Relay unsigned, trusting relays for provisional positions.** That's today's rule (9, "Relay or follower lying about unsealed positions"), and it's enough for one hop. Over several hops, the first false copy to arrive wins the dedup.
- **A shared `GatewayRegistry` object.** It could be listed from chain state without events. But it needs a new shared object, created in an upgrade, and it looks like the curated list #18 rules out. The `demand` mode needs no events in any case.
- **Deduplicate on `msg_id`.** It's unique per gateway (5.1), so `(G, msg_id)` would catch repeats. It wouldn't catch two messages at one position, which is the misbehavior that matters to order.

## Spec changes

| Section | Change |
|---|---|
| 1.1 Changes | Gateways may list a URL and feed key on their cap. Listed gateways sign receipts. Relays forward signed items from any source and fill in from the chain |
| 4 Architecture | "Nothing on chain says where a gateway is" becomes: a gateway may say so in its listing. The flowchart shows relays following relays |
| 5.5 Stored messages | A listed gateway signs a `Receipt` for each accepted message (Decision 2). Positions stay provisional until sealed, and the quilt wins. Two receipts at one position prove equivocation. Replace "the sender holds no signed proof of acceptance" |
| 5.12 Home gateways | The new gateway's listing is a source for its URL |
| 6.2 gateway | `Listing`, `list`, `revoke_prev_feed_key`, `unlist`, `GatewayListed`, `GatewayUnlisted`. `transfer` removes the listing |
| 7.1 Roles and conformance | A listed gateway signs every receipt. A relay follows the rules of Decision 3, and never forwards a `.msg` item without a valid receipt |
| 7.2 API | `receipt` and `sig` in 202 and 409 `duplicate` answers, in `.msg` items and in stream `message` frames. `feed.follow` in `/v1/info`. Relaying rules for `.sealed` and `.quilt`. When `includes_unsealed` is true for a thread homed elsewhere |
| 7.5 Indexer | Follows `GatewayListed` and `GatewayUnlisted`. Tests filters for the relay's interest set before reading quilts (Decision 4) |
| 8.1 Sending | The outbox keeps receipts, and the SDK reports an unsealed message with its receipt |
| 8.2 Reading | The SDK verifies receipts on provisional messages, may read from several gateways and merge by position, and reports a gateway that serves a bad receipt |
| 9 Security | The parties and threats below |
| 12 Testing | Receipt vectors. Relay conformance: a forged receipt, a wrong term, a closed term, a key inside and outside its rotation window, an equivocation, a loop between two relays |
| 13 Milestones | M0 adds receipt vectors and the `receipt` domain separator. M3 adds listing, receipts, relaying and filling in from the chain |
| 14.2 Decided | #18: no curated list, but gateways may list themselves. #20: receipts return, signed with a listed feed key, for relays; senders get them too. New #31: following every gateway, by this ADR |
| Appendix A | Feed key rotation window, 24 hours. Listing URL, 256 bytes. `max_peers`, 256 by default |
| Appendix B | Domain separator `receipt` |
| `registry.md` | Dynamic field `gateway.listing` on `GatewayCap`. Feed key schemes: `ed25519`. The `.msg` item's new fields. `feed.follow` values `demand` and `all` |

### Security (9)

New parties:

| Party | Can | Can't |
|---|---|---|
| Relay, serving threads homed elsewhere | Withhold or delay items. See everything public | Give a message a position its home gateway didn't sign. Hide a gap from a reader who checks `seq` |
| Holder of a leaked feed key | Sign false provisional positions for that gateway's threads until the key is revoked | Announce quilts, forge messages, or change a sealed position |

Threats and mitigations:

| Threat | Mitigation |
|---|---|
| A relay invents or reorders unsealed positions, or sends a false copy first | Relays and the SDK drop items whose receipt fails, so a false copy never takes the position |
| The home gateway signs two messages at one position | The two receipts prove it before sealing (5.5) |
| Many listed gateways, to flood relays | `demand` follows only the homes of threads its readers use. `max_peers`, a deny list, and gas and a storage deposit per listing |
| A listing that points at another gateway's URL | A follower checks that `/v1/info` reports the listed gateway |
| A relay withholds items | Follow the home gateway directly first. `seq` gaps show, and the chain fills them once sealed |
| A leaked feed key | List again with a new key and call `revoke_prev_feed_key`. The quilt still wins |
| The old operator keeps the feed key after the cap moves | `transfer` removes the listing |
| Items looping between relays | Each relay holds each position once, durably, and forwards it once |

The row "Relay or follower lying about unsealed positions" changes from "positions are provisional until sealed" to receipts, with that as the fallback for unlisted gateways.

## Consequences

**What gets better**

- Any gateway can serve any thread live, through any number of relays, without trusting them for positions.
- A home gateway that equivocates is caught before it seals, not only after.
- Senders hold signed proof of acceptance again.
- Moving a thread no longer needs the new gateway's URL off chain.
- Relays need nothing from their transport but delivery, so a shared, untrusted NATS cluster could carry the feed later.

**What it costs**

- **A Move upgrade**: one struct, two events, four functions, and a change to `transfer`.
- **A second key per gateway.** The feed key signs every accepted message, so it lives on the gateway host, not in the KMS.
- **About 290 bytes per `.msg` item and per 202**: a 135-byte receipt and a 64-byte signature, in base64url, with their keys. That's about 15% of a typical item. Quilts don't grow.
- **More reads per relay**: one Thread read per new thread, one listing read per gateway, one transaction read per quilt, and the packs of threads it serves.
- **Foreign messages in the relay's database**, for as long as it keeps them.
- **`all` mode costs the whole network's volume.** That's why `demand` is the default.
- **Two decisions in 14.2 are reversed or narrowed**: #18 and #20.

## Dependencies and release order

1. The upgrade of the `gateway` module on testnet. Gateways that don't list keep working.
2. Gateways list themselves and sign receipts. A follower that doesn't read receipts ignores the new fields.
3. Relays turn on `demand`, after the checkpoint indexer (7.5) exists.
4. The SDK verifies receipts. It accepts messages without them, so it can ship at any point after step 2.

## In this repo

- [ingest.rs](../../crates/server/src/ingest.rs): sign the receipt in the transaction that assigns `seq`, store it with the message, and put it in the feed item and the 202. Ed25519 is deterministic, so a retried transaction signs the same bytes.
- [feed.rs](../../crates/server/src/feed.rs): a follower per gateway, with a cursor each, beside the existing pump. Relayed items go into the `feed` table under their own subjects, so `/v1/feed` serves them with no change.
- [stream.rs](../../crates/server/src/stream.rs): `forward` skips any position at or before the last one sent. Items from several sources and from the chain arrive out of order, so it has to track positions sent per thread, and fill gaps. It also passes receipts through, and sends messages first seen sealed as `message` frames with `status: "sealed"`.
- [api.rs](../../crates/server/src/api.rs): `includes_unsealed` as in Decision 5.
- A new checkpoint indexer module, and a `list` command beside the existing gateway commands.
- Migrations: the gateway that accepted each message, its receipt and signature; quilts from other gateways; followed gateways and their cursors; equivocation proofs.
- [crates/server/README.md](../../crates/server/README.md): remove "following other gateways' feeds" from "Not built yet" once it is.

## Not decided here

- How proofs of equivocation are published: a feed subject, an API route, or only the operator's logs.
- Serving the feed over NATS (7.2 allows it). Signed items make an untrusted broker safe, but that's a separate decision.
- Whether the public gateway offers `all` mode, and how a relay prices serving threads homed elsewhere (7.7).
- Bonds, which would give receipts an enforcement venue (14.2 #8).
