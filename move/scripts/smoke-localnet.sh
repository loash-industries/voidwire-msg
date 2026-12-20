#!/usr/bin/env bash
# On-chain smoke test against a localnet published by publish-localnet.sh.
#
#   DEPLOY_DIR=./deploy/localnet SUI_RPC_URL=http://127.0.0.1:9000 \
#     SUI_FAUCET_URL=http://127.0.0.1:9123 move/scripts/smoke-localnet.sh
#
# As a new address, which is never the relay's sealer: mint a GatewayCap of
# its own, mint a certified mock Blob and announce it with a filter in two
# chunks, then announce a second quilt that links back to the first. So the
# test never touches the cap, key or gas coins a running relay uses. Then
# compute a thread's ID, create the thread with key version 0 in one
# transaction, check a rotation whose Seal header names the wrong version is
# refused and the right one accepted, and dry-run seal_approve for a member and
# an outsider. Then the same for a "members-ou" thread with a mock OU attached,
# whose board reads through seal_approve_members_ou. Then an "ou-stake" thread
# of a mock stake-voting OU: stake through an account delegate and an OU
# delegate, wait a Sui epoch for it to count, create the thread at the ID
# derived from its name, dry-run both Seal routes and rotate. Last, read the
# members-ou thread's dynamic fields by name through GraphQL. Each step is also
# a working example of the PTB a gateway or SDK sends.
set -euo pipefail

RPC_URL="${SUI_RPC_URL:-http://sui:9000}"
FAUCET_URL="${SUI_FAUCET_URL:-http://sui:9123}"
DEPLOY_DIR="${DEPLOY_DIR:-/deploy}"
GAS_BUDGET="${GAS_BUDGET:-500000000}"
D="$DEPLOY_DIR/deployment.json"
[ -f "$D" ] || { echo "[smoke] no $D: run \`docker compose up\` first" >&2; exit 1; }

log() { echo "[smoke] $*" >&2; }
fail() { log "FAIL: $*"; exit 1; }
field() { jq -r ".$1" "$D"; }

PKG="$(field package_id)"
WALRUS="$(field walrus_package_id)"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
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

USER_ADDR="$(sui client new-address ed25519 user --json | jq -r .address)"
OUTSIDER="$(sui client new-address ed25519 outsider --json | jq -r .address)"
curl -sf -X POST "$FAUCET_URL/v2/gas" -H 'content-type: application/json' \
  -d "{\"FixedAmountRequest\":{\"recipient\":\"$USER_ADDR\"}}" >/dev/null
for i in $(seq 1 60); do
  [ "$(sui client gas "$USER_ADDR" --json | jq 'length')" -gt 0 ] && break
  [ "$i" = 60 ] && fail "no gas for user"
  sleep 1
done

ok() { [ "$(jq -r '.effects.status.status // .effects.V2.status // empty' "$1")" = success ] \
  || { cat "$1" >&2; fail "$2"; }; }

now_ms() { echo $(( $(date +%s) * 1000 )); }

# --- Gateway: mint a cap, announce two linked quilts ----------------------
sui client switch --address user >/dev/null
sui client call --package "$PKG" --module gateway --function mint --args 0x6 \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/mint.json" || { cat "$WORK/mint.json" >&2; fail "mint"; }
ok "$WORK/mint.json" "mint"
CAP="$(jq -r '.objectChanges[] | select(.objectType? // "" | endswith("::gateway::GatewayCap")) | .objectId' "$WORK/mint.json")"
log "gateway $CAP minted for this test"

cap_field() { sui client object "$CAP" --json | jq -r ".content.$1"; }
SEQ="$(cap_field quilt_seq)"
HEAD="$(cap_field head)"
if [ "$HEAD" = null ]; then PREV=none; else PREV="some(${HEAD}u256)"; fi
B1="$RANDOM$RANDOM$RANDOM"
B2="$RANDOM$RANDOM$RANDOM"

T="$(now_ms)"
sui client ptb \
  --move-call "$WALRUS::blob::new_certified" "${B1}u256" 1000u64 26u32 \
  --assign blob \
  --move-call "$PKG::gateway::announce" "@$CAP" blob "$((SEQ + 1))u64" "$PREV" 0u16 1u16 \
    "$((T - 1000))u64" "${T}u64" 1u32 '"bloom"' \
    'vector[vector[1u8,2u8],vector[3u8]]' 'vector[]' @0x6 \
  --transfer-objects '[blob]' "@$USER_ADDR" \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/announce1.json" || { cat "$WORK/announce1.json" >&2; fail "announce 1"; }
ok "$WORK/announce1.json" "announce 1"
FILTER="$(jq -c '[.events[] | select(.type | endswith("::gateway::QuiltSealed"))][0].parsedJson.filter' "$WORK/announce1.json")"
# The CLI renders vector<u8> in events as base64 ("AQID") or as a list.
[ "$FILTER" = '"AQID"' ] || [ "$FILTER" = '[1,2,3]' ] || fail "filter was $FILTER"
log "quilt $((SEQ + 1)) announced, filter chunks joined"

sui client ptb \
  --move-call "$WALRUS::blob::new_certified" "${B2}u256" 1000u64 26u32 \
  --assign blob \
  --move-call "$PKG::gateway::announce" "@$CAP" blob "$((SEQ + 2))u64" "some(${B1}u256)" 1u16 1u16 \
    "${T}u64" "${T}u64" 0u32 '"bloom"' 'vector[]' 'vector[]' @0x6 \
  --transfer-objects '[blob]' "@$USER_ADDR" \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/announce2.json" || { cat "$WORK/announce2.json" >&2; fail "announce 2"; }
ok "$WORK/announce2.json" "announce 2"

[ "$(cap_field quilt_seq)" = "$((SEQ + 2))" ] || fail "cap quilt_seq"
[ "$(cap_field head)" = "$B2" ] || fail "cap head"
[ "$(cap_field directory)" = "$B2" ] || fail "cap directory"
log "quilt $((SEQ + 2)) announced, cap head and directory moved"

# A quilt that doesn't link to the head is refused.
sui client ptb \
  --move-call "$WALRUS::blob::new_certified" 1u256 1000u64 26u32 \
  --assign blob \
  --move-call "$PKG::gateway::announce" "@$CAP" blob "$((SEQ + 3))u64" "some(${B1}u256)" 0u16 1u16 \
    "${T}u64" "${T}u64" 0u32 '"bloom"' 'vector[]' 'vector[]' @0x6 \
  --transfer-objects '[blob]' "@$USER_ADDR" \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/announce3.json" 2>&1 \
  && fail "a quilt with a stale prev_blob_id was accepted"
log "stale prev_blob_id refused"

# --- Thread: create with key version 0 in one transaction ----------------
REGISTRY="$(field thread_registry_id)"
ORIG="$(field original_package_id)"
NONCE="$RANDOM$RANDOM"
THREAD="$(python3 -I "$(dirname "$0")/derive_thread_id.py" "$ORIG" "$REGISTRY" "$USER_ADDR" "$NONCE")"

# A stand-in Seal ciphertext: the real EncryptedObject header (version 0, the
# package's original ID, the 36-byte identity thread_id ‖ u32_le(version)),
# then a few body bytes. The package reads only the header.
u8s() { echo "$1" | sed 's/../0x&u8,/g; s/,$//'; }
seal_ct_for() { echo "vector[$(u8s "00${ORIG#0x}24${1#0x}$2646b")]"; }  # $2: u32_le hex
seal_ct() { seal_ct_for "$THREAD" "$1"; }
# Seal identity: the thread ID's 32 bytes, then u32_le(version).
key_id() { echo "vector[$(u8s "${1#0x}$2")]"; }

sui client ptb \
  --move-call "$PKG::thread::create" "@$REGISTRY" "${NONCE}u64" \
    "vector[@$USER_ADDR]" "vector[@$USER_ADDR]" "$(seal_ct 00000000)" "@$CAP" @0x6 \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/create.json" || { cat "$WORK/create.json" >&2; fail "create"; }
ok "$WORK/create.json" "create"
CREATED="$(jq -r '.objectChanges[] | select(.objectType? // "" | endswith("::thread::Thread")) | .objectId' "$WORK/create.json")"
[ "$CREATED" = "$THREAD" ] || fail "thread $CREATED != derived $THREAD"
log "thread $THREAD created at its derived ID, with key version 0"

rotate() {
  sui client ptb --move-call "$PKG::thread::rotate_key" "@$THREAD" "$1u32" "$2" @0x6 \
    --gas-budget "$GAS_BUDGET" --json > "$WORK/rotate.json" 2>&1
}
rotate 1 "$(seal_ct 02000000)" && fail "a key for version 2 was stored as version 1"
grep -q "thread::push_key' at instruction [0-9]* with code 8" "$WORK/rotate.json" \
  || { cat "$WORK/rotate.json" >&2; fail "wrong-version key refused, but not with EBadKeyCiphertext (8)"; }
rotate 1 "$(seal_ct 01000000)" || { cat "$WORK/rotate.json" >&2; fail "rotate_key 1"; }
ok "$WORK/rotate.json" "rotate_key 1"
log "key version 1 added; a header for the wrong version was refused"

KEY_ID="$(key_id "$THREAD" 00000000)"
# A dev-inspect, as Seal key servers run it. This CLI prints its result as
# text, starting "Dry run completed, execution status: <status>".
# Capture it whole: the CLI aborts if its output pipe closes early.
seal() {
  sui client ptb --dev-inspect --sender "$1" \
    --move-call "$PKG::thread::seal_approve" "$KEY_ID" "@$THREAD" > "$WORK/seal.txt" 2>&1 || true
  head -1 "$WORK/seal.txt" | grep -q "execution status: success"
}
seal "@$USER_ADDR" || fail "seal_approve refused the member"
seal "@$OUTSIDER" && fail "seal_approve approved an outsider"
log "seal_approve: member approved, outsider refused"

# --- Thread, "members-ou": a listed member and an OU's board ----------------
ARM="$(field armature_package_id)"
BOARD="$(sui client new-address ed25519 board --json | jq -r .address)"
sui client call --package "$ARM" --module ou --function mock_create --args "[$BOARD]" \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/ou.json" || { cat "$WORK/ou.json" >&2; fail "mock OU"; }
ok "$WORK/ou.json" "mock OU"
OU="$(jq -r '.objectChanges[] | select(.objectType? // "" | endswith("::ou::OU")) | .objectId' "$WORK/ou.json")"

NONCE2="$RANDOM$RANDOM"
THREAD2="$(python3 -I "$(dirname "$0")/derive_thread_id.py" "$ORIG" "$REGISTRY" "$USER_ADDR" "$NONCE2")"
# OuEpochs is built in the same PTB: ou_epochs_new, one ou_epochs_add per OU.
sui client ptb \
  --move-call "$PKG::thread::ou_epochs_new" --assign epochs \
  --move-call "$PKG::thread::ou_epochs_add" epochs "@$OU" \
  --move-call "$PKG::thread::create_members_ou" "@$REGISTRY" "${NONCE2}u64" \
    "vector[@$USER_ADDR]" "vector[@$USER_ADDR]" epochs "$(seal_ct_for "$THREAD2" 00000000)" "@$CAP" @0x6 \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/create2.json" || { cat "$WORK/create2.json" >&2; fail "create_members_ou"; }
ok "$WORK/create2.json" "create_members_ou"
CREATED="$(jq -r '.objectChanges[] | select(.objectType? // "" | endswith("::thread::Thread")) | .objectId' "$WORK/create2.json")"
[ "$CREATED" = "$THREAD2" ] || fail "members-ou thread $CREATED != derived $THREAD2"
ADDED="$(jq -c '[.events[] | select(.type | endswith("::thread::OusChanged"))][0].parsedJson.added' "$WORK/create2.json")"
[ "$ADDED" = "[\"$OU\"]" ] || fail "OusChanged added $ADDED"
log "members-ou thread $THREAD2 created with OU $OU attached"

# Rotating needs every attached OU's epoch. Dry-run it for the board member
# and an outsider, then rotate as the listed member.
rotate_mou() {  # $1: --dev-inspect --sender @addr, or nothing
  # shellcheck disable=SC2086
  sui client ptb $1 \
    --move-call "$PKG::thread::ou_epochs_new" --assign epochs \
    --move-call "$PKG::thread::ou_epochs_add" epochs "@$OU" \
    --move-call "$PKG::thread::rotate_key_members_ou" "@$THREAD2" 1u32 epochs \
      "$(seal_ct_for "$THREAD2" 01000000)" @0x6 \
    --gas-budget "$GAS_BUDGET" > "$WORK/rotate2.txt" 2>&1 || true
}
rotate_mou "--dev-inspect --sender @$BOARD"
head -1 "$WORK/rotate2.txt" | grep -q "execution status: success" || { cat "$WORK/rotate2.txt" >&2; fail "board member can't rotate"; }
rotate_mou "--dev-inspect --sender @$OUTSIDER"
head -1 "$WORK/rotate2.txt" | grep -q "execution status: success" && fail "an outsider rotated"
rotate_mou ""
grep -q "Status: Success" "$WORK/rotate2.txt" || { cat "$WORK/rotate2.txt" >&2; fail "rotate_key_members_ou 1"; }
log "rotate_key_members_ou: board member allowed, outsider refused, key version 1 added"

KEY_ID2="$(key_id "$THREAD2" 01000000)"
seal_mou() {
  sui client ptb --dev-inspect --sender "$1" \
    --move-call "$PKG::thread::seal_approve_members_ou" "$KEY_ID2" "@$THREAD2" "@$OU" > "$WORK/seal.txt" 2>&1 || true
  head -1 "$WORK/seal.txt" | grep -q "execution status: success"
}
seal_mou "@$BOARD" || fail "seal_approve_members_ou refused the board member"
seal_mou "@$OUTSIDER" && fail "seal_approve_members_ou approved an outsider"
KEY_ID="$KEY_ID2"; THREAD_SAVED="$THREAD"; THREAD="$THREAD2"
seal "@$USER_ADDR" || fail "seal_approve refused the listed member of a members-ou thread"
THREAD="$THREAD_SAVED"
log "members-ou Seal: board member and listed member approved, outsider refused"

# --- Thread, "ou-stake": a stake-voting OU's delegates (ADR 0001) ----------
STAKING="$(field armature_staking_package_id)"
PROPOSALS="$(field armature_proposals_package_id)"
STAKING_REG="$(field staking_registry_id)"
SUI_T='<0x2::sui::SUI>'
created() { jq -r ".objectChanges[] | select(.objectType? // \"\" | test(\"$2\")) | .objectId" "$1"; }

# A stake-voting OU in SUI: min_vote_power 100, min_propose_bps 1000 (10%).
# The mock makes its staking scope its own ID.
sui client ptb --move-call "$ARM::ou::mock_create_staked_for" "$SUI_T" 100u64 1000u16 \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/staked.json" || { cat "$WORK/staked.json" >&2; fail "staked OU"; }
ok "$WORK/staked.json" "staked OU"
STAKED_OU="$(created "$WORK/staked.json" '::ou::OU$')"

# The scope's TotalStake, an account delegate for the user, and an OU
# delegate that the board OU from above votes with.
sui client ptb \
  --move-call "$STAKING::staking::init_scope" "$SUI_T" "@$STAKING_REG" "@$STAKED_OU" \
  --move-call "$STAKING::staking::register_delegate" "$SUI_T" "@$STAKING_REG" "@$STAKED_OU" \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/scope.json" || { cat "$WORK/scope.json" >&2; fail "staking scope"; }
ok "$WORK/scope.json" "staking scope"
TOTAL="$(created "$WORK/scope.json" '::staking::TotalStake<')"
DELEGATE="$(created "$WORK/scope.json" '::staking::Delegate<')"
sui client ptb \
  --move-call "$PROPOSALS::delegation_ops::mock_register_ou_delegate" "$SUI_T" "@$STAKING_REG" "@$STAKED_OU" "@$OU" \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/oudel.json" || { cat "$WORK/oudel.json" >&2; fail "OU delegate"; }
ok "$WORK/oudel.json" "OU delegate"
OU_DELEGATE="$(created "$WORK/oudel.json" '::staking::Delegate<')"
for v in TOTAL DELEGATE OU_DELEGATE; do
  case "${!v}" in 0x*) ;; *) fail "could not read $v" ;; esac
done

sui client ptb \
  --move-call "$STAKING::staking::mock_stake" "$SUI_T" "@$DELEGATE" "@$TOTAL" 600u64 \
  --move-call "$STAKING::staking::mock_stake" "$SUI_T" "@$OU_DELEGATE" "@$TOTAL" 400u64 \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/stake.json" || { cat "$WORK/stake.json" >&2; fail "stake"; }
ok "$WORK/stake.json" "stake"
log "stake-voting OU $STAKED_OU: account delegate 600, OU delegate 400 voted by $OU"

# Found by name: the ID is derived from ("ou-stake", OU ‖ u64_le(min_power), name).
THREAD3="$(python3 -I "$(dirname "$0")/derive_thread_id.py" ou-stake "$ORIG" "$REGISTRY" "$STAKED_OU" 0 social)"
# The StakeMember is built in the same PTB as the call that takes it.
create_os() {  # $1: --dev-inspect --sender @addr, or nothing
  # shellcheck disable=SC2086
  sui client ptb $1 \
    --move-call "$PKG::thread::stake_member" "$SUI_T" "@$STAKED_OU" "@$DELEGATE" --assign member \
    --move-call "$PKG::thread::create_ou_stake" "$SUI_T" "@$REGISTRY" member "@$TOTAL" '"social"' 0u64 \
      "$(seal_ct_for "$THREAD3" 00000000)" "@$CAP" @0x6 \
    --gas-budget "$GAS_BUDGET" ${2:-} > "$WORK/create3.json" 2>&1 || true
}
# Stake counts from the next Sui epoch (a minute on this localnet).
log "waiting for the next Sui epoch, when the stake counts"
for i in $(seq 1 90); do
  create_os "--dev-inspect --sender @$USER_ADDR"
  head -1 "$WORK/create3.json" | grep -q "execution status: success" && break
  [ "$i" = 90 ] && { cat "$WORK/create3.json" >&2; fail "the stake never counted"; }
  sleep 2
done
create_os "" --json
ok "$WORK/create3.json" "create_ou_stake"
CREATED="$(created "$WORK/create3.json" '::thread::Thread$')"
[ "$CREATED" = "$THREAD3" ] || fail "ou-stake thread $CREATED != derived $THREAD3"
STAMP="$(jq -c '[.events[] | select(.type | endswith("::thread::KeyRotated"))][0].parsedJson' "$WORK/create3.json")"
echo "$STAMP" | jq -e '(.key_version | tonumber) == 0 and (.min_power | tostring) == "100" and (.sui_epoch | tonumber) >= 1' >/dev/null \
  || fail "KeyRotated for key 0: $STAMP"
log "ou-stake thread $THREAD3 created at its derived ID, key 0 at threshold 100"

KEY_ID3="$(key_id "$THREAD3" 00000000)"
seal_os() {  # $1: sender, $2: delegate, $3: voting OU or nothing
  if [ -n "${3:-}" ]; then
    sui client ptb --dev-inspect --sender "$1" \
      --move-call "$PKG::thread::seal_approve_ou_stake_via" "$SUI_T" "$KEY_ID3" "@$THREAD3" "@$STAKED_OU" "@$2" "@$3" \
      > "$WORK/seal.txt" 2>&1 || true
  else
    sui client ptb --dev-inspect --sender "$1" \
      --move-call "$PKG::thread::seal_approve_ou_stake" "$SUI_T" "$KEY_ID3" "@$THREAD3" "@$STAKED_OU" "@$2" \
      > "$WORK/seal.txt" 2>&1 || true
  fi
  head -1 "$WORK/seal.txt" | grep -q "execution status: success"
}
seal_os "@$USER_ADDR" "$DELEGATE" || { cat "$WORK/seal.txt" >&2; fail "seal_approve_ou_stake refused the delegate's owner"; }
seal_os "@$OUTSIDER" "$DELEGATE" && fail "seal_approve_ou_stake approved someone else's delegate"
seal_os "@$BOARD" "$OU_DELEGATE" "$OU" || { cat "$WORK/seal.txt" >&2; fail "seal_approve_ou_stake_via refused the voter's board"; }
seal_os "@$OUTSIDER" "$OU_DELEGATE" "$OU" && fail "seal_approve_ou_stake_via approved someone off the board"
log "ou-stake Seal: delegate owner and voter's board approved, outsiders refused"

sui client ptb \
  --move-call "$PKG::thread::stake_member" "$SUI_T" "@$STAKED_OU" "@$DELEGATE" --assign member \
  --move-call "$PKG::thread::rotate_key_ou_stake" "@$THREAD3" member 1u32 "$(seal_ct_for "$THREAD3" 01000000)" @0x6 \
  --gas-budget "$GAS_BUDGET" --json > "$WORK/rotate3.json" || { cat "$WORK/rotate3.json" >&2; fail "rotate_key_ou_stake"; }
ok "$WORK/rotate3.json" "rotate_key_ou_stake"
log "rotate_key_ou_stake: key version 1 added"

# --- GraphQL: the indexer sees the cap and the thread ---------------------
GQL="${SUI_GRAPHQL_URL:-$(jq -r '.graphql_url // empty' "$D")}"
if [ -n "$GQL" ]; then
  gql_json() {
    curl -sf -X POST "$GQL" -H 'content-type: application/json' \
      -d "{\"query\":\"{ object(address: \\\"$1\\\") { asMoveObject { contents { json } } } }\"}" \
      | jq -c '.data.object.asMoveObject.contents.json // empty'
  }
  WANT_SEQ="$(cap_field quilt_seq)"
  for i in $(seq 1 30); do
    CAP_GQL="$(gql_json "$CAP")"
    THREAD_GQL="$(gql_json "$THREAD")"
    [ "$(echo "$CAP_GQL" | jq -r '.quilt_seq // empty' 2>/dev/null)" = "$WANT_SEQ" ] \
      && [ "$(echo "$THREAD_GQL" | jq -r '.key_count // empty' 2>/dev/null)" = 2 ] && break
    [ "$i" = 30 ] && fail "GraphQL never caught up (cap: $CAP_GQL, thread: $THREAD_GQL)"
    sleep 1
  done
  [ "$(echo "$THREAD_GQL" | jq -c '[.key_count, (.keys.size | tonumber), .rotation_due]')" = '[2,2,false]' ] \
    || fail "GraphQL thread: $THREAD_GQL"
  log "GraphQL: cap at quilt_seq $WANT_SEQ, thread with 2 key versions and no rotation due"

  # The members-ou state, read as the gateway and SDK do: dynamic fields on
  # the thread, named by std::string::String. BCS of a short String is its
  # length byte, then its bytes.
  df_json() {
    local name_b64
    name_b64="$( (printf "\\x$(printf '%02x' "${#1}")"; printf '%s' "$1") | base64)"
    curl -sf -X POST "$GQL" -H 'content-type: application/json' \
      -d "{\"query\":\"{ object(address: \\\"$THREAD2\\\") { dynamicField(name: { type: \\\"0x1::string::String\\\", bcs: \\\"$name_b64\\\" }) { value { ... on MoveValue { json } } } } }\"}" \
      | jq -c '.data.object.dynamicField.value.json // empty'
  }
  for i in $(seq 1 30); do
    [ "$(gql_json "$THREAD2" | jq -r '.key_count // empty' 2>/dev/null)" = 2 ] && break
    [ "$i" = 30 ] && fail "GraphQL never saw the members-ou rotation"
    sleep 1
  done
  OUS_GQL="$(df_json thread.ous)"
  [ "$(echo "$OUS_GQL" | jq -r '.contents[0].key')" = "$OU" ] || fail "GraphQL thread.ous: $OUS_GQL"
  [ "$(echo "$OUS_GQL" | jq -r '.contents[0].value.periods[0].removed_at_ms')" = null ] || fail "GraphQL thread.ous: $OUS_GQL"
  EPOCHS_GQL="$(df_json thread.key-ou-epochs)"
  [ "$(echo "$EPOCHS_GQL" | jq -r '.size')" = 2 ] || fail "GraphQL thread.key-ou-epochs: $EPOCHS_GQL"
  log "GraphQL: thread.ous has the OU attached, thread.key-ou-epochs has 2 key versions"
fi
log "PASS"
