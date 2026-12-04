#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

METAPLEX_PROGRAM_ID="metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
TOKEN_PROGRAM_ID="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
RPC_PORT="${RPC_PORT:-8899}"
RPC_URL="http://127.0.0.1:${RPC_PORT}"
LEDGER="$ROOT/.local/test-ledger"
LOG_DIR="$ROOT/logs"
STAMP="$(date +%Y%m%d-%H%M%S)"
LOG="$LOG_DIR/smoke-local-$STAMP.log"
VALIDATOR_LOG="$LOG_DIR/validator-$STAMP.log"
PAYER_KEYPAIR="$ROOT/.local/smoke-payer.json"
RECIPIENT_KEYPAIR="$ROOT/.local/smoke-recipient.json"
METAPLEX_SO="$ROOT/.local/mpl_token_metadata.so"
STATE_DIR="$ROOT/.local/smoke-local-state/$STAMP"

mkdir -p "$LOG_DIR" "$ROOT/.local"
exec > >(tee -a "$LOG") 2>&1

VALIDATOR="${SOLANA_TEST_VALIDATOR:-}"
if [[ -z "$VALIDATOR" ]]; then
  if [[ -x "$ROOT/.local/solana-release/bin/solana-test-validator" ]]; then
    VALIDATOR="$ROOT/.local/solana-release/bin/solana-test-validator"
  elif [[ -x "$ROOT/.local/solana-src/target/release/solana-test-validator" ]]; then
    VALIDATOR="$ROOT/.local/solana-src/target/release/solana-test-validator"
  elif [[ -x "$ROOT/.local/solana-src/validator/solana-test-validator" ]]; then
    VALIDATOR="$ROOT/.local/solana-src/validator/solana-test-validator"
  elif command -v solana-test-validator >/dev/null 2>&1; then
    VALIDATOR="$(command -v solana-test-validator)"
  fi
fi

echo "============================================================"
echo " MtF Coin local smoke test"
echo " date:      $(date -Is)"
echo " host:      $(uname -srm)"
echo " node:      $(node --version)"
echo " validator: ${VALIDATOR:-NOT FOUND}"
echo " rpc:       $RPC_URL"
echo " log:       $LOG"
echo "============================================================"

if [[ -z "$VALIDATOR" || ! -x "$VALIDATOR" ]]; then
  echo "ERROR: solana-test-validator not found."
  echo "Download the release with: bash scripts/get-solana-release.sh"
  exit 1
fi

echo "validator version: $("$VALIDATOR" --version)"

if [[ ! -f "$METAPLEX_SO" ]]; then
  echo "Metaplex program binary missing; fetching it..."
  node scripts/fetch-mpl-program.js
fi

if [[ ! -f "$PAYER_KEYPAIR" ]]; then
  echo "Generating smoke payer keypair..."
  node src/keygen.js "$PAYER_KEYPAIR"
fi
if [[ ! -f "$RECIPIENT_KEYPAIR" ]]; then
  echo "Generating smoke recipient keypair..."
  node src/keygen.js "$RECIPIENT_KEYPAIR"
fi

pubkey() {
  node -e '
    const fs = require("fs");
    const { Keypair } = require("@solana/web3.js");
    const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    console.log(Keypair.fromSecretKey(Uint8Array.from(raw)).publicKey.toBase58());
  ' "$1"
}

PAYER_PUB="$(pubkey "$PAYER_KEYPAIR")"
RECIPIENT_PUB="$(pubkey "$RECIPIENT_KEYPAIR")"
echo "payer:     $PAYER_PUB"
echo "recipient: $RECIPIENT_PUB"
echo "metadata:  $METAPLEX_SO"

rm -rf "$LEDGER"
"$VALIDATOR" \
  --reset \
  --ledger "$LEDGER" \
  --rpc-port "$RPC_PORT" \
  --bpf-program "$METAPLEX_PROGRAM_ID" "$METAPLEX_SO" \
  >"$VALIDATOR_LOG" 2>&1 &
VALIDATOR_PID=$!

cleanup() {
  kill "$VALIDATOR_PID" 2>/dev/null || true
  wait "$VALIDATOR_PID" 2>/dev/null || true
}
trap cleanup EXIT

echo "Waiting for local validator..."
READY=0
for _ in $(seq 1 90); do
  if curl -sf -X POST -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' \
    "$RPC_URL" 2>/dev/null | grep -q '"result":"ok"'; then
    READY=1
    break
  fi
  if ! kill -0 "$VALIDATOR_PID" 2>/dev/null; then
    echo "ERROR: validator exited during startup."
    tail -n 80 "$VALIDATOR_LOG" || true
    exit 1
  fi
  sleep 1
done

if [[ "$READY" != "1" ]]; then
  echo "ERROR: validator did not become ready."
  tail -n 80 "$VALIDATOR_LOG" || true
  exit 1
fi
echo "Validator is healthy."

echo "Checking built-in token program..."
TOKEN_OK="$(node -e '
  const { Connection, PublicKey } = require("@solana/web3.js");
  (async () => {
    const c = new Connection(process.argv[1], "confirmed");
    const info = await c.getAccountInfo(new PublicKey(process.argv[2]));
    console.log(info && info.executable ? "yes" : "no");
  })().catch(() => console.log("no"));
' "$RPC_URL" "$TOKEN_PROGRAM_ID")"
echo "SPL Token program executable: $TOKEN_OK"
if [[ "$TOKEN_OK" != "yes" ]]; then
  echo "ERROR: SPL Token program is not available in this validator."
  exit 1
fi

echo "Checking Metaplex Token Metadata program..."
METAPLEX_OK="$(node -e '
  const { Connection, PublicKey } = require("@solana/web3.js");
  (async () => {
    const c = new Connection(process.argv[1], "confirmed");
    const info = await c.getAccountInfo(new PublicKey(process.argv[2]));
    console.log(info && info.executable ? "yes" : "no");
  })().catch(() => console.log("no"));
' "$RPC_URL" "$METAPLEX_PROGRAM_ID")"
echo "Metaplex Token Metadata executable: $METAPLEX_OK"
if [[ "$METAPLEX_OK" != "yes" ]]; then
  echo "ERROR: Metaplex program was not loaded."
  exit 1
fi

echo
echo "=== deploying a real token to the local validator ==="
rm -rf "$STATE_DIR"
SKIP_METADATA_PREFLIGHT=1 \
RPC_URL="$RPC_URL" \
KEYPAIR_PATH="$PAYER_KEYPAIR" \
RECIPIENT_WALLET="$RECIPIENT_PUB" \
STATE_DIR="$STATE_DIR" \
node src/create-token.js --local --confirm --airdrop

STATE_PATH="$(find "$STATE_DIR" -maxdepth 1 -type f -name '*.json' | head -n 1)"
if [[ -z "$STATE_PATH" ]]; then
  echo "ERROR: deployment state file was not created under $STATE_DIR"
  exit 1
fi
echo "State:     $STATE_PATH"

echo
echo "=== verifying the result on-chain ==="
RPC_URL="$RPC_URL" node scripts/verify-deployment.js "$STATE_PATH"

cp "$STATE_PATH" "$LOG_DIR/smoke-$STAMP-deployment.json"
echo "Deployment snapshot: $LOG_DIR/smoke-$STAMP-deployment.json"

echo
echo "Stopping validator..."
kill "$VALIDATOR_PID" 2>/dev/null || true
wait "$VALIDATOR_PID" 2>/dev/null || true
trap - EXIT

echo "=== validator log tail ==="
tail -n 25 "$VALIDATOR_LOG" || true

echo
echo "SMOKE_TEST_OK"
echo "Log: $LOG"
echo "Validator log: $VALIDATOR_LOG"
