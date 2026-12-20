# Voidwire Msg registry

This lists every name the protocol defines, and the identifiers that are frozen. Section numbers point at [the spec](voidwire-msg-spec.md), Draft v0.5.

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
| `pack` | 1 | `MessagePack { messages }`, each an encoded `message` Record | `p` ‖ decimal pack index | v1 |
| `message` | 1 | `StoredMessage` | None. Held inside a `pack` | v1 |
| `chunk` | 1 | `AttachmentChunk` | `m` ‖ base64url(`msg_id`) ‖ `.` ‖ index | v1 |
| `meta` | 1 | `QuiltMeta`, with a frozen link prefix through `threads` | `quilt.meta` | v1 |
| `dir` | 1 | `Directory`, one per bucket, with a frozen link prefix through `threads` | `quilt.dir.<bucket>` | v1 |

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
| `session` | `SessionAuth { delegation: Delegation, signature }` | The envelope digest, with the session key. The wallet signed the Voidwire Msg delegation text | v1 |
| `wallet` | `WalletAuth { signature }` | The envelope digest as a Sui personal message | v1 |

`RequestAuth.auth_type` takes `seal-session` or `session` (7.2).

The Seal session key message that `seal-session` verifies is the one produced by the Seal SDK version pinned here at M0, with its test vectors. Pinned version: to be set in M0. In `@mysten/seal` 1.5.4 it is `Accessing keys of package <package_id, 0x-hex> for <ttl_min> mins from <YYYY-MM-DD HH:MM:SS> UTC, session key <session_public_key, base64>`. The SDK never sets an MVR name on the session key (5.2).

## Wallet signature schemes (`wallet_signature`, `WalletAuth.signature`, 5.2)

The name follows the scheme flag in the first byte of a serialized Sui signature.

| Name | Flag | Checked with | Status |
|---|---|---|---|
| `ed25519` | `0x00` | The signature alone | v1 |
| `secp256k1` | `0x01` | The signature alone | v1 |
| `secp256r1` | `0x02` | The signature alone | v1 |
| `multisig` | `0x03` | The signature alone, or as `zklogin` is when it holds a `zklogin` signature or key. Refused unless every key in it is of a v1 scheme listed here | v1 |
| `zklogin` | `0x05` | Sui's provider keys and epoch at the time it's checked at: a message's effective time for readers, now for gateways. Through Sui GraphQL `verifySignature` scoped to that epoch's reference checkpoint (5.2) | v1 |
| `passkey` | `0x06` | The signature alone | v1 |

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
| `members-ou` | Empty. The OUs are in the dynamic field `thread.ous` | `seal_approve` by address, `seal_approve_members_ou` through an OU | v1 |

A scope for OUs governed by delegated voting, where members are those whose voting power is at least a threshold the OU sets, is planned. Its name and `scope_data` are assigned when Armature exposes voting power on chain.

## Renewal policies (`/v1/info` `sealing.renewal`, 7.6)

| Name | Meaning | Status |
|---|---|---|
| `none` | Quilts expire after `retention_epochs` | v1 |
| `forever` | Every quilt is renewed before it expires | withdrawn, v0.5 |
| `until` | Quilts are renewed until the ISO 8601 date in `sealing.renewal_until` | v1 |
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
| `not_allowed` | 403 |
| `duplicate` | 409 |
| `msg_id_taken` | 409 |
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

Subjects, under the frozen prefix `voidwire-msg.v1.`:

| Subject | Item | Status |
|---|---|---|
| `voidwire-msg.v1.<gateway>.thread.<thread_id>.msg` | An accepted message record, position provisional until sealed | v1 |
| `voidwire-msg.v1.<gateway>.thread.<thread_id>.sealed` | QuiltPatchIds of the thread's messages in a sealed quilt | v1 |
| `voidwire-msg.v1.<gateway>.quilt` | A quilt summary | v1 |

`/v1/feed` ops: `subscribe` and `unsubscribe` from the client, `item` and `error` from the gateway. Feed error codes add `cursor_expired`.

## Move dynamic field names (6.3)

Fields added to `Thread` or `GatewayCap` by later package versions are listed here. Each is a dynamic field whose key is a `std::string::String` holding the name (spec 6.3).

| Name | On | Value | Status |
|---|---|---|---|
| `thread.ous` | `members-ou` threads | `VecMap<ID, OuAttachment>`: the attached OUs and their periods | v1 |
| `thread.key-ou-epochs` | `members-ou` threads | `Table<u32, VecMap<ID, u64>>`: each key version's OU epochs | v1 |

## Compression dictionaries (5.3)

None published yet. Each entry will give the dictionary's Walrus blob ID, blake2b digest, training corpus and the end epoch its storage is paid to. A dictionary is at most 1 MiB.

## Seal key servers (5.4)

Every SDK encrypts new thread keys to the servers listed for its network, with the threshold given. Servers taken off a list stay below it as past entries, because a client still asks them for key versions that were encrypted to them.

| Network | Key server | Object ID | Mode | Status |
|---|---|---|---|---|
| testnet | mysten-testnet-1 | `0x73d05d62c18d9374e3ea529e8e0ed6161da1a141a94d3f76ae3fe4e99356db75` | Open | v1 |
| testnet | mysten-testnet-2 | `0xf5d14a81a982144ae441cd7d64b09027f116a468bd36e7eca494f750591623c8` | Open | v1 |

Testnet threshold: 2 of 2. These are Seal's verified Mysten Labs servers, free for development and rate limited, with no availability guarantee. A key server's object holds its current URL. Mainnet: to be chosen before launch (spec 13). Seal lists no free mainnet servers, so it will be permissioned servers from Seal's verified providers.

## Type origins (6)

Readers match object and event types by full type, package ID included (spec 6). Every type in a package's first publish carries its original ID. A type added by a later upgrade carries the ID of the version that added it, and is listed here once that upgrade is published. None has been yet.

| Network | Types | Package ID |
|---|---|---|
| testnet | Every Voidwire Msg type, `members-ou` and `ou-stake` types included | `0x9d8caa40eaf9dce5b7f25dafe1c099db61f1a6cfacbdd59a8a3aed1743ba821b` |
| testnet | Armature's `OU`, the package the live OUs belong to | `0x32b1f98d0083a082e6b75a62471960c07f54efc6f37bf620278d06b2fd8e9a32` |
| testnet | Armature's `Delegate`, `TotalStake` and `StakingRegistry` (`armature_staking` v1) | `0xdaadaa80a26f772cb0fb9d8ed8ecc1562b70f3382840e8909bb065acba7c8ed7` |
| testnet | Armature's `BindingKey`, added in `armature_staking` v2 | `0xc3ff3cb948c77708ad260a950ab185944a9187f9868e5bf2e82eaaaa45f887c3` |
| testnet | Armature's `DelegationAuth`, added in `armature_proposals` v2 | `0xbfbc37ad6f1f7c4aee77e9f55f5b62cd4f158ca11cb4bd761a2b27a8ddb8d776` |
| testnet | Walrus's `Blob` | `0xd84704c17fc870b8764832c535aa6b11f21a95cd6f5bb38a9b07d2cf42220c66`, Walrus's original ID. Calls go to its current version, `0x7d3b2086…` at version 4 today, which changes when Walrus upgrades |

## Deployments

| Network | MVR name | Package (original ID) | `ThreadRegistry` | Links Armature | Seal |
|---|---|---|---|---|---|
| testnet | `@voidwire/msg-c8-live-v1` (not registered yet) | `0x9d8caa40eaf9dce5b7f25dafe1c099db61f1a6cfacbdd59a8a3aed1743ba821b` | `0x35449ba89d7e396909e87af7ddbf6d7214b4434587bad512fa8ded4f00d51f48` | `0x32b1f98d0083a082e6b75a62471960c07f54efc6f37bf620278d06b2fd8e9a32`, with `armature_staking` v2 and `armature_proposals` v2 | Mysten testnet 1 and 2, threshold 2 |

The package was published as `quilt_relay`. The Move package name isn't stored on chain, so the rename to `voidwire_msg` doesn't affect upgrades. Mainnet will be `@voidwire/msg-v0` (see [move/README.md](../move/README.md)).

Earlier testnet publishes, `0x724394b9…` (spec v0.4), `0xbdba4326…` (v0.5, before `members-ou`) and `0x31d94dea…` (`@voidwire/msg-c8-live-v0`, before `ou-stake` and the versioned Thread body, retired 2026-12-20), are retired. Their threads stay with them, and their keys don't open under the current package.

## Package versions (6.3)

The oldest `QuiltSealed.package_version` readers accept: 1.

## Frozen identifiers

Fixed when M0 ends, never changed afterwards (spec Appendix B).

| Identifier | Value |
|---|---|
| Record magic | `0x534d` ("SM") |
| Record framing format | `1` |
| Domain separator prefix | `voidwire-msg/v1/` |
| Domain separators | `envelope`, `request`, `chunk`, `gateway-url`, `tag/thread`, `tag/address`, `tag/ou`, `ou-thread` |
| Delegation text first line | `Voidwire Msg session` |
| Pack patch names | `p` followed by a decimal pack index |
| Chunk patch names | `m` followed by base64url(`msg_id`), `.` and a decimal index |
| Special patch names | `quilt.meta`, and `quilt.dir.` followed by a decimal bucket |
| WebSocket subprotocol | `voidwire-msg.v1` |
| Feed subject prefix | `voidwire-msg.v1.` |
| HTTP headers | `Quilt-Auth`, `Quilt-Units` |
| API path prefix | `/v1/` |
| `/v1/info` protocol field | `voidwire-msg` |
| Move modules | `gateway`, `thread`, `version` |

## Well-known third-party names

None yet.
