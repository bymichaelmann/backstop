#!/usr/bin/env bash
#
# Backstop bad-debt scenario — STAGE 3 of 3: crash the collateral, liquidate, mint bad debt.
#
# TESTNET-ONLY / LIVE-GATED. Run 01-supply.sh + 02-borrow.sh first. This sends real state-
# changing txs to the mock Aave v3.3 market on Ethereum Sepolia as the MAIN wallet (acting as
# the liquidator). The final liquidationCall leaves the reserve short and the Pool emits the
# real Aave v3.3 `DeficitCreated` event — the exact event the Backstop insures. See RUN-LOG.md.
#
# What this stage does (all as the MAIN wallet):
#   1. crash the MCOL price source to $0.01 via setAnswer() (the source is a settable aggregator),
#   2. print the crashed oracle price + the borrower's now-unhealthy account data,
#   3. liquidationCall(collateral=MCOL, debt=USDC, user=borrower, MAX, false) — full liquidation
#      that consumes all collateral yet cannot cover the debt, so the Pool records the shortfall
#      as protocol deficit and emits `DeficitCreated(user, USDC, amountCreated)`,
#   4. print the borrower's account data after liquidation.
#
# All addresses + RPC come from env vars (defaults = the reference-run values). The main key is
# read at runtime from $SEPOLIA_PRIVATE_KEY, or the file at $SEPOLIA_KEY_FILE. NEVER hardcoded.
set -euo pipefail
export PATH=/run/current-system/sw/bin:$PATH

RPC="${SEPOLIA_RPC:-https://ethereum-sepolia-rpc.publicnode.com}"
POOL="${AAVE_POOL:-0x5AD28d41589Eb7843D738Ef3b1c52A701F7A63C0}"
USDC="${MOCK_USDC:-0x98Fcde5E98980Fdf3877E699a12925e7f14B9032}"
COLL="${MOCK_COLLATERAL:-0x684D65cEad1b7EB5D64646D7a3133B4Ca4024274}"
COLLSOURCE="${MOCK_COLLATERAL_SOURCE:-0x53012C09F7b5f820FDb8fCa036492a8aaaAA4Bd0}"
ORACLE="${AAVE_ORACLE:-0xa6894b741fDb2D14f1420B7Ab5DD2d07B6Cc85C0}"
BORROWER="${BORROWER_ADDRESS:-0x70A93B8a30BF898A43B2042614cC02A341c24A39}"

CRASH_PRICE="${CRASH_PRICE:-1000000}"  # $0.01 at 8 decimals (2000e8 → 1e6)
MAX=115792089237316195423570985008687907853269984665640564039457584007913129639935

# Main wallet key — env first, else a secret file path (both overridable). NEVER hardcoded.
KEY="${SEPOLIA_PRIVATE_KEY:-$(cat "${SEPOLIA_KEY_FILE:-/run/secrets/crypto-wallet/test_wallet_key}")}"

send() {
  local label=$1; shift
  local out
  out=$(cast send "$@" --rpc-url "$RPC" --private-key "$KEY" --json)
  echo "$label $(echo "$out" | jq -r '.transactionHash + " block=" + .blockNumber + " status=" + .status')"
}

send CRASH "$COLLSOURCE" "setAnswer(int256)" "$CRASH_PRICE"
echo "PRICE_COLL_AFTER=$(cast call "$ORACLE" "getAssetPrice(address)(uint256)" "$COLL" --rpc-url "$RPC")"
echo "--- ACCOUNT DATA AFTER CRASH (coll,debt,avail,lt,ltv,hf) ---"
cast call "$POOL" "getUserAccountData(address)(uint256,uint256,uint256,uint256,uint256,uint256)" "$BORROWER" --rpc-url "$RPC"
send DEFICIT "$POOL" "liquidationCall(address,address,address,uint256,bool)" "$COLL" "$USDC" "$BORROWER" "$MAX" false
echo "--- ACCOUNT DATA AFTER LIQUIDATION (coll,debt,avail,lt,ltv,hf) ---"
cast call "$POOL" "getUserAccountData(address)(uint256,uint256,uint256,uint256,uint256,uint256)" "$BORROWER" --rpc-url "$RPC"
echo STAGE3_DONE
