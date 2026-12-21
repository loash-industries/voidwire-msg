# ADR 0004: A gateway mesh, with each home gateway as its threads' origin

| | |
|---|---|
| Status | Proposed |
| Date | 2026-12-20 |
| Changes | Spec 1.1, 4, 5.5, 5.12, 6.2, 7.1, 7.2, 7.5, 7.6, 8.1, 8.2, 9, 12, 13, 14.2, Appendices A and B, and `registry.md` |
| Depends on | A compatible upgrade of the `gateway` module on testnet. It doesn't need the checkpoint indexer of 7.5 |

## Context

The spec already lets any gateway serve any thread. The `live` role "may cover any other thread, from other gateways' feeds or from sealed quilts" (7.1), and M3 lists "feed following and relaying, chain backfill" (13). None of it is built. This gateway serves only threads homed here, and its history API says so: "It follows no other feeds yet" ([api.rs](../../crates/server/src/api.rs)).

Serving other gateways' threads runs into four gaps.

- **Nothing on chain says where a gateway is** (4). URLs travel off chain, and 14.2 #18 rules out a curated list.
- **Feed positions aren't signed.** Until its quilt is announced, a message's position and `received_at_ms` are "the gateway's word" (5.5). That's enough when a gateway follows the home gateway directly. Once gateways pass on what other gateways passed on, any hop can reorder a thread, or send a false copy first so that the honest one is dropped as a duplicate.
- **A gateway can't tell that it has every message.** `seq` is contiguous within a term (5.5), so a gap between two messages shows. Messages after the last one it holds don't. `includes_unsealed` (7.2) is a claim, "caught up with the feed", that the gateway making it has no way to check.
- **Nobody but the home gateway should have to hold a thread.** A first draft of this ADR had every relay follow and store the threads its readers use. Review found that each relay then made completeness claims it couldn't back: a backlog from before it started following, earlier terms after a thread moved, and items pruned before their messages sealed.

v0.4 removed receipts (1.2, 14.2 #20), because "senders lose signed proof of acceptance, which had no enforcement venue without bonds". That still holds for senders. What's new is a reader that needs the proof: a gateway that didn't get the message from the home gateway.

It doesn't change who writes. Each thread still has one home gateway, which alone accepts and sequences its messages (5.12).

## Decision

Listed gateways form a mesh. Each term's gateway is the **origin** for that term of the thread: the one node that must hold its data. The current home gateway holds every term.

A listed gateway signs a receipt for every message it accepts, numbered by a counter that runs across all of its threads. Every receipted message is pushed to the whole mesh as soon as it's accepted, before it's sealed. Each gateway decides for itself what to store. Whatever it doesn't store, it fetches when a reader asks: from the origin, from peers or from Walrus. It checks what it fetches, then caches it.

A gateway knows it has every message of a thread when two things hold. It has every `seq` up to the thread's last, and it has seen every receipt the origin issued up to a point in time.

### 1. Who holds what

| Node | Must hold | May |
|---|---|---|
| The thread's current home gateway | Every message of every term, sealed and unsealed, and the receipts it signed, for as long as their quilts are stored (7.6) | Serve from its own copy, or from Walrus for sealed messages |
| The gateway of an earlier term | Its term's messages until they're sealed and the term is final (Decision 6) | Keep serving them after that |
| Every other gateway | Nothing | Store any subset, evict anything, fetch on demand |
| Walrus | Sealed messages, until their quilt's end epoch | |

When a thread moves (5.12), the new home gateway copies the earlier terms from the old gateway, the mesh and Walrus. `set_gateway` is an admin's call, and the gateway it names never agreed to it, so the duty starts only when the new gateway accepts the thread's first message of its term. From then it must hold the earlier terms by the later of two times: when the old term is final (Decision 6), and 24 hours after that first acceptance. A gateway that never accepts a message for the thread has no duty for it. It refuses the thread as it may refuse any new thread (7.1), and the admins move it again. Messages the old gateway never published or sealed are exempt.

Today a home gateway must already serve the threads homed there (7.1). This adds the earlier terms, the public item endpoints (Decision 5) and thread heads (Decision 3).

### 2. Listing a gateway on its cap

A gateway lists itself by writing a `Listing` to its `GatewayCap` as the dynamic field `gateway.listing` (6.3). The listing holds the gateway's base URL, the public half of its feed key, and the address that listed it. See "Move package".

- **Finding a thread's gateway needs no events.** `Thread.gateways` names the cap, and a dynamic field's ID derives from its parent's ID and key. One more object read gives the listing.
- **Finding peers needs no indexer.** A gateway starts from peers its operator configures, and learns more from each peer's `mesh.peers` in `/v1/info` and from the listings of the threads it serves. A gateway that does index `GatewayListed` events can use them too.
- **Choosing peers resists eclipse.** At least one of a gateway's `mesh_degree` peers comes from its operator's configured list. The rest are chosen at random among listed gateways it has learned of, at most one per listing `owner`, and a gateway re-draws one of them every hour. Listings are cheap, so many hostile listings can take the random slots, but they can't take the configured one. They can't make a gateway's claims false either: it can only stall the watermark, and the gateway then fetches from the origin (Decision 6).
- **Listing is open and optional.** Any cap holder lists, at the cost of gas and the field's storage deposit. A gateway that doesn't list still conforms, but it isn't in the mesh, and its messages carry no receipts.
- **A listing counts only while its `owner` owns the cap.** A follower reads the cap's owner with the listing, in one multi-get. If the cap moves, through any package version's `transfer`, the old operator's listing stops counting at once, and no Move call is needed. A follower re-reads both on `GatewayTransferred`.
- **A follower checks the URL before it calls it.** It accepts only a bare origin: `https`, or `http` on localnet, with no user info, path, query or fragment. It refuses one that resolves to a private, loopback or link-local address. It connects to the address it checked, and doesn't resolve the name again for that connection, so DNS rebinding can't get around the check. It doesn't follow redirects. It then reads `/v1/info`, bounded at 64 KiB and 5 seconds, and checks that `gateway` is the listed cap. Other responses from a listed URL have their own bounds: a page of the item endpoints (Decision 5) at most 4 MiB and 30 seconds, and a chunk at most the size its signed envelope gives, within 60 seconds. The URL proof (7.2) is unchanged, and the SDK still checks it before publishing.
- **Listings are cached for at most 5 minutes.** A follower that indexes `GatewayListed` and `GatewayUnlisted` refreshes the listing on each event. Before refusing a signature, it always re-reads the listing.

### 3. Receipts, ticks and thread heads

A listed gateway signs three statements with its feed key:

```rust
struct Receipt {                 // one per accepted message
    version: u16,                // 1
    gateway: Address,
    owner: Address,              // the listing's owner when it was signed
    receipt_seq: u64,            // per gateway, 1, 2, 3, … across all its threads, no gaps
    thread_id: Address,
    term: u32,
    seq: u64,
    msg_id: [u8; 16],
    received_at_ms: u64,
    record_digest: [u8; 32],     // blake2b of the StoredMessage's encoded Record
    ext: Vec<Extension>,
}

struct Tick {                    // "nothing since", when the gateway is idle
    version: u16,                // 1
    gateway: Address,
    owner: Address,
    receipt_seq: u64,            // the last receipt_seq issued
    as_of_ms: u64,
    ext: Vec<Extension>,
}

struct ThreadHead {              // one thread's last seq, on request
    version: u16,                // 1
    gateway: Address,
    owner: Address,
    thread_id: Address,
    term: u32,
    last_seq: u64,               // 0 if the term has no messages yet
    receipt_seq: u64,            // the last receipt_seq issued when it was signed
    as_of_ms: u64,
    ext: Vec<Extension>,
}
```

Each statement is signed with Ed25519 over `blake2b("voidwire-msg/v1/<separator>" ‖ BCS(statement))`. The separators are `receipt`, `tick` and `thread-head`, and the key is the one in the gateway's listing. `thread_id` is in the clear in a receipt because an envelope's fixed prefix doesn't hold the thread (5.9). That lets a gateway bind the receipt to the feed subject without reading the envelope.

The gateway promises three things about `receipt_seq`:

- **It has no gaps.** It's assigned in the same transaction as `seq`, and commits happen in `receipt_seq` order. A rolled-back transaction gives its number back.
- **`received_at_ms` never decreases from one `receipt_seq` to the next.**
- **A tick's `as_of_ms` is at most the `received_at_ms` of every later receipt.** So a tick at `receipt_seq` F and time τ says that the gateway accepted nothing else before τ. A receipt says the same about its own `receipt_seq` and `received_at_ms`.

The gateway keeps these promises with one clock, `C`, stored with the counter: the latest of every `received_at_ms` and every tick `as_of_ms` it has signed. Receipts and ticks take their time the same way, while holding the counter's lock: read the wall clock as `now`, set the time to `max(now, C)`, and write it back to `C`. A gateway that reads the clock before taking the lock, or leaves ticks out of `C`, will sign a tick and a later receipt that contradict each other, and so prove itself a liar while being honest.

A receipt's time can end up later than the time at which ingest checked the message: by the wait for the lock, or by more after the wall clock steps back. The checks that depend only on time (the 5 minutes around `created_at_ms`, delegation expiry and whether the term is open) run again against the final `received_at_ms` inside the transaction. A message that fails them there is rolled back and refused with the error the same check gives at ingest (`expired`, or `wrong_gateway` for a closed term), and nothing is issued. So the time readers check (5.5) is always the time the gateway checked.

A `ThreadHead`'s `last_seq` and `receipt_seq` come from one consistent read: both under the counter's lock, or both in one snapshot. Suppose `last_seq` is read first and a commit lands before `receipt_seq` is read. Then the head pairs the old `last_seq` with the new `receipt_seq`, and that contradicts the receipt just committed. Conformance tests run ingest and heads at the same time to catch this.

A gateway publishes a tick on `voidwire-msg.v1.<gateway>.tick` whenever it has issued no receipt for `tick_interval_ms` (10 seconds, Appendix A). The term's gateway signs a `ThreadHead` on request. It may answer from a cache up to 1 second old.

Every statement names the listing's `owner`. Followers keep state, and judge contradictions, per gateway and owner. A new owner starts `receipt_seq` at 1. An owner never starts it again for the same cap: one that gets the cap back continues from where it stopped, or lists from a new address. So two statements with the same `receipt_seq` and different owners are never a contradiction, and any third party can tell them apart.

The receipt goes:

- in the `.msg` feed item, as `receipt` and `sig` beside the existing fields
- in the 202 answer to a submission, and in a 409 `duplicate`
- in `GET /v1/messages/{msg_id}`, in accepted items of `GET /v1/threads/{thread_id}/messages`, and in `/v1/stream` `message` frames
- in the item endpoints of Decision 5

Receipts stay off Walrus. Once a quilt is announced, the announcement vouches for the position, as today (5.5).

A receipt doesn't make a position final. It makes it the term gateway's signed word, and the quilt still wins (5.5). What it adds is proof. Any of these pairs of signed statements from one gateway and owner proves that the gateway lied:

- two receipts for one `(thread_id, term, seq)` with different `record_digest`
- two receipts for one `msg_id` at different positions
- two different receipts with one `receipt_seq`
- a receipt whose `receipt_seq` is above a tick's, with a `received_at_ms` below that tick's `as_of_ms`
- a `ThreadHead` with `last_seq` N at `receipt_seq` F, beside a receipt for that thread and term at `receipt_seq` F or below and a `seq` above N

**Rotating the feed key.** A gateway lists again with a new key, and `list` records the clock as `rotated_at_ms`. The previous key verifies receipts, ticks and thread heads timed at most 5 minutes after `rotated_at_ms`, by `received_at_ms` or `as_of_ms`. That covers the gateway switching keys once it sees its own transaction. The previous key keeps verifying those statements until 24 hours and 5 minutes after `rotated_at_ms`, by which time they're sealed. `list` refuses a new key while a previous key is still in its window, so there are never more than two. After a leak, `revoke_prev_feed_key` ends the previous key at once. Messages whose receipts it signed then show as unverified until they're sealed.

### 4. Pushing to the mesh

A mesh gateway subscribes to the whole feed, `voidwire-msg.v1.>`, of `mesh_degree` peers (4 by default) chosen as Decision 2 says. What a gateway relays goes into its own feed. So every receipted message reaches every mesh gateway, each by up to `mesh_degree` paths. It accepts subscriptions from any peer, within its limits.

A gateway replaces a peer that falls behind or goes away. It also replaces one that sends an item failing step 3, because that check depends only on the item's bytes, so an honest peer never forwards one. Steps 4 to 6 depend on the clock, on revocations and on the chain, and hops see those at different moments. Right after `revoke_prev_feed_key`, for example, every item in flight that the old key signed fails step 4 at the next hop. So an item failing steps 4 to 6 is discarded and its peer kept, unless more than 1% of the peer's items fail them over 10 minutes.

A gateway handles each `.msg` item the same way, wherever it came from:

1. Parse the subject's gateway `G` and thread `T`.
2. If it has already handled a receipt with these exact bytes and signature, stop. It doesn't verify a duplicate.
3. Check that the receipt decodes, names `G` and `T`, and matches the item's `position`, and that `record_digest` is the digest of the item's `record`.
4. Verify `sig` against `G`'s listing, as Decision 3 says, and check that the listing's `owner` owns the cap and is the receipt's `owner`. On a failure, read both again before refusing.
5. Check that `G` is `Thread.gateways[term].gateway` for `T`, and that the term was still open at `received_at_ms` (5.12). The check uses a Thread read no earlier than 5 minutes before `received_at_ms`. A term closes 5 minutes after the next one starts, so such a read always shows the next term if one had closed this one. A cached Thread that's older is read again first. A gateway that follows `GatewayChanged` can keep its cache fresh that way, and so reads less. Either way it reads again before refusing an unknown term.
6. Check that `received_at_ms` is at most 5 minutes ahead of the clock and at most 24 hours and 5 minutes behind it. Older items are fetched (Decision 5), never relayed. That bounds what a gateway has to remember to stop loops.
7. If it holds a different receipt for the same `receipt_seq` or the same position, keep both as proof, and forward nothing more for that position.
8. If `G` is over its record budget (Decision 8), relay only the receipt, as a `.receipt` item (below), and store the record only if this gateway serves `T` to readers. The receipt still counts in step 9, so watermarks keep moving downstream, and a gateway that serves `T` fetches the record by position. If `G` is also over its receipt budget, drop the item. That leaves a gap that the next gateways fill from `G`, so the receipt budget is set well above normal traffic.
9. Record the receipt (Decision 6). Append the item, or the `.receipt` item, to the gateway's own feed **under the same subject with the same data**. Store the record if its policy keeps `T`, and deliver it to `T`'s stream subscribers.

**Order on the feed.** 7.1 promises a thread's `.msg` items in `seq` order, and items arriving by several paths can come out of order. So a gateway appends a thread's item at `(term, seq)` only after the one at `seq - 1`, once it has appended any item of that thread and term. It holds back an item that arrives early for up to 5 seconds, then fetches what's missing (Decision 5) and appends both in order. `.receipt` items follow the same order, sharing one sequence with `.msg` items.

**Receipt-only items.** `voidwire-msg.v1.<gateway>.thread.<thread_id>.receipt` carries `{ "position": "1.41", "receipt": "...", "sig": "..." }`. A gateway handles it like a `.msg` item, except that step 3 can't check `record_digest`. That check happens when the record is fetched. Followers that don't know the subject ignore it (7.2).

A gateway checks a tick's signature as in step 4, and forwards it if it's newer than the last tick it forwarded for that gateway and owner.

`.sealed` and `.quilt` items are hints. A gateway forwards one, and acts on it, only after checking every field against the `QuiltSealed` event, read by `tx_digest`, and against the quilt's `quilt.meta` (Decision 7). It deduplicates only items it has checked. Checked contents are unique per key, so a false hint that arrives first can't block the honest one.

An unlisted gateway's items carry no receipt, and don't enter the mesh.

### 5. Storing, fetching and caching

What a gateway stores is its own choice. It advertises it as `mesh.store` in `/v1/info`, either `all` or `partial`, so peers know whom to ask.

When a reader asks for something it doesn't hold, a gateway fetches it. A sealed message comes from Walrus first, found through the quilt chain (5.11). Walrus is authoritative for it and costs no gateway anything. Anything Walrus doesn't answer, and every unsealed message, comes from these gateways in order:

1. The term's gateway, which holds its term until the term is final (Decision 1).
2. The current home gateway, which holds every term.
3. Mesh peers, those with `mesh.store` `all` first.

Every answer is checked the same way: by its receipt if it's unsealed, and by its quilt if it's sealed (Decision 7). A gateway never takes "don't have" from any source as an answer to whether a message exists. What it fetches, it may cache and evict as it likes. Evicting a thread costs only that thread's completeness (Decision 6), which the gateway gets back on its next fetch.

These endpoints need no auth. They return what the feed and the quilts already make public (14.2 #5, #19).

| Method | Path | Returns |
|---|---|---|
| GET | `/v1/feed/items?gateway=0x…&after=<receipt_seq>&limit=500` | `G`'s receipted items in `receipt_seq` order. `G` serves its own for at least 7 days after issuing them. Any other gateway serves what it holds, with `through`: the last `receipt_seq` up to which it holds every item |
| GET | `/v1/feed/threads/{thread_id}/items?term=1&after=40&limit=200` | A thread's items by position, each with its record and receipt, and where it's sealed once it is |
| GET | `/v1/feed/threads/{thread_id}/head?term=1` | A `ThreadHead`. The term's gateway signs a fresh one. Any other gateway returns the newest it holds |
| GET | `/v1/messages/{msg_id}/chunks/{index}?gateway=0x…` | A chunk of an unsealed message from another gateway, if this one holds it. Checked against the chunk digests in the signed envelope |

An item, in both item endpoints:

```json
{ "position": "1.41", "record": "<base64url Record>", "chunks": [4194304],
  "receipt": "<base64url BCS Receipt>", "sig": "<base64url 64 bytes>",
  "sealed": { "blob_id": "...", "quilt_patch_id": "...", "slot": { "pack": 3, "index": 12 }, "tx_digest": "..." } }
```

`sealed` is absent until the message is sealed. A receipt is absent only on a sealed message that was accepted before its gateway listed.

The history API, `GET /v1/threads/{thread_id}/messages`, still needs membership. It's the reader's interface, and it's where a gateway may charge (7.7). For a thread homed elsewhere, it answers from what the gateway stores or fetches.

### 6. Knowing you have every message

A mesh gateway keeps three things for each origin `G`, whether or not it stores any of `G`'s messages:

- **What it has seen**: every receipt of `G` it has handled in the last 24 hours and 5 minutes, by `receipt_seq` and position. This is what stops loops, and what step 7 of Decision 4 compares against.
- **A watermark**: `W(G)`, the highest F for which it has checked every receipt of `G` from its starting point through F. Its time `τ(G)` is the later of receipt F's `received_at_ms` and the `as_of_ms` of any tick of `G` at F. A hole stops the watermark, and the gateway fills it from `/v1/feed/items`, at peers first and then at `G`.
- **An index**: for every thread `G` has issued a receipt for, the last `(term, seq)` and its `receipt_seq`. The gateway keeps an entry for at least 24 hours and 5 minutes, and for as long as it serves the thread.

**A term's head.** A gateway knows the last `seq` L of thread `T` in term t as of `τ(G)` when it has a starting point at some `receipt_seq` F0 and has checked every receipt of `G` from F0 + 1 through `W(G)`. The starting point is either a `ThreadHead` for `T` and t at F0, or `T`'s entry in its index, since a receipt is a head at its own `receipt_seq`. L is then the highest `seq` among `T`'s receipts after F0, or the starting point's if there are none.

**A final term.** A closed term t is final at a gateway when its `τ(G_t)` is past the term's close, 5 minutes after the next term's `started_at_ms`. Every receipt in the term then sits at or below the watermark, so L is final. If `G_t` has no listing that counts, or nobody's `τ(G_t)` has passed the close by then, the term is final 24 hours and 5 minutes after the close, when no quilt can add to it (5.12). L is then the last sealed `seq`, and anything accepted but never sealed is what senders resubmit. The term's gateway may sign a `ThreadHead` with `as_of_ms` past the close. The current home gateway keeps it with the term's messages, as the term's final head.

**Complete.** A gateway has thread `T` complete through position p, as of τ, when for every term of `T`:

- it knows the term's last `seq` L, and the term is final unless it's the current one
- it holds every `seq` from 1 to L, each one checked by its receipt or by its quilt

p is the current term's L, and τ is `τ` of the current term's gateway.

For example, gateway P holds `T` through 0.40 at `receipt_seq` 900. The mesh brings `G`'s receipts 901 to 950. Two of them are `T`'s, at 0.41 and 0.42, and 922 is missing. P's watermark stops at 921 until P fetches 922 from a peer, and then it moves to 950. P has `T` complete through 0.42, as of 950's `received_at_ms`. Ten quiet seconds later a tick at 950 arrives, and P is complete through 0.42 as of the tick's `as_of_ms`.

**Outside the mesh.** A gateway that isn't in the mesh, or that meets a thread it has no starting point for, asks the term's gateway for a `ThreadHead`. It fetches by position up to `last_seq`, and is complete as of the head's `as_of_ms`. It repeats that to stay current.

**After downtime.** A gateway fetches `G`'s receipts after `W(G)` from `/v1/feed/items`. If nobody holds them any more, it starts again: it drops `W(G)` and its starting points for `G`'s threads, and asks for `ThreadHead`s for the threads it serves.

**When the origin is unreachable**, peers can still advance the watermark. If nothing advances it, τ stays where it is, and the gateway's claim gets older instead of becoming false.

**What a reader sees.** The history API replaces `includes_unsealed` with:

```json
"complete": { "through": "1.57", "as_of_ms": "1797620400000",
              "head": "<base64url BCS ThreadHead or Receipt>", "sig": "<base64url 64 bytes>" }
```

`complete` is absent when the gateway can't make the claim. The reader can check that it got every `seq` up to `through`, each with a receipt or a seal, and that `head` is signed by the term's gateway. The reader can't check "nothing after `through` until `as_of_ms`" beyond the head's own time. Past that time it rests on the serving gateway's watermark. A reader that needs more asks the term's gateway for a `ThreadHead` itself. `includes_unsealed` stays for older clients. It's true when `complete` is present and its `as_of_ms` is within 30 seconds of now.

**A home gateway's own threads.** The home gateway knows its own current term without any statement, so it always gives `complete` for its threads, signed or not. A listed home gateway includes a fresh `ThreadHead`. An unlisted one has no feed key, so it leaves out `head` and `sig`, and readers take the claim on its word, as they take all of an unlisted gateway's unsealed positions. `includes_unsealed` stays true for a home gateway's own threads, as today. Other gateways can't make a claim about the current term of a thread homed at an unlisted gateway. They serve what they have without `complete`, and are complete for that thread's earlier terms only.

### 7. Sealing

A gateway learns that a quilt holding thread `T` was announced from a hint it has checked (Decision 4), or from the chain. Then:

1. It reads the `QuiltSealed` event by `tx_digest` and the quilt's `quilt.meta`, and compares them (5.8). It takes `T`'s `ThreadEntry`, and drops it if the Thread doesn't name the event's gateway for that term (5.5).
2. For each message in the entry that it holds, it compares `msg_id` at that `seq`. When it reads the pack, it also compares each record's digest with the receipt it holds. On a mismatch the quilt wins. The gateway replaces its copy, keeps the receipt as proof, and sends the sealed copy to stream subscribers.
3. It marks the messages sealed, with their location, and only then sends `sealed` frames to `T`'s subscribers.

The SDK marks an outbox entry sealed only on a `sealed` frame from the term's gateway, over a connection whose URL proof it checked, or once it has checked the quilt itself.

### 8. Limits

- **Two relay budgets per origin** (Appendix A), within a total per gateway. A record budget, in items and bytes per minute: over it, a gateway relays receipts only (Decision 4, step 8). A receipt budget, in items per minute, set well above normal traffic: over it, the gateway drops items, and gateways after it fetch the gap from the origin. When the total runs short, a gateway first serves origins whose threads its readers use, then origins its operator allows, then the rest by how many reader fetches their threads drew in the last day. Listing early buys no priority.
- **`max_origins`**, 256 by default, ranked the same way and re-ranked hourly. Origins beyond it aren't relayed, and their threads are served as "Outside the mesh" (Decision 6). A deny list removes others.
- **Peers.** Replaced as Decision 4 says: at once for a failure of step 3, and only above a failure rate for steps 4 to 6.
- **Fetching.** The item endpoints are rate limited per caller. A gateway asks at most 3 gateways per miss, in the order of Decision 5, after Walrus for a sealed message. It remembers for `tick_interval_ms` that a position beyond a fresh head's `last_seq` doesn't exist yet.

### 9. Clients

- The SDK keeps each message's receipt in its outbox. A message that doesn't seal within `max_wait_ms` plus grace is reported with its receipt, as signed proof that the gateway took it (8.1).
- The SDK needs a valid receipt for every accepted message it gets from a gateway other than the term's gateway. A message without one shows as unverified, not as accepted. From the term's gateway itself, over a connection whose URL proof it checked, the SDK verifies a receipt when one is present.
- The SDK discards a frame whose receipt fails, and reports the gateway that served it.
- The SDK uses `complete` to show how current a thread is, and may fetch a `ThreadHead` from the term's gateway to confirm.
- The SDK marks outbox entries sealed only as Decision 7 says.
- The SDK may read a thread from several gateways at once, and merge by position.
- When a thread moves, the SDK can take the new gateway's URL from its listing, beside the existing sources (5.12). It still checks the URL proof before publishing.

## Move package

In the `gateway` module, as a compatible upgrade (6.3):

```move
/// The value of the dynamic field `gateway.listing` on a GatewayCap.
public struct Listing has store, drop {
    owner: address,                    // who listed. Counts only while this address owns the cap
    url: String,                       // base URL, in the UrlProof form (7.2)
    feed_key_scheme: String,           // "ed25519" in v1
    feed_key: vector<u8>,
    prev_feed_key: Option<vector<u8>>,
    rotated_at_ms: u64,                // when feed_key replaced prev_feed_key
    prev_until_ms: u64,                // prev_feed_key verifies until then. Set to the clock on revoke
    listed_at_ms: u64,
}

public struct GatewayListed has copy, drop {
    gateway: ID,
    owner: address,
    url: String,
    feed_key_scheme: String,
    feed_key: vector<u8>,
    prev_feed_key: Option<vector<u8>>,
    rotated_at_ms: u64,
    prev_until_ms: u64,
    listed_at_ms: u64,
}

public struct GatewayUnlisted has copy, drop {
    gateway: ID,
    unlisted_at_ms: u64,
}
```

| Function | Caller | Effect |
|---|---|---|
| `list(cap, url, feed_key_scheme, feed_key, clock, ctx)` | Cap holder | Creates or replaces the listing, with `owner` set to the sender. A new key moves the old one to `prev_feed_key` (Decision 3). Emits `GatewayListed` |
| `revoke_prev_feed_key(cap, clock)` | Cap holder | Ends `prev_feed_key` at once. Emits `GatewayListed` |
| `unlist(cap, clock)` | Cap holder | Removes the listing. Emits `GatewayUnlisted` |
| `listing(cap)` | Anyone | Returns `Option<Listing>`'s fields, for other packages |

`transfer` is unchanged. A listing left behind on a moved cap doesn't count, because its `owner` no longer owns the cap (Decision 2).

Every mutating function checks the cap's version (6.3). `list` refuses:

- a URL over 256 bytes, or one that doesn't start with `https://` or `http://`
- a scheme other than `ed25519`, or an `ed25519` key that isn't 32 bytes
- a new key while `prev_feed_key` is set and `prev_until_ms` hasn't passed

Followers check the rest of the URL themselves (Decision 2).

## Alternatives

- **Relays that follow and store the threads their readers use.** That was this ADR's first draft. Each relay claimed completeness it couldn't check, and following implied an obligation to keep data. Here only the origin must hold anything, and completeness follows from signed counters.
- **Thread heads only, with no gateway-wide `receipt_seq`.** That's simpler. But a gateway would have to poll the origin per thread to stay current, so the origin's load grows with gateways times threads. And no gateway could stay complete while the origin was unreachable.
- **A hash chain over the origin's feed instead of a counter.** It detects gaps just as well, and a gap stops completeness in either design. The difference is that a receipt is checked on its own, as it arrives, while a chained item can't be checked until the next signed head covers it.
- **Lazy push everywhere**: send receipts eagerly, and records only on request. It cuts the mesh's bandwidth by about 85%, but every gateway that stores a thread pulls each record separately. This ADR uses it only for origins over their record budget (Decision 4, step 8). Using it always is kept for later (Not decided here).
- **Random gossip fan-out instead of fixed peer subscriptions.** Fixed subscriptions reuse `/v1/feed` as it is, and need no new transport.
- **Removing the listing in `transfer`**, as the first draft did. Older package versions' `transfer` stays callable and skips the removal. `transfer` has no `Clock` for the event, and a compatible upgrade can't add one. The `owner` check needs no change to `transfer`.
- **Signing with the cap owner's key.** That key is in a KMS (7.4), so signing would add a KMS call to every send. A separate feed key keeps the cap key's exposure where it is.
- **A feed key delegated off chain**, signed by the cap owner like the URL proof. It needs no Move change. But a follower reads the cap from Sui anyway, rotation history would have to be gossiped, and the URL would stay off chain. It's kept in reserve in case the upgrade is unwelcome.
- **A shared `GatewayRegistry` object.** It needs a new shared object, and it looks like the curated list #18 rules out.

## Spec changes

| Section | Change |
|---|---|
| 1.1 Changes | Listed gateways form a mesh. The term's gateway is the origin and the only node that must hold the thread. Receipts, ticks and thread heads. Gateways can tell when they hold every message |
| 4 Architecture | A gateway may say where it is in its listing. The flowchart shows the mesh, and the home gateway as origin |
| 5.5 Stored messages | Listed gateways sign a `Receipt` for every accepted message (Decision 3). Positions stay provisional until sealed, and the quilt wins. Contradicting statements prove misbehavior. `received_at_ms` is the time the gateway checked the message. Replace "the sender holds no signed proof of acceptance" |
| 5.12 Home gateways | Once it accepts the thread's first message, the new home gateway holds earlier terms by the later of the old term's finality and 24 hours (Decision 1). When a term is final (Decision 6). The new gateway's listing is a source for its URL |
| 6.2 gateway | `Listing`, `list`, `revoke_prev_feed_key`, `unlist`, `listing`, `GatewayListed`, `GatewayUnlisted` |
| 7.1 Roles and conformance | The origin's duties (Decision 1). A listed gateway signs receipts, ticks and thread heads, and keeps `receipt_seq`'s promises. A mesh gateway follows Decision 4, and never relays a `.msg` item without a valid receipt |
| 7.2 API | `receipt` and `sig` wherever an accepted message appears. The item and head endpoints, `?gateway=` on chunks, `complete` in history, and the `.tick` and `.receipt` subjects. Relayed `.msg` and `.receipt` items keep `seq` order per thread. `mesh` in `/v1/info`, `{ "member": true, "peers": ["0x…"], "store": "all" }`, which replaces `feed.relays`. `.sealed` and `.quilt` are hints |
| 7.5 Indexer | Optional for the mesh. When present, it follows `GatewayListed`, `GatewayUnlisted` and `GatewayTransferred` |
| 7.6 Retention | The home gateway's duty to hold every term of its threads |
| 8.1 Sending | The outbox keeps receipts, reports unsealed messages with them, and marks entries sealed only as in Decision 7 |
| 8.2 Reading | Receipts are required from gateways other than the term's. `complete`. Reading from several gateways |
| 9 Security | The parties and threats below |
| 12 Testing | Vectors for receipts, ticks and thread heads. Mesh conformance: a forged receipt, a wrong term, a closed term, a key inside and outside its rotation window, each kind of contradiction, a loop, a filled gap, completeness across a move, and a false `.sealed` hint. Ingest under load with ticks and heads requested at the same time, which must never produce a contradiction. Relaying through a revocation without dropping honest peers. A relayed feed that stays in `seq` order when items arrive out of order |
| 13 Milestones | M0 adds the vectors and separators. M3 adds listing, receipts, the mesh and completeness. M4's thread moves include copying earlier terms |
| 14.2 Decided | #18: no curated list, but gateways may list themselves. #20: receipts return, signed with a listed feed key, and senders get them too. New #31: the gateway mesh, by this ADR |
| Appendix A | Rotation overlap 5 minutes. Previous key valid 24 hours 5 minutes. Listing URL 256 bytes. Listing cache 5 minutes. Thread read at most 5 minutes before a receipt's `received_at_ms`. `/v1/info` from a listed URL 64 KiB and 5 seconds; item pages 4 MiB and 30 seconds; chunks their envelope size and 60 seconds. `tick_interval_ms` 10 seconds. Relay window 24 hours 5 minutes. Out-of-order hold 5 seconds. Own receipts served for 7 days. `mesh_degree` 4, at least one configured, one random peer re-drawn hourly. `max_origins` 256, re-ranked hourly. Record budget per origin, 6,000 items and 30 MB a minute. Receipt budget per origin, 60,000 items a minute. Peer replaced above 1% failures of steps 4 to 6 over 10 minutes |
| Appendix B | Domain separators `receipt`, `tick` and `thread-head` |
| `registry.md` | Dynamic field `gateway.listing` on `GatewayCap`. Feed key schemes: `ed25519`. The `.tick` and `.receipt` subjects. The new item fields. `mesh.store` values `all` and `partial` |

### Security (9)

New parties:

| Party | Can | Can't |
|---|---|---|
| Mesh gateway, relaying or serving threads homed elsewhere | Withhold or delay items. Claim to be complete when it isn't. See everything public | Give a message a position its term's gateway didn't sign. Hide a gap from a gateway or reader that checks `seq` and `receipt_seq` |
| Holder of a leaked feed key | Sign false provisional positions, ticks and heads for that gateway until the key is revoked | Announce quilts, forge messages, or change a sealed position |

Threats and mitigations:

| Threat | Mitigation |
|---|---|
| A gateway invents or reorders unsealed positions | Every hop and the SDK check receipts |
| A gateway sends a false copy first | Items are checked before they're deduplicated, so a false copy is never the first to count |
| A gateway drops the receipt to skip the check | The SDK shows an accepted message without a receipt as unverified, unless it came from the term's gateway itself |
| A false `.sealed` hint names messages that aren't sealed | Gateways check hints against the chain before acting on them. The SDK clears its outbox only as in Decision 7 |
| The term's gateway signs two messages at one position, or contradicts its own tick or head | The pair of signed statements proves it (Decision 3) |
| A peer withholds items | Gaps in `receipt_seq` stop the watermark. The gateway fetches from the origin or other peers |
| A serving gateway claims to be complete when it isn't | The claim is backed only as far as the head it includes. The SDK can ask the term's gateway for a head |
| The origin withholds from everyone | It could as easily refuse to accept. Sealed messages come from Walrus, and admins move the thread |
| Many listed gateways, to flood the mesh | Record and receipt budgets per origin, `max_origins` ranked by reader demand rather than listing age, a deny list, and gas and a storage deposit per listing |
| Many listed gateways, to eclipse one | At least one configured peer, one random peer per owner, re-drawn hourly. An eclipse stalls the watermark, and the gateway fetches from the origin, so its claims get older without becoming false |
| An origin over budget turns relays into a pull flood on itself | Over the record budget, receipts are still relayed, so watermarks keep moving and only gateways that serve a thread fetch its records |
| A listing whose URL points into a follower's network | Followers accept only public https origins, pin the address they checked, and follow no redirects (Decision 2) |
| A leaked feed key | List a new key and revoke the old one. The events carry both, and caches last at most 5 minutes. The quilt still wins |
| The old operator keeps the feed key after the cap moves | A listing counts only while its `owner` owns the cap |
| Items looping between gateways | Each gateway remembers what it has seen for 24 hours and 5 minutes, and never relays items older than that |

Two rows change. "Relay or follower lying about unsealed positions" becomes receipts, with "provisional until sealed" as the fallback for unlisted gateways. "Home gateway refuses to serve reads" adds mesh peers and the item endpoints.

## Consequences

**What gets better**

- Any gateway can serve any thread live, and knows, and can say, how complete its copy is and as of when.
- Only the origin has to hold a thread. Following the mesh carries no duty to store.
- Completeness can be checked from signed data, and it holds up while the origin is unreachable, as long as peers deliver.
- A gateway that equivocates is caught before it seals, not only after.
- Senders hold signed proof of acceptance again.
- A moved thread's new gateway URL is on chain, in the listing.
- No checkpoint indexer is needed: a gateway reads listings, caps and Threads by ID when it needs them, and following events only saves reads. The transport can't affect what a gateway accepts, so a shared NATS cluster could carry the mesh later.

**What it costs**

- **A Move upgrade**: one struct, two events and four functions. `transfer` is unchanged.
- **A second key per gateway.** The feed key signs every accepted message and every tick, so it lives on the gateway host, not in the KMS.
- **About 340 bytes per `.msg` item and per 202**: a 175-byte receipt and a 64-byte signature, in base64url, with their keys. That's about 15% of a typical item. Quilts don't grow.
- **Bandwidth.** Every mesh gateway receives the whole network's receipted messages, once per peer. A typical item is about 2.4 KB plus the receipt, so at 2.5 million messages a day across the network that's about 7 GB a day per copy, and about 27 GB a day at `mesh_degree` 4.
- **A day of the network's feed in every mesh gateway's database.** Relaying appends each item to the gateway's own feed, so it writes about 7 GB a day and keeps it for its feed retention, whether or not it stores the threads. Storing records beyond that is optional.
- **Memory per mesh gateway**: 24 hours of seen receipts and the thread index, about 250 MB at 2.5 million messages a day.
- **Thread reads.** Without `GatewayChanged`, a gateway reads each active thread's Thread object about once every 5 minutes (Decision 4, step 5).
- **One counter for all of a gateway's commits.** `receipt_seq` serializes them on one row, as `feed_counter` already does in this server. Chunks are written before the lock is taken (see "In this repo"), so the lock is held only for the message row, the signature and the feed item.
- **More for the home gateway**: earlier terms after a move, the item and head endpoints, and receipts kept 7 days.
- **Unlisted gateways lose reach.** Their unsealed messages show as unverified when another gateway serves them.
- **Two decisions in 14.2 are reversed or narrowed**: #18 and #20.

## Dependencies and release order

1. The upgrade of the `gateway` module on testnet. Gateways that don't list keep working.
2. Gateways list themselves, sign receipts and ticks, and serve the item and head endpoints. Followers that don't know the new fields and subjects ignore them.
3. Gateways join the mesh.
4. The SDK verifies receipts, and requires them from gateways other than the term's once step 2 has shipped.

## In this repo

- [ingest.rs](../../crates/server/src/ingest.rs) `commit`, in this order within the transaction:
  1. Insert the chunks first, with `ON CONFLICT DO NOTHING`, before any counter lock, so attachment writes never hold up other commits. `chunks` has no foreign key to `messages`, and the `messages` insert still decides duplicates.
  2. Take `seq` from `thread_terms`, as today.
  3. Lock the new `receipt_counter` row, which holds `receipt_seq` and the clock `C` (Decision 3). Read the wall clock, set `received_at_ms` to `max(now, C)`, take the next `receipt_seq`, and write both back. Today `now` is read before the transaction ([ingest.rs:366](../../crates/server/src/ingest.rs#L366)), outside any lock, so it doesn't follow commit order.
  4. Run the time-only checks again against that `received_at_ms` (Decision 3), and roll back if they fail.
  5. Build the Record, insert the message, sign the receipt and store it with the message.
  6. Append the feed item, with the receipt, through `feed_counter`, which stays last. Put the receipt in the 202 and the 409 too.
  - Ed25519 is deterministic, so a retried transaction signs the same bytes.
- [feed.rs](../../crates/server/src/feed.rs):
  - A tick task. It locks `receipt_counter`, sets `as_of_ms` to `max(now, C)`, writes that back to `C`, and signs it with the counter's `receipt_seq`.
  - Thread heads read `last_seq` and `receipt_seq` under the same lock, or in one `REPEATABLE READ` snapshot.
  - Peer subscriptions with Decision 4's checks and peer rules, plus the seen set, watermarks and thread index.
  - Relaying that holds a thread's early items back and appends in `seq` order, and `.receipt` items for origins over their record budget.
  - `prune` keeps this gateway's own items as long as Decision 1 needs, and prunes relayed items freely. Today it deletes everything older than `feed_retention`.
- [api.rs](../../crates/server/src/api.rs): the item and head endpoints, `complete`, and receipts in history and in `GET /v1/messages/{msg_id}`. History for threads homed elsewhere comes from what the gateway stores or fetches.
- [stream.rs](../../crates/server/src/stream.rs): pass receipts through, send `sealed` frames only after Decision 7's check, and order positions per thread across sources.
- [db.rs](../../crates/server/src/db.rs):
  - `messages` is keyed by `msg_id` alone, and `existing()` in ingest.rs looks it up alone, but a `msg_id` is unique only per gateway (5.1). Keep other gateways' messages in their own table, keyed by `(gateway, thread_id, term, seq)`, so that duplicate checks see only this gateway's own messages.
  - New tables: `receipt_counter`, receipts, the seen set, watermarks, the thread index, peers and proofs.
- [client.ts](../../sdk/ts/src/client.ts):
  - `onSealed` marks outbox entries sealed on any gateway's `sealed` frame. Restrict it as in Decision 7.
  - Verify receipts, and read `complete`.
- A `list` subcommand beside `mint-cap` in [main.rs](../../crates/server/src/main.rs), and `list` and `read_listing` in [crates/chain/src/gateway.rs](../../crates/chain/src/gateway.rs).
- [crates/server/README.md](../../crates/server/README.md): remove "following other gateways' feeds" from "Not built yet" once it's built.

## Not decided here

- How proofs of misbehavior are published: a feed subject, an API route, or only the operator's logs.
- Lazy push for every origin, not only those over budget, and whether `partial` gateways advertise which threads they hold, for example as a Bloom filter in `/v1/info`.
- Serving the mesh over NATS (7.2 allows it).
- Who pays to keep a moved thread's earlier terms after their quilts' end epochs, since the new home gateway doesn't own those Blobs (7.6).
- How a gateway prices serving threads homed elsewhere (7.7).
- Bonds, which would give receipts and the other signed statements an enforcement venue (14.2 #8).
