#!/usr/bin/env bash
#
# Backstop bad-debt scenario — STAGE 2 of 3: borrower opens an under-collateralized-ready loan.
#
# TESTNET-ONLY / LIVE-GATED. Run 01-supply.sh first. This sends real state-changing txs to the
# mock Aave v3.3 market on Ethereum Sepolia as the BORROWER account. See RUN-LOG.md for hashes.
#
# What this stage does (all as the BORROWER = a fresh throwaway account):
#   1. borrower approves the Pool to pull its MCOL,
#   2. borrower supplies 1 MCOL as collateral (priced $2000 → $2000 of collateral),
#   3. borrower borrows 1,400 USDC (safe now; goes bad in stage 3 when MCOL is crashed).
#   4. prints the borrower's account data (health factor etc.) for sanity.
#
# The BORROWER account is generated fresh with `cast wallet new` and funded ~0.05 Sepolia ETH
# from the main wallet in stage 1. Its private key is read from the env var $BORROWER_KEY and
# is NEVER hardcoded/committed. Export it before running, e.g.:
#     export BORROWER_KEY=0x<the fresh borrower key from `cast wallet new`>
set -euo pipefail
export PATH=/run/current-system/sw/bin:$PATH

RPC="${SEPOLIA_RPC:-https://ethereum-sepolia-rpc.publicnode.com}"
POOL="${AAVE_POOL:-0x5AD28d41589Eb7843D738Ef3b1c52A701F7A63C0}"
USDC="${MOCK_USDC:-0x98Fcde5E98980Fdf3877E699a12925e7f14B9032}"
COLL="${MOCK_COLLATERAL:-0x684D65cEad1b7EB5D64646D7a3133B4Ca4024274}"
BORROWER="${BORROWER_ADDRESS:-0x70A93B8a30BF898A43B2042614cC02A341c24A39}"

COLLATERAL_AMOUNT="${COLLATERAL_AMOUNT:-1000000000000000000}" # 1 MCOL (18dec)
BORROW_USDC_AMOUNT="${BORROW_USDC_AMOUNT:-1400000000}"       # 1,400 USDC (6dec)
MAX=115792089237316195423570985008687907853269984665640564039457584007913129639935

# Borrower key — from env only, NEVER hardcoded. See header for how it's generated.
BKEY="${BORROWER_KEY:?export BORROWER_KEY=0x... (fresh account from 'cast wallet new')}"

send() {
  local label=$1; shift
  local out
  out=$(cast send "$@" --rpc-url "$RPC" --private-key "$BKEY" --json)
  echo "$label $(echo "$out" | jq -r '.transactionHash + " block=" + .blockNumber + " status=" + .status')"
}

send APPROVE_COLL "$COLL" "approve(address,uint256)" "$POOL" "$MAX"
send SUPPLY_COLL  "$POOL" "supply(address,uint256,address,uint16)" "$COLL" "$COLLATERAL_AMOUNT" "$BORROWER" 0
send BORROW       "$POOL" "borrow(address,uint256,uint256,uint16,address)" "$USDC" "$BORROW_USDC_AMOUNT" 2 0 "$BORROWER"
echo "--- ACCOUNT DATA (totalCollBase,totalDebtBase,availBorrowBase,curLiqThresh,ltv,hf) ---"
cast call "$POOL" "getUserAccountData(address)(uint256,uint256,uint256,uint256,uint256,uint256)" "$BORROWER" --rpc-url "$RPC"
echo STAGE2_DONE
