#!/usr/bin/env bash
# Publish voidwire_msg and its localnet mocks to a Sui localnet, mint a
# GatewayCap for a fresh sealer key, and write deployment.json.
#
# Runs as the `move-publish` service in move/compose.yml, or by hand against
# any localnet:
#
#   SUI_RPC_URL=http://127.0.0.1:9000 SUI_FAUCET_URL=http://127.0.0.1:9123 \
#   DEPLOY_DIR=./deploy/localnet move/scripts/publish-localnet.sh
#
# Writes to $DEPLOY_DIR:
#   deployment.json    package and object IDs (schema in move/README.md)
#   sealer.key         the sealer's suiprivkey1… key, which holds the GatewayCap
#   Pub.localnet.toml  the ephemeral publication file from test-publish
#
# Localnet only: the sealer key is written in the clear.
set -euo pipefail

RPC_URL="${SUI_RPC_URL:-http://sui:9000}"
FAUCET_URL="${SUI_FAUCET_URL:-http://sui:9123}"
GRAPHQL_URL="${SUI_GRAPHQL_URL:-http://sui:9125/graphql}"
HOST_RPC_URL="${HOST_RPC_URL:-http://localhost:9000}"
HOST_FAUCET_URL="${HOST_FAUCET_URL:-http://localhost:9123}"
HOST_GRAPHQL_URL="${HOST_GRAPHQL_URL:-http://localhost:9125/graphql}"
DEPLOY_DIR="${DEPLOY_DIR:-/deploy}"
SRC_DIR="${MOVE_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
GAS_BUDGET="${GAS_BUDGET:-5000000000}"

log() { echo "[move-publish] $*" >&2; }

for tool in sui jq curl; do
  command -v "$tool" >/dev/null || { log "missing $tool"; exit 1; }
done

mkdir -p "$DEPLOY_DIR"
DEPLOY_DIR="$(cd "$DEPLOY_DIR" && pwd)"
WORK="$(mktemp -d)"
trap '[ -n "${KEEP_WORK:-}" ] && log "work dir kept: $WORK" || rm -rf "$WORK"' EXIT

# Build from a copy, so the source can be mounted read-only and the host's
# build/ and Move.lock aren't touched.
cp -R "$SRC_DIR" "$WORK/move"
rm -rf "$WORK/move/build"

# A client config of our own, pointing only at this localnet.
export SUI_CONFIG_DIR="$WORK/sui"
mkdir -p "$SUI_CONFIG_DIR"
echo '[]' > "$SUI_CONFIG_DIR/sui.keystore"
cat > "$SUI_CONFIG_DIR/client.yaml" <<EOF
keystore:
  File: $SUI_CONFIG_DIR/sui.keystore
envs:
  - alias: localnet
    rpc: "$RPC_URL"
    ws: ~
    basic_auth: ~
active_env: localnet
active_address: ~
EOF

log "waiting for $RPC_URL"
for i in $(seq 1 120); do
  if sui client chain-identifier >/dev/null 2>&1; then break; fi
  [ "$i" = 120 ] && { log "localnet never came up"; exit 1; }
  sleep 1
done
CHAIN_ID="$(sui client chain-identifier 2>/dev/null | grep -Eo '\b[0-9a-f]{8}\b' | head -1)"
log "chain $CHAIN_ID"

new_address() {
  sui client new-address ed25519 "$1" --json | jq -r '.address'
}

fund() {
  local addr="$1"
  for i in $(seq 1 60); do
    if curl -sf -X POST "$FAUCET_URL/v2/gas" -H 'content-type: application/json' \
      -d "{\"FixedAmountRequest\":{\"recipient\":\"$addr\"}}" >/dev/null; then
      break
    fi
    [ "$i" = 60 ] && { log "faucet never answered"; exit 1; }
    sleep 1
  done
  for i in $(seq 1 60); do
    if [ "$(sui client gas "$addr" --json | jq 'length')" -gt 0 ]; then return 0; fi
    sleep 1
  done
  log "no gas for $addr"
  exit 1
}

PUBLISHER="$(new_address publisher)"
SEALER="$(new_address sealer)"
log "publisher $PUBLISHER, sealer $SEALER"
fund "$PUBLISHER"
fund "$SEALER"
sui client switch --address publisher >/dev/null

# Publish each mock as its own package, as Walrus and Armature are on
# testnet, then voidwire_msg against them. The pubfile records each
# publication by source directory, and later builds link to it.
PUBFILE="$DEPLOY_DIR/Pub.localnet.toml"
rm -f "$PUBFILE"

publish() {
  local dir="$1" out="$2"
  log "publishing $(basename "$dir")"
  sui client test-publish "$dir" \
    --build-env localnet \
    --pubfile-path "$PUBFILE" \
    --gas-budget "$GAS_BUDGET" \
    --json > "$out" || { log "test-publish failed:"; cat "$out" >&2; exit 1; }
}

published_id() {
  jq -r '.objectChanges[] | select(.type == "published") | .packageId' "$1"
}

publish "$WORK/move/mocks/walrus" "$WORK/walrus.json"
# The Armature mock depends on the staking mock, as the real package does on
# armature_staking, and the proposals mock on both.
publish "$WORK/move/mocks/armature_staking" "$WORK/armature_staking.json"
publish "$WORK/move/mocks/armature" "$WORK/armature.json"
publish "$WORK/move/mocks/armature_proposals" "$WORK/armature_proposals.json"
publish "$WORK/move" "$WORK/root.json"

WALRUS_ID="$(published_id "$WORK/walrus.json")"
ARMATURE_ID="$(published_id "$WORK/armature.json")"
STAKING_ID="$(published_id "$WORK/armature_staking.json")"
PROPOSALS_ID="$(published_id "$WORK/armature_proposals.json")"
STAKING_REGISTRY_ID="$(jq -r '.objectChanges[] | select(.objectType? // "" | endswith("::staking::StakingRegistry")) | .objectId' "$WORK/armature_staking.json")"
PACKAGE_ID="$(published_id "$WORK/root.json")"
REGISTRY_ID="$(jq -r '.objectChanges[] | select(.objectType? // "" | endswith("::thread::ThreadRegistry")) | .objectId' "$WORK/root.json")"
UPGRADE_CAP_ID="$(jq -r '.objectChanges[] | select(.objectType? == "0x2::package::UpgradeCap") | .objectId' "$WORK/root.json")"
PUBLISH_DIGEST="$(jq -r '.digest' "$WORK/root.json")"
log "package $PACKAGE_ID, walrus mock $WALRUS_ID, armature mock $ARMATURE_ID"
log "staking mock $STAKING_ID (registry $STAKING_REGISTRY_ID), proposals mock $PROPOSALS_ID"

# The sealer mints its GatewayCap.
sui client switch --address sealer >/dev/null
sui client call --package "$PACKAGE_ID" --module gateway --function mint --args 0x6 \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/mint.json" || { log "mint failed:"; cat "$WORK/mint.json" >&2; exit 1; }
GATEWAY_CAP_ID="$(jq -r '.objectChanges[] | select(.objectType? // "" | endswith("::gateway::GatewayCap")) | .objectId' "$WORK/mint.json")"
log "gateway $GATEWAY_CAP_ID"

sui keytool export --key-identity sealer --json | jq -r '.exportedPrivateKey' > "$DEPLOY_DIR/sealer.key"
chmod 600 "$DEPLOY_DIR/sealer.key"

for v in PACKAGE_ID REGISTRY_ID UPGRADE_CAP_ID WALRUS_ID ARMATURE_ID STAKING_ID PROPOSALS_ID STAKING_REGISTRY_ID GATEWAY_CAP_ID; do
  case "${!v}" in 0x*) ;; *) log "could not read $v"; exit 1 ;; esac
done

jq -n \
  --arg chain_id "$CHAIN_ID" \
  --arg rpc "$RPC_URL" --arg faucet "$FAUCET_URL" --arg graphql "$GRAPHQL_URL" \
  --arg host_rpc "$HOST_RPC_URL" --arg host_faucet "$HOST_FAUCET_URL" --arg host_graphql "$HOST_GRAPHQL_URL" \
  --arg pkg "$PACKAGE_ID" --arg upgrade_cap "$UPGRADE_CAP_ID" \
  --arg registry "$REGISTRY_ID" --arg cap "$GATEWAY_CAP_ID" --arg sealer "$SEALER" \
  --arg walrus "$WALRUS_ID" --arg armature "$ARMATURE_ID" \
  --arg staking "$STAKING_ID" --arg proposals "$PROPOSALS_ID" --arg staking_registry "$STAKING_REGISTRY_ID" \
  --arg digest "$PUBLISH_DIGEST" \
  '{
    network: "localnet",
    chain_id: $chain_id,
    rpc_url: $rpc,
    grpc_url: $rpc,
    graphql_url: $graphql,
    faucet_url: $faucet,
    host: { rpc_url: $host_rpc, grpc_url: $host_rpc, graphql_url: $host_graphql, faucet_url: $host_faucet },
    package_id: $pkg,
    original_package_id: $pkg,
    upgrade_cap_id: $upgrade_cap,
    thread_registry_id: $registry,
    gateway_cap_id: $cap,
    sealer_address: $sealer,
    walrus_package_id: $walrus,
    walrus_mock: true,
    armature_package_id: $armature,
    armature_staking_package_id: $staking,
    armature_proposals_package_id: $proposals,
    staking_registry_id: $staking_registry,
    armature_mock: true,
    seal: null,
    publish_digest: $digest
  }' > "$DEPLOY_DIR/deployment.json.tmp"
mv "$DEPLOY_DIR/deployment.json.tmp" "$DEPLOY_DIR/deployment.json"
log "wrote $DEPLOY_DIR/deployment.json"
cat "$DEPLOY_DIR/deployment.json"
