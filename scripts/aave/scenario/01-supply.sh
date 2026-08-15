#!/usr/bin/env bash
#
# Backstop bad-debt scenario — STAGE 1 of 3: seed liquidity + set up the borrower.
#
# TESTNET-ONLY / LIVE-GATED. This sends real state-changing txs to the mock Aave v3.3 market
# on Ethereum Sepolia deployed by deploy/aave-market/DeployBackstopMarket.s.sol. It is only
# meaningful against that mock market (mock USDC/collateral + settable oracle). Run it, then
# 02-borrow.sh, then 03-crash-liquidate.sh. See RUN-LOG.md for the reference run's tx hashes.
#
# What this stage does (all as the MAIN wallet = deployer/depositor/liquidator):
#   1. mint mock USDC to MAIN,
#   2. approve the InsuredVault to pull MAIN's USDC,
#   3. MAIN deposits 1,000,000 USDC through the InsuredVault (this is the depositor liquidity
#      the Backstop later covers; the vault supplies to Aave and mints a non-transferable
#      receipt — the receipt id printed here is the claim capability),
#   4. fund the fresh borrower account with a little Sepolia ETH for gas,
#   5. mint mock collateral (MCOL) to the borrower.
#
# NOTE: the standalone scenario is superseded by scripts/full-live-loop.ts, which drives the
# same steps (deposit → deficit → surrender → claim) in one process. This script exists for
# manual stage-by-stage reproduction.
#
# ALL addresses + RPC come from env vars (defaults = the reference-run values). No secrets are
# hardcoded: the main key is read at runtime from $SEPOLIA_PRIVATE_KEY, or from the file at
# $SEPOLIA_KEY_FILE (a sops-managed secret path — never committed).
set -euo pipefail
export PATH=/run/current-system/sw/bin:$PATH

RPC="${SEPOLIA_RPC:-https://ethereum-sepolia-rpc.publicnode.com}"
POOL="${AAVE_POOL:-0x5AD28d41589Eb7843D738Ef3b1c52A701F7A63C0}"
USDC="${MOCK_USDC:-0x98Fcde5E98980Fdf3877E699a12925e7f14B9032}"
COLL="${MOCK_COLLATERAL:-0x684D65cEad1b7EB5D64646D7a3133B4Ca4024274}"
VAULT="${VAULT_ADDRESS:?export VAULT_ADDRESS=0x... (InsuredVault on Sepolia, from deploy-vault.ts)}"
MAIN="${MAIN_ADDRESS:-0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac}"
BORROWER="${BORROWER_ADDRESS:-0x70A93B8a30BF898A43B2042614cC02A341c24A39}"

MINT_USDC_AMOUNT="${MINT_USDC_AMOUNT:-2000000000000}"      # 2,000,000 USDC (6dec)
SUPPLY_USDC_AMOUNT="${SUPPLY_USDC_AMOUNT:-1000000000000}"  # 1,000,000 USDC (6dec) supplied by MAIN
COLLATERAL_AMOUNT="${COLLATERAL_AMOUNT:-1000000000000000000}" # 1 MCOL (18dec) to the borrower
BORROWER_FUND="${BORROWER_FUND:-0.05ether}"               # gas for the borrower's own txs
MAX=115792089237316195423570985008687907853269984665640564039457584007913129639935

# Main wallet key — env first, else a secret file path (both overridable). NEVER hardcoded.
KEY="${SEPOLIA_PRIVATE_KEY:-$(cat "${SEPOLIA_KEY_FILE:-/run/secrets/crypto-wallet/test_wallet_key}")}"

send() {
  local label=$1; shift
  local out
  out=$(cast send "$@" --rpc-url "$RPC" --private-key "$KEY" --json)
  echo "$label $(echo "$out" | jq -r '.transactionHash + " block=" + .blockNumber + " status=" + .status')"
}

send MINT_USDC     "$USDC" "mint(address,uint256)" "$MAIN" "$MINT_USDC_AMOUNT"
send APPROVE_VAULT "$USDC" "approve(address,uint256)" "$VAULT" "$MAX"
send DEPOSIT       "$VAULT" "deposit(uint256)" "$SUPPLY_USDC_AMOUNT"
send FUND_BORROWER "$BORROWER" --value "$BORROWER_FUND"
send MINT_COLL     "$COLL" "mint(address,uint256)" "$BORROWER" "$COLLATERAL_AMOUNT"
echo STAGE1_DONE
