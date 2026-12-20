#!/usr/bin/env bash
# Publish voidwire_msg to Sui testnet from the active address of your Sui CLI
# config, and write deploy/testnet/deployment.json.
#
#   move/scripts/publish-testnet.sh --dry-run   # build, link and estimate gas
#   move/scripts/publish-testnet.sh             # publish for real
#
# The package links against the real Walrus testnet package, and against
# Armature's real packages on testnet through mocks/armature,
# mocks/armature_staking and mocks/armature_proposals (see Move.toml). Each
# mock's Published.toml names the package it stands for. The interfaces'
# source differs from Armature's bytecode, so dependency verification is
# skipped.
#
# The `ou-stake` scope needs Armature's PR 236 releases: armature_staking v2
# and the armature_proposals upgrade with delegation_ops. The script checks on
# chain that the mocks point at them, and stops if they don't.
#
# SUI_BIN picks the CLI, which must support testnet's current protocol version.
#
# Publishing is public and spends testnet SUI. The publisher keeps the
# UpgradeCap. No GatewayCap is minted: each gateway operator mints their own.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MOVE="$ROOT/move"
OUT_DIR="$ROOT/deploy/testnet"
SUI="${SUI_BIN:-sui}"
GAS_BUDGET="${GAS_BUDGET:-2000000000}"
TESTNET_CHAIN_ID="4c78adac"
GRPC_URL="https://fullnode.testnet.sui.io:443"
GRAPHQL_URL="https://graphql.testnet.sui.io/graphql"

# Real testnet dependencies. Walrus types use its original ID.
WALRUS_ORIGINAL_ID="0xd84704c17fc870b8764832c535aa6b11f21a95cd6f5bb38a9b07d2cf42220c66"
# Armature's `live` package (cycle 8), which holds the orgs. It links
# armature_staking 0xdaadaa80…8ed7, which mocks/armature_staking stands in for.
ARMATURE_ID="0x32b1f98d0083a082e6b75a62471960c07f54efc6f37bf620278d06b2fd8e9a32"
# The `live` armature_staking's shared StakingRegistry, the parent of every
# delegate's and total's ID. Checked on chain on 2026-12-20.
STAKING_REGISTRY_ID="0xfadf4c08a29b1b9c520f48fb5f856f557bf31e1869e54f4885bbeb2ffae71a34"
# Mysten's open testnet Seal key servers, checked on chain on 2026-12-18.
SEAL_SERVERS='["0x73d05d62c18d9374e3ea529e8e0ed6161da1a141a94d3f76ae3fe4e99356db75","0xf5d14a81a982144ae441cd7d64b09027f116a468bd36e7eca494f750591623c8"]'
SEAL_THRESHOLD=2

log() { echo "[publish-testnet] $*" >&2; }

DRY_RUN=""
[ "${1:-}" = "--dry-run" ] && DRY_RUN="--dry-run"

# A real publish makes a new package and rewrites deployment.json, dropping
# the gateway_cap_id an operator added. Refuse while one exists: move it aside
# first (and move/Published.toml, which the CLI also refuses to publish over).
if [ -z "$DRY_RUN" ] && [ -f "$OUT_DIR/deployment.json" ]; then
  log "$OUT_DIR/deployment.json exists. A new publish replaces that package;"
  log "move the file (and move/Published.toml) aside first if that's intended."
  exit 1
fi

# A field of the [published.testnet] entry in a Published.toml, or nothing.
published() {
  [ -f "$1" ] || return 0
  awk -F'"' -v key="$2" '
    /^\[/ { inside = ($0 == "[published.testnet]") ; next }
    inside && $1 ~ "^" key "[ =]" { print $2; exit }' "$1"
}

# Whether `package` on testnet has `module::function`.
has_function() {
  local q
  q="$(jq -n --arg p "$1" --arg m "$2" --arg f "$3" \
    '{query: "{ package(address: \"\($p)\") { module(name: \"\($m)\") { function(name: \"\($f)\") { name } } } }"}')"
  curl -sf "$GRAPHQL_URL" -H 'content-type: application/json' -d "$q" \
    | jq -e '.data.package.module.function.name != null' > /dev/null
}

STAKING_TOML="$MOVE/mocks/armature_staking/Published.toml"
PROPOSALS_TOML="$MOVE/mocks/armature_proposals/Published.toml"
STAKING_ID="$(published "$STAKING_TOML" original-id)"
STAKING_AT="$(published "$STAKING_TOML" published-at)"
PROPOSALS_ID="$(published "$PROPOSALS_TOML" original-id)"
PROPOSALS_AT="$(published "$PROPOSALS_TOML" published-at)"
[ -n "$STAKING_ID" ] && [ -n "$STAKING_AT" ] \
  || { log "$STAKING_TOML has no testnet entry"; exit 1; }
[ -n "$PROPOSALS_ID" ] && [ -n "$PROPOSALS_AT" ] || {
  log "$PROPOSALS_TOML has no testnet entry. Copy the \`live\` entry from"
  log "Armature's packages/armature_proposals/Published.toml once the upgrade"
  log "with delegation_ops is released."
  exit 1
}
has_function "$STAKING_AT" staking is_bound || {
  log "armature_staking at $STAKING_AT has no staking::is_bound, so it's older"
  log "than v2. Point $STAKING_TOML's published-at at v2."
  exit 1
}
has_function "$PROPOSALS_AT" delegation_ops is_ou_delegate || {
  log "armature_proposals at $PROPOSALS_AT has no delegation_ops::is_ou_delegate."
  log "Point $PROPOSALS_TOML's published-at at the upgrade that has it."
  exit 1
}

CHAIN="$("$SUI" client chain-identifier 2>/dev/null | grep -Eo '\b[0-9a-f]{8}\b' | head -1)"
[ "$CHAIN" = "$TESTNET_CHAIN_ID" ] || { log "active env is chain $CHAIN, not testnet ($TESTNET_CHAIN_ID)"; exit 1; }
PUBLISHER="$("$SUI" client active-address)"
log "publisher $PUBLISHER"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Builds for the active environment, which must be testnet.
"$SUI" client publish "$MOVE" \
  --skip-dependency-verification \
  --gas-budget "$GAS_BUDGET" \
  $DRY_RUN --json > "$WORK/publish.json" 2> "$WORK/publish.err" \
  || { log "publish failed:"; cat "$WORK/publish.err" "$WORK/publish.json" >&2; exit 1; }

if [ -n "$DRY_RUN" ]; then
  jq '{status: .effects.status, gas: .effects.gasUsed}' "$WORK/publish.json" 2>/dev/null \
    || cat "$WORK/publish.json"
  exit 0
fi

PACKAGE_ID="$(jq -r '.objectChanges[] | select(.type == "published") | .packageId' "$WORK/publish.json")"
UPGRADE_CAP_ID="$(jq -r '.objectChanges[] | select(.objectType? == "0x2::package::UpgradeCap") | .objectId' "$WORK/publish.json")"
REGISTRY_ID="$(jq -r '.objectChanges[] | select(.objectType? // "" | endswith("::thread::ThreadRegistry")) | .objectId' "$WORK/publish.json")"
DIGEST="$(jq -r '.digest' "$WORK/publish.json")"

mkdir -p "$OUT_DIR"
jq -n \
  --arg chain_id "$TESTNET_CHAIN_ID" --arg grpc "$GRPC_URL" --arg graphql "$GRAPHQL_URL" \
  --arg pkg "$PACKAGE_ID" --arg upgrade_cap "$UPGRADE_CAP_ID" --arg registry "$REGISTRY_ID" \
  --arg walrus "$WALRUS_ORIGINAL_ID" --arg armature "$ARMATURE_ID" \
  --arg staking "$STAKING_ID" --arg proposals "$PROPOSALS_ID" \
  --arg staking_registry "$STAKING_REGISTRY_ID" \
  --argjson servers "$SEAL_SERVERS" --argjson threshold "$SEAL_THRESHOLD" \
  --arg publisher "$PUBLISHER" --arg digest "$DIGEST" \
  '{
    network: "testnet",
    chain_id: $chain_id,
    rpc_url: $grpc,
    grpc_url: $grpc,
    graphql_url: $graphql,
    package_id: $pkg,
    original_package_id: $pkg,
    upgrade_cap_id: $upgrade_cap,
    thread_registry_id: $registry,
    gateway_cap_id: null,
    walrus_package_id: $walrus,
    walrus_mock: false,
    armature_package_id: $armature,
    armature_staking_package_id: $staking,
    armature_proposals_package_id: $proposals,
    staking_registry_id: $staking_registry,
    armature_mock: false,
    seal: { key_servers: $servers, threshold: $threshold },
    publisher: $publisher,
    publish_digest: $digest
  }' > "$OUT_DIR/deployment.json"
log "wrote $OUT_DIR/deployment.json"
cat "$OUT_DIR/deployment.json"
