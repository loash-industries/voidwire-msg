#!/usr/bin/env bash
# Upgrade the voidwire_msg package on Sui testnet, compatibly, with the
# UpgradeCap in deploy/testnet/deployment.json, and record the new package ID.
#
#   move/scripts/upgrade-testnet.sh --dry-run   # check compatibility and gas
#   move/scripts/upgrade-testnet.sh             # upgrade for real
#
# Run it from the address that owns the UpgradeCap. SUI_BIN picks the CLI,
# which must support testnet's current protocol version.
#
# Afterwards `package_id` is the new version, which calls should use, and
# `original_package_id` is unchanged: Thread, ThreadKey, the Seal identity's
# namespace and the types of the first version keep it. Types the upgrade adds
# use the new ID. move/Published.toml is updated by the CLI.
#
# Upgrading is public and spends testnet SUI.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MOVE="$ROOT/move"
D="$ROOT/deploy/testnet/deployment.json"
SUI="${SUI_BIN:-sui}"
GAS_BUDGET="${GAS_BUDGET:-2000000000}"
TESTNET_CHAIN_ID="4c78adac"

log() { echo "[upgrade-testnet] $*" >&2; }

DRY_RUN=""
[ "${1:-}" = "--dry-run" ] && DRY_RUN="--dry-run"

[ -f "$D" ] || { log "no $D"; exit 1; }
CAP="$(jq -r .upgrade_cap_id "$D")"
OLD="$(jq -r .package_id "$D")"

CHAIN="$("$SUI" client chain-identifier 2>/dev/null | grep -Eo '\b[0-9a-f]{8}\b' | head -1)"
[ "$CHAIN" = "$TESTNET_CHAIN_ID" ] || { log "active env is chain $CHAIN, not testnet"; exit 1; }
SENDER="$("$SUI" client active-address)"
OWNER="$("$SUI" client object "$CAP" --json | jq -r '.owner.AddressOwner // empty')"
[ "$OWNER" = "$SENDER" ] || { log "UpgradeCap $CAP is owned by ${OWNER:-?}, not $SENDER"; exit 1; }
log "upgrading $OLD with cap $CAP from $SENDER"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

"$SUI" client upgrade "$MOVE" \
  --upgrade-capability "$CAP" \
  --gas-budget "$GAS_BUDGET" \
  $DRY_RUN --json > "$WORK/upgrade.json" 2> "$WORK/upgrade.err" \
  || { log "upgrade failed:"; cat "$WORK/upgrade.err" "$WORK/upgrade.json" >&2; exit 1; }

if [ -n "$DRY_RUN" ]; then
  jq '{status: .effects.status, gas: .effects.gasUsed}' "$WORK/upgrade.json" 2>/dev/null \
    || cat "$WORK/upgrade.json"
  exit 0
fi

[ "$(jq -r '.effects.status.status' "$WORK/upgrade.json")" = success ] \
  || { log "upgrade did not succeed:"; cat "$WORK/upgrade.json" >&2; exit 1; }
NEW="$(jq -r '.objectChanges[] | select(.type == "published") | .packageId' "$WORK/upgrade.json")"
DIGEST="$(jq -r '.digest' "$WORK/upgrade.json")"
case "$NEW" in 0x*) ;; *) log "could not read the new package ID"; exit 1 ;; esac

jq --arg new "$NEW" --arg old "$OLD" --arg digest "$DIGEST" \
  '.package_id = $new
   | .upgrades = ((.upgrades // []) + [{ from: $old, package_id: $new, digest: $digest }])' \
  "$D" > "$D.tmp"
mv "$D.tmp" "$D"
log "package $NEW (digest $DIGEST); wrote $D"
