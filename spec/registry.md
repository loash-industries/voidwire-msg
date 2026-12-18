# Quilt Relay registry

This lists every name the protocol defines, and the identifiers that are frozen. Section numbers point at [the spec](quilt-relay-spec.md), Draft v0.4.

## What names are for

A name picks a kind of thing: a record type, content kind, extension, auth type, principal type, filter type, cipher, compression method, thread scope, renewal policy or error code. Names never identify a particular thread, channel, message or gateway. Those are Sui object IDs and random message IDs (spec 5.1), and they appear in feed subjects as `0x` hex.

This file lives in the shared spec repo, which will be public. The repo's maintainers approve every new dot-free name.

## Rules for names

- A name matches `[a-z0-9][a-z0-9._-]*` and is at most 64 bytes. Every such name is also valid inside a NATS subject, where its dots become token separators.
- Names without a dot belong to this registry. They're added by a pull request to this file that the spec repo's maintainers approve, with a layout, test vectors in `spec/vectors/<namespace>/<name>/<version>/` and a spec change if needed.
- Anyone may use a reverse-DNS name with at least one dot, such as `com.example.poll` or `xyz.triex.fleet-ping`, without registering it. Use a domain you control. Well-known ones may be listed at the end of this file for discovery.
- A name's meaning never changes once published. A layout changes only by a new version number of the same name (5.9).
- A name that is withdrawn stays reserved. It's never reused.

Status values: **v1** is in the first release, **reserved** is defined for later, **withdrawn** is retired and stays reserved.

## Record types (`Record.type`, 5.6)

| Name | Version | Struct | Patch name | Status |
|---|---|---|---|---|
| `message` | 1 | `StoredMessage` | base64url(`msg_id`) | v1 |
| `chunk` | 1 | `AttachmentChunk` | base64url(`msg_id`).index | v1 |
| `meta` | 1 | `QuiltMeta`, with a frozen link prefix through `threads` | `~meta` | v1 |
| `dir` | 1 | `Directory`, one per bucket, with a frozen link prefix through `threads` | `~dir.<bucket>` | v1 |

## Content kinds (`Content.kind`, 5.3)

| Name | Version | Struct | Status |
|---|---|---|---|
| `text` | 1 | `Text { format, text, attachments, mentions }` | v1 |
| `edit` | 1 | `Edit { target, text, attachments }` | reserved, phase 2 |
| `redact` | 1 | `Redact { target }` | reserved, phase 2 |
| `reaction` | 1 | `Reaction { target, emoji, add }` | reserved, phase 2 |
| `thread-meta` | 1 | `ThreadMeta { name, topic }` | reserved, phase 2 |

## Text formats (`Text.format`, 5.3)

| Name | Meaning | Status |
|---|---|---|
| `plain` | Plain UTF-8 text | v1 |
| `markdown` | CommonMark | v1 |

## Extensions (`Extension.name`, 5)

No extensions are registered in v1. Extension names share one namespace across every struct that has an `ext` list, so a name always means the same thing.

## Principal types (`Principal.type`, 5.3)

| Name | `id` | Tag class | Status |
|---|---|---|---|
| `address` | 32-byte Sui address | `tag/address` | v1 |
| `ou` | 32-byte Armature OU object ID | `tag/ou` | v1 |

A new principal type gets its own tag class, `tag/<type>`, with its ID layout listed here (5.7).

## Auth types (`Auth.type`, 5.2)

| Name | Struct | Signs | Status |
|---|---|---|---|
| `seal-session` | `SessionAuth { delegation: SealDelegation, signature }` | The envelope digest, with the Seal session key. The wallet signed Seal's session key message. SDK default | v1 |
| `session` | `SessionAuth { delegation: Delegation, signature }` | The envelope digest, with the session key. The wallet signed the Quilt Relay delegation text | v1 |
| `wallet` | `WalletAuth { signature }` | The envelope digest as a Sui personal message | v1 |

`RequestAuth.auth_type` takes `seal-session` or `session` (7.2).

The Seal session key message that `seal-session` verifies is the one produced by the Seal SDK version pinned here at M0, with its test vectors. Pinned version: to be set in M0.

## Session key schemes (`Delegation.session_key_scheme`, `SealDelegation.session_key_scheme`, 5.2)

| Name | Public key | Signature | Status |
|---|---|---|---|
| `ed25519` | 32 bytes | 64 bytes | v1 |

## Ciphers (`Envelope.cipher`, 5.3)

| Name | Key | Nonce | Notes | Status |
|---|---|---|---|---|
| `aes-256-gcm` | 32 bytes | 12 bytes | 16-byte tag appended to the ciphertext | v1 |

## Compression (`Envelope.compression`, 5.3)

| Name | Notes | Status |
|---|---|---|
| `none` | Content is sent as is | v1 |
| `zstd` | zstd frame, optionally with the dictionary in `Envelope.dict` | v1 |

## Filter types (`Filter.type`, `QuiltSealed.filter_type`, 5.7)

| Name | Struct | Status |
|---|---|---|
| `bloom` | `BloomFilter { k, salt, bits }` | v1 |
| `binary-fuse` | To be defined | reserved, phase 2 |

## Thread scopes (`Thread.scope`, 6.1)

| Name | `scope_data` | Approve function | Status |
|---|---|---|---|
| `members` | Empty | `seal_approve` | v1 |
| `ou` | 32-byte Armature OU object ID. Board-governed OUs only | `seal_approve_ou` | v1 |

A scope for OUs governed by delegated voting, where members are those whose voting power is at least a threshold the OU sets, is planned. Its name and `scope_data` are assigned when Armature exposes voting power on chain.

## Renewal policies (`/v1/info` `sealing.renewal`, 7.6)

| Name | Meaning | Status |
|---|---|---|
| `none` | Quilts expire after `retention_epochs` | v1 |
| `forever` | Every quilt is renewed before it expires | v1 |
| `until <date>` | Quilts are renewed until the ISO 8601 date | v1 |
| `paid` | A quilt is renewed while any thread in it has paid for longer retention | v1 |

## Gateway roles (`/v1/info` `roles`, 7.1)

| Name | Endpoints | Status |
|---|---|---|
| `ingest` | `POST /v1/messages`, `GET /v1/messages/{msg_id}`, chunks, `GET /v1/feed` | v1, required |
| `live` | `GET /v1/stream`, `GET /v1/threads/{thread_id}/messages` | v1, required |
| `seal` | None | v1, required |
| `sponsor` | `POST /v1/sponsor` | v1 |
| `index` | `GET /v1/quilts`, `POST /v1/search` | v1 |

## Pricing models (`/v1/info` `pricing.model`, 7.7)

| Name | Meaning | Status |
|---|---|---|
| `free` | No charge. Rate limits still apply | v1 |
| `metered` | Compute units per request, listed in `pricing.units` | v1 |
| `subscription` | Flat access by API key, terms at `pricing.signup_url` | v1 |

## Error codes (7.2)

| Name | HTTP status |
|---|---|
| `malformed` | 400 |
| `bad_chunk` | 400 |
| `unsupported` | 400 |
| `bad_signature` | 401 |
| `expired` | 401 |
| `payment_required` | 402 |
| `not_member` | 403 |
| `bad_ou_claim` | 403 |
| `not_allowed` | 403 |
| `duplicate` | 409 |
| `wrong_gateway` | 409 |
| `too_large` | 413 |
| `stale_key` | 422 |
| `rate_limited` | 429 |
| `paused` | 503 |

## WebSocket ops (7.2)

| Name | Direction |
|---|---|
| `auth`, `subscribe`, `unsubscribe`, `ping` | Client to gateway |
| `message`, `sealed`, `thread`, `error`, `pong` | Gateway to client |

Thread events in `thread` frames: `members_changed`, `key_rotated`, `gateway_changed`.

## Feed (7.2)

Subjects, under the frozen prefix `quilt-relay.v1.`:

| Subject | Item | Status |
|---|---|---|
| `quilt-relay.v1.<gateway>.thread.<thread_id>.msg` | An accepted message record, position provisional until sealed | v1 |
| `quilt-relay.v1.<gateway>.thread.<thread_id>.sealed` | QuiltPatchIds of the thread's messages in a sealed quilt | v1 |
| `quilt-relay.v1.<gateway>.quilt` | A quilt summary | v1 |

`/v1/feed` ops: `subscribe` and `unsubscribe` from the client, `item` and `error` from the gateway. Feed error codes add `cursor_expired`.

## Move dynamic field names (6.3)

None in v1. Fields added to `Thread` or `GatewayCap` by later package versions are listed here, for example `thread.retention`.

## Compression dictionaries (5.3)

None published yet. Each entry will give the dictionary's Walrus blob ID, blake2b digest, training corpus and the end epoch its storage is paid to.

## Frozen identifiers

Fixed when M0 ends, never changed afterwards (spec Appendix B).

| Identifier | Value |
|---|---|
| Record magic | `0x534d` ("SM") |
| Record framing format | `1` |
| Domain separator prefix | `quilt-relay/v1/` |
| Domain separators | `envelope`, `request`, `chunk`, `tag/thread`, `tag/address`, `tag/ou` |
| Delegation text first line | `Quilt Relay session` |
| Special patch names | `~meta`, and `~dir.` followed by a decimal bucket |
| WebSocket subprotocol | `quilt-relay.v1` |
| Feed subject prefix | `quilt-relay.v1.` |
| HTTP headers | `Quilt-Auth`, `Quilt-Units` |
| API path prefix | `/v1/` |
| `/v1/info` protocol field | `quilt-relay` |
| Move modules | `gateway`, `thread`, `version` |

## Well-known third-party names

None yet.
