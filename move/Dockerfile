# The Sui CLI, plus the tools the publish and smoke scripts use. One image
# serves both the localnet node and the publish job.
#
# Mysten tags sui-tools per architecture (`-arm64` for arm64, none for amd64),
# so pick the base from BuildKit's TARGETARCH.
ARG SUI_VERSION=testnet-v1.86.1
ARG TARGETARCH

FROM mysten/sui-tools:${SUI_VERSION}-arm64 AS sui-arm64
FROM mysten/sui-tools:${SUI_VERSION} AS sui-amd64

FROM sui-${TARGETARCH}
# git: the Move build fetches the Sui framework. python3: derive_thread_id.py.
# postgresql: `sui start --with-indexer` runs a throwaway database for the
# indexer behind GraphQL, and Postgres won't run as root, hence the sui user.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git jq python3 postgresql \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/lib/postgresql/*/bin/initdb /usr/lib/postgresql/*/bin/postgres \
      /usr/lib/postgresql/*/bin/pg_ctl /usr/local/bin/ \
 && useradd --create-home sui
