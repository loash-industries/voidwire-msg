# syntax=docker/dockerfile:1
# The Voidwire Msg gateway (crates/server), built like template-rust-stack-api:
# cargo-chef caches the dependency build in its own layer. Every dependency
# is public, so the build needs no credentials:
#
#   docker build -t voidwire-msg .

FROM rust:1.94.0-slim-bookworm AS chef
RUN cargo install cargo-chef --locked
WORKDIR /app

FROM chef AS planner
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo chef prepare --recipe-path recipe.json

FROM chef AS builder
COPY --from=planner /app/recipe.json recipe.json
RUN cargo chef cook --release --locked --recipe-path recipe.json

COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
# Read at compile time into the voidwire_msg_build_info metric.
ARG GIT_REVISION=unknown
ENV GIT_REVISION=$GIT_REVISION
RUN cargo build --release --locked -p voidwire-msg

# TLS roots are compiled in (webpki-roots) and Postgres is reached without
# TLS inside the cluster, so the runtime needs no OpenSSL.
FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 1000 appuser
WORKDIR /app
COPY --from=builder /app/target/release/voidwire-msg /usr/local/bin/voidwire-msg
COPY config /etc/voidwire-msg
USER appuser

# PORT (or HOST) overrides http.listen from the config file; the deployed
# workload sets PORT=3000, local compose keeps the config's :8080.
ENV VOIDWIRE_MSG_CONFIG=/etc/voidwire-msg/dev.toml
EXPOSE 8080 3000

ARG BUILD_DATE
ARG GIT_REVISION
LABEL build-date=$BUILD_DATE
LABEL git-revision=$GIT_REVISION

# The binary's own probe: GET /health on 127.0.0.1:$PORT (default 8080).
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD ["/usr/local/bin/voidwire-msg", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/voidwire-msg"]
CMD ["serve"]
