# syntax=docker/dockerfile:1
# The Quilt Relay gateway (crates/server), built like template-rust-stack-api:
# cargo-chef caches the dependency build in its own layer.
#
# rust-observability is a private git dependency, so the build needs a token
# that can read loash-industries repos, as the BuildKit secret GIT_AUTH_TOKEN.
# CI mints a read-only one from the ci-read GitHub App. Locally:
#
#   GIT_AUTH_TOKEN=$(gh auth token) docker build --secret id=GIT_AUTH_TOKEN,env=GIT_AUTH_TOKEN -t quilt-relay .
#
# The token reaches git through GIT_CONFIG_* variables for one RUN at a time,
# so it is never written into a layer.

FROM rust:1.94.0-slim-bookworm AS chef
RUN cargo install cargo-chef --locked
WORKDIR /app

FROM chef AS planner
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo chef prepare --recipe-path recipe.json

FROM chef AS builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=planner /app/recipe.json recipe.json
RUN --mount=type=secret,id=GIT_AUTH_TOKEN,required=true \
    GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="url.https://x-access-token:$(cat /run/secrets/GIT_AUTH_TOKEN)@github.com/loash-industries/.insteadOf" \
    GIT_CONFIG_VALUE_0="https://github.com/loash-industries/" \
    CARGO_NET_GIT_FETCH_WITH_CLI=true \
    cargo chef cook --release --locked --recipe-path recipe.json

COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
# Read at compile time into the build_info metric.
ARG GIT_REVISION=unknown
ENV GIT_REVISION=$GIT_REVISION
RUN --mount=type=secret,id=GIT_AUTH_TOKEN,required=true \
    GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="url.https://x-access-token:$(cat /run/secrets/GIT_AUTH_TOKEN)@github.com/loash-industries/.insteadOf" \
    GIT_CONFIG_VALUE_0="https://github.com/loash-industries/" \
    CARGO_NET_GIT_FETCH_WITH_CLI=true \
    cargo build --release --locked -p quilt-relay

# TLS roots are compiled in (webpki-roots) and Postgres is reached without
# TLS inside the cluster, so the runtime needs no OpenSSL.
FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 1000 appuser
WORKDIR /app
COPY --from=builder /app/target/release/quilt-relay /usr/local/bin/quilt-relay
COPY config /etc/quilt-relay
USER appuser

# PORT (or HOST) overrides http.listen from the config file; the deployed
# workload sets PORT=3000, local compose keeps the config's :8080.
ENV QUILT_RELAY_CONFIG=/etc/quilt-relay/dev.toml
EXPOSE 8080 3000

ARG BUILD_DATE
ARG GIT_REVISION
LABEL build-date=$BUILD_DATE
LABEL git-revision=$GIT_REVISION

# The binary's own probe: GET /health on 127.0.0.1:$PORT (default 8080).
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD ["/usr/local/bin/quilt-relay", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/quilt-relay"]
CMD ["serve"]
