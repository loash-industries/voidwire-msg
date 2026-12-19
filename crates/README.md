# Rust workspace

The reference gateway and the libraries it's built from. The three crates are:

| Crate | Path | What it is |
|---|---|---|
| `voidwire-msg` | [`server/`](server) | The gateway binary. It accepts messages, serves the read API, WebSocket stream and public feed, and seals quilts to Walrus. See [server/README.md](server/README.md) |
| `voidwire-msg-protocol` | `protocol/` | The protocol's data layer (spec section 5): BCS records, digests and domain separators, delegation texts, the Bloom filter and the quilt planner. It does no I/O and nothing async |
| `voidwire-msg-chain` | `chain/` | Sui and Walrus adapters over HTTPS: Sui GraphQL reads, building, signing and executing transactions, signature checks, and the Walrus publisher |

`voidwire-msg` depends on both libraries. `voidwire-msg-chain` depends on `voidwire-msg-protocol`.

## Build and test

You need Rust 1.82 or later. The Docker build uses 1.94.

```sh
cargo build --workspace
cargo test --workspace     # no database or network needed
cargo fmt --check
cargo clippy --workspace --all-targets
```

`voidwire-msg-protocol`'s `tests/example_quilt.rs` checks the Rust encoder against the example quilt in [`examples/`](../examples). It compares the bytes exactly, so the Rust and TypeScript implementations can't drift apart.

## Design choices

- **Few dependencies.** There's no Sui SDK, Walrus SDK, sqlx, reqwest, clap or chrono. BCS, base58, bech32, Sui transaction building and signing are written here and tested against vectors. A cold build stays fast, and the protocol code is easy to audit.
- **Public crates only.** Every dependency comes from crates.io, so the workspace builds without credentials.
- **Stack.** It follows the conventions of `loash-industries/template-rust-stack-api`: axum with tower-http middleware, JSON logs, and a cargo-chef Dockerfile, plus the template's `rustfmt.toml` and `clippy.toml`.

None of the crates is published (`publish = false`). To use `voidwire-msg-protocol` or `voidwire-msg-chain` in another project, depend on them by git path.
