# RUN-LOG — verified live run: Attested Surrender Receipts (Approach I)

**Date:** 2026-08-14
**Result:** the full Approach-I loop ran end-to-end on REAL chains with TWO genuine Attestcoin
inclusion proofs:

```
vault.deposit (Sepolia) → fresh DeficitCreated (Sepolia) → submitDeficitProof (CC3)
→ vault.surrender (Sepolia) → claimSurrender (CC3) → finalizeEvent (CC3) → payout
```

The Backstop paid the depositor the full covered deficit (**+1,399,990,492 bUSD = 1,399.99**)
against a proven, surrendered, pre-deficit vault receipt. Oracle-free, no committee, no vote —
the trigger and the claim are both cryptographically proven Ethereum transactions.

This log records the exact addresses and transaction hashes so anyone can reproduce it. For the
reproducible procedure see [`docs/testnet-deployment.md`](docs/testnet-deployment.md); for the
claim model and its security invariants see [`README.md`](README.md) and
[`ARCHITECTURE.md`](ARCHITECTURE.md).

> Historical note: the repository's previous live run (2026-08-13) proved the OLD claim model
> (claim-by-`Supply`-event), which was red-teamed and retired (C1 — a Supply event proves a
> flow, not a balance at the deficit block). Its hashes are preserved in the commit history of
> this file; the record below is the current, security-reviewed model.

## Actors

| Role | Address |
|---|---|
| deployer / depositor / liquidator / payout recipient (main wallet) | `0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac` |
| borrower (fresh throwaway, created by the live loop) | `0xFBD11FC53c92854c1770acC60af7a71caf56174f` |

## What is real vs mock

- **Real:** the Aave v3.3.0 market (Pool, PoolConfigurator, ACLManager, AaveOracle,
  liquidation logic, `DeficitCreated` event, protocol deficit), the **InsuredVault** (deposit →
  receipt → surrender), BOTH Attestcoin inclusion proofs (deficit + surrender) and their
  verification by the on-chain BlockProver precompile on CC3, and the Backstop coverage payout.
- **Mock:** only the two test ERC20s (`USDC`, `MCOL`) and the two settable aggregators
  (`usdcSource`, `collSource`) — they stand in for a testnet asset and its oracle feed, which is
  normal for testnets. Nothing in the proof path or the payout path is mocked.

---

## Sepolia (chainId 11155111) — Aave v3.3 market + InsuredVault

### Addresses

| Contract | Address |
|---|---|
| Pool (emits `DeficitCreated`) | `0x5AD28d41589Eb7843D738Ef3b1c52A701F7A63C0` |
| Mock USDC (6 dec, debt asset) | `0x98Fcde5E98980Fdf3877E699a12925e7f14B9032` |
| Mock MCOL (18 dec, collateral) | `0x684D65cEad1b7EB5D64646D7a3133B4Ca4024274` |
| collSource (settable aggregator) | `0x53012C09F7b5f820FDb8fCa036492a8aaaAA4Bd0` |
| ProtocolDataProvider | `0xeA02654105EdE342bbBd8ED93E02CdB9022Edb08` |
| **InsuredVault** (new) | `0x88ac49B722D47E72Aa0e364aef0D9672d914d67B` |
| aToken (fetched via ProtocolDataProvider) | `0x438223a5723c2D4746F685d2cD113461875687C4` |

Vault config: `pool=0x5AD2…A63C0`, `asset=0x98Fc…B9032`, `policyId=0x0c1735…2cdd6`,
`eligibilityDelayBlocks=0` (demo; production recommendation ≥ a few minutes of blocks to defeat
mempool front-running of a visible deficit).

### Transactions (all status success)

Explorer: `https://sepolia.etherscan.io/tx/<hash>`

| Step | Detail | Block | Tx hash |
|---|---|---|---|
| **vault.deposit** | main deposits 2,000 USDC through the vault → **receipt #2** (principal 2,000,000,000, depositBlock 11490643) | 11490643 | **`0xa5591a36eb57b912d880cfb6ffef97bd95cc892a2cdf412365b72e73e16f8451`** |
| **deficit** | `liquidationCall` → **`DeficitCreated`** (the loop first reset collSource to $2000, the fresh borrower borrowed 1,400 USDC, then the price was crashed to $0.01 and liquidated) | **11490651** | **`0x192ba6f6a6cb2aefa3d710b2d7e3eb5ff76f7bc973f1a819c4c57dadb2b45b39`** |
| **surrender** | vault.surrender(receipt #2) → **`PositionSurrendered`** (burns the receipt) | **11490697** | **`0xb2b5c911050548c25356a66912699457ce9ea3ee4707ccd7de550bdda2c5a564`** |

The two Sepolia transactions that feed the Attestcoin proof path are the **deficit** and
**surrender** txs (both proven to CC3 below). The intermediate scenario txs (price reset,
borrow, crash, collateral mint) are created by `scripts/full-live-loop.ts` but are not part of
any proof and their hashes are not recorded here.

### DeficitCreated decode (from the deficit tx receipt)

`DeficitCreated(address indexed user, address indexed debtAsset, uint256 amountCreated)`

| Field | Value |
|---|---|
| user | `0xFBD11FC53c92854c1770acC60af7a71caf56174f` (borrower — structurally barred from claiming) |
| debtAsset | `0x98Fcde5E98980Fdf3877E699a12925e7f14B9032` (USDC) |
| amountCreated | **1399990492** (1399.990492 USDC, 6 dec) |
| block / txIndex | 11490651 / 105 |

### PositionSurrendered decode (from the surrender tx receipt)

`PositionSurrendered(bytes32 indexed nullifier, bytes32 indexed policyId, uint64 deficitBlock, uint64 deficitTxIndex, address indexed owner, uint256 principal, uint64 eligibleBlock, address payoutAddr)`

| Field | Value |
|---|---|
| nullifier | `0x8c30f2f7f2061c70d830939f11c1f9d86394945f8e6d7c9450cd074d2896c751` |
| policyId | `0x0c17351ae434bec228764cc5f7dd0da11a3f1d67234cc09d280969d9b0a2cdd6` (== Backstop market) |
| deficitBlock / deficitTxIndex | 11490651 / 105 (binds to the exact verified deficit) |
| owner | `0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac` (receipt holder) |
| principal | 2000000000 (2,000 USDC surrendered) |
| eligibleBlock | 11490643 (= depositBlock + 0 delay) < deficitBlock ✓ snapshot sound |
| payoutAddr | `0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac` (CC3 payout recipient) |

---

## CC3 testnet (chainId 102031) — Backstop coverage & payout

RPC: `https://rpc.cc3-testnet.creditcoin.network`
Backstop + vault deployed by `scripts/deploy-vault.ts` + `scripts/deploy.ts`; loop run by
`scripts/full-live-loop.ts`.

### Addresses

| Contract | Address | Notes |
|---|---|---|
| **Backstop** (new) | `0x651A1b0Bf11d2A916922e27b86FB34590e7BE1aB` | coverage + payout |
| MockUSD (bUSD, 6 dec) | `0xCa395878F58ef61Db5851EF7748F2D39091Aaaf1` | the pool token |
| EvmV1Decoder (pre-deployed) | `0x731c345d79Fb8BbDC541f9DF3b6317585F849F9f` | linked library |
| Attestcoin verifier precompile | `0x0000000000000000000000000000000000000FD2` | BlockProver |
| ChainInfo precompile | `0x0000000000000000000000000000000000000FD3` | attested-height info |

### Transactions (all status success)

Explorer: `https://creditcoin-testnet.blockscout.com/tx/<hash>` (CC3 testnet Blockscout; if a
link 404s, use the CC3-testnet explorer from the Creditcoin docs — the hashes are canonical).

| Step | Detail | Tx hash |
|---|---|---|
| **submitDeficitProof** | proof of the Sepolia **deficit** tx → event #0 (covered 1,399,990,492) | **`0x96e96fab403503c6aecb196459f3ebef4dd2667918b6567464f70e566308e224`** |
| **claimSurrender** | proof of the Sepolia **surrender** tx → W = 2,000,000,000 | **`0xbd4389be2719ede95a3c3bb871e3d1df01079e9a5b5ce2c8d553bd8872c9c1a2`** |
| **finalizeEvent** | pro-rata payout to payoutAddr | **`0x4c16fc30a5799f727240e6185ccf8b34b61e9635452feafd2a18e324d1a310ed`** |

The underwrite (`setClaimWindowBlocks(90)` + 5,000 bUSD capacity) is also part of the run but
its hash is not part of any proof and is not recorded here.

### coverageEvent(0) — final on-chain state

| Field | Value |
|---|---|
| chainKey / height / txIndex | 1 / 11490651 / 105 |
| debtAsset | USDC `0x98Fcde5E98980Fdf3877E699a12925e7f14B9032` |
| deficitUser | `0xFBD11FC53c92854c1770acC60af7a71caf56174f` (borrower) |
| amountCreated / coveredAmount / claimedAmount | 1399990492 / 1399990492 / 1399990492 |
| totalSurrendered | 2000000000 (2,000 bUSD — the surrendered principal, W) |
| finalized | true |
| market (after) | capacity 5,000,000,000 · committed 0 · losses 1,399,990,492 · reserve 0 |
| totalReserve / totalPrincipal | 0 / 5,000,000,000 |

### Payout

Depositor bUSD balance: `5000000000` → **`6399990492`** — a payout of **+1399990492** (6 dec),
exactly the full `DeficitCreated` amount from Sepolia.

Note on pro-rata math: the single claimant surrendered W = 2,000 USDC against covered C =
1,399.99. Since W > C, the payout is `mulDiv(C, W, W) = C` (capped at the covered amount) — the
claimant received the FULL coverage, not the full surrendered principal. This is the honest
insurance outcome (see disclosure 4 in README: Backstop insures the proven deficit occurrence,
not the depositor's whole position).
