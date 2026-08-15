# RUN-LOG — verified live run: Attested Surrender Receipts (Approach I) — same-asset aggregation + per-asset replay key

**Date:** 2026-08-15
**Run:** fresh deploy (Vault + Backstop) → deposit → DeficitCreated → submitDeficitProof →
surrender (coords from the PROOF) → claimSurrender → finalizeEvent → payout, on the contracts
with the §G1–§G6 security fix (same-asset deficits aggregated per tx + per-asset replay key,
closing the self-dealing bypass and the under-coverage residual).

**Result:** the full Approach-I loop ran end-to-end on REAL chains with TWO genuine Attestcoin
inclusion proofs. The Backstop paid the depositor **+1,399,990,497 bUSD = 1,399.99**, exactly
the covered amount (`payout == coveredAmount`, no overpayment). Oracle-free, no committee, no
vote — the trigger and the claim are both cryptographically proven Ethereum transactions.

This log records the exact addresses and transaction hashes so anyone can reproduce it. For the
reproducible procedure see [`docs/testnet-deployment.md`](docs/testnet-deployment.md); for the
claim model, its security invariants and the aggregation/replay-key changes see
[`README.md`](README.md) and [`ARCHITECTURE.md`](ARCHITECTURE.md).

> Historical note: the 2026-08-13 live run proved the OLD claim model (claim-by-`Supply`-event),
> which was red-teamed and retired (C1 — a Supply event proves a flow, not a balance at the
> deficit block). The 2026-08-14 run was the first Approach-I (Attested Surrender Receipts) run;
> the 2026-08-15 hardening run added §F1–§F8 (DoS-resistant proof loops, self-dealing recipient
> bar, domain-separated replay keys, epoch-roll guard). Their hashes are preserved in the commit
> history of this file. The record below is the current, security-reviewed model with the §G
> same-asset aggregation + per-asset replay-key fix.

## Actors

| Role | Address |
|---|---|
| deployer / depositor / liquidator / payout recipient (main wallet) | `0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac` |
| borrower (fresh throwaway, created by the live loop) | `0xa99d49e2870D327fD9cd580374d5f48f199C1a22` |

## What is real vs mock

- **Real:** the Aave v3.3.0 market (Pool, PoolConfigurator, ACLManager, AaveOracle,
  liquidation logic, `DeficitCreated` event, protocol deficit), the fresh **InsuredVault**
  (deposit → receipt → surrender), BOTH Attestcoin inclusion proofs (deficit + surrender) and
  their verification by the on-chain BlockProver precompile on CC3, and the Backstop coverage
  payout.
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
| **InsuredVault** (fresh, this run) | `0x2bB599c8c48c8E4d755f0A4D2410f3e811587DC8` |
| aToken (fetched via ProtocolDataProvider) | `0x438223a5723c2D4746F685d2cD113461875687C4` |

Vault config: `pool=0x5AD2…A63C0`, `asset=0x98Fc…B9032`, `policyId=0x0c1735…2cdd6`,
`eligibilityDelayBlocks=0` (demo; production recommendation ≥ a few minutes of blocks to defeat
mempool front-running of a visible deficit).

### Transactions (all status success)

Explorer: `https://sepolia.etherscan.io/tx/<hash>`

| Step | Detail | Block | Tx hash |
|---|---|---|---|
| **vault.deposit** | main deposits 2,000 USDC through the fresh vault → **receipt #0** (principal 2,000,000,000, depositBlock 11492733) | 11492733 | **`0x230dd71b0a8c7cf625dcca9bdfef30ad2214b441d05ffce89ddef52c4f1cb1bf`** |
| **deficit** | `liquidationCall` → **`DeficitCreated`** (the loop first reset collSource to $2000, the fresh borrower borrowed 1,400 USDC, then the price was crashed to $0.01 and liquidated) | **11492745** | **`0xf496c131ff9baa7f291b47a88ccd645aeba70cb0571129d9eca3885fac22731f`** |
| **surrender** | vault.surrender(receipt #0) → **`PositionSurrendered`** (burns the receipt; coords passed from the PROOF — `ev.height`/`ev.txIndex` — never the native receipt, per §F4) | **11492788** | **`0x949fbd8e50e0cff4bc2f985af5a7a3dde42ba094da9141d3b1ed0453f640e485`** |

The two Sepolia transactions that feed the Attestcoin proof path are the **deficit** and
**surrender** txs (both proven to CC3 below). The intermediate scenario txs (price reset,
borrow, crash, collateral mint) are created by `scripts/full-live-loop.ts` but are not part of
any proof and their hashes are not recorded here.

### DeficitCreated decode (from the deficit tx receipt)

`DeficitCreated(address indexed user, address indexed debtAsset, uint256 amountCreated)`

| Field | Value |
|---|---|
| user | `0xa99d49e2870D327fD9cd580374d5f48f199C1a22` (borrower — barred from claiming by address) |
| debtAsset | `0x98Fcde5E98980Fdf3877E699a12925e7f14B9032` (USDC) |
| amountCreated | **1399990497** (1399.990497 USDC, 6 dec) |
| block / txIndex | 11492745 / 53 |

### PositionSurrendered decode (from the surrender tx receipt)

`PositionSurrendered(bytes32 indexed nullifier, bytes32 indexed policyId, uint64 deficitBlock, uint64 deficitTxIndex, address indexed owner, uint256 principal, uint64 eligibleBlock, address payoutAddr)`

| Field | Value |
|---|---|
| nullifier | `0xb8e85be36750f6fd784a6fcfbdee4d6b2776e0e0e3d3622f613cc392e8eed703` |
| policyId | `0x0c17351ae434bec228764cc5f7dd0da11a3f1d67234cc09d280969d9b0a2cdd6` (== Backstop market) |
| deficitBlock / deficitTxIndex | 11492745 / 53 (from the proof: `ev.height`/`ev.txIndex`; binds to the exact verified deficit) |
| owner | `0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac` (receipt holder) |
| principal | 2000000000 (2,000 USDC surrendered) |
| eligibleBlock | 11492733 (= depositBlock + 0 delay) < deficitBlock ✓ snapshot sound |
| payoutAddr | `0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac` (CC3 payout recipient) |

---

## CC3 testnet (chainId 102031) — Backstop coverage & payout

RPC: `https://rpc.cc3-testnet.creditcoin.network`
Backstop + vault deployed by `scripts/deploy-vault.ts` + `scripts/deploy.ts`; loop run by
`scripts/full-live-loop.ts`.

### Addresses

| Contract | Address | Notes |
|---|---|---|
| **Backstop** (fresh, this run) | `0xff8226125CAE632aFad5Cc6BCc3D52460814BaE6` | coverage + payout |
| MockUSD (bUSD, 6 dec) | `0x0647103dc1523622027ff782Ef85Ca7eF33E0B95` | the pool token (fresh) |
| EvmV1Decoder (pre-deployed) | `0x731c345d79Fb8BbDC541f9DF3b6317585F849F9f` | linked library |
| Attestcoin verifier precompile | `0x0000000000000000000000000000000000000FD2` | BlockProver |
| ChainInfo precompile | `0x0000000000000000000000000000000000000FD3` | attested-height info |

### Transactions (all status success)

Explorer: `https://creditcoin-testnet.blockscout.com/tx/<hash>` (CC3 testnet Blockscout; if a
link 404s, use the CC3-testnet explorer from the Creditcoin docs — the hashes are canonical).

| Step | Detail | Tx hash |
|---|---|---|
| **submitDeficitProof** | proof of the Sepolia **deficit** tx → event #0 (covered 1,399,990,497) | **`0x08ae473b1fc7b5863ad86abe1650ad373e9f59914dcee9db75432c024c000ec5`** |
| **claimSurrender** | proof of the Sepolia **surrender** tx → W = 2,000,000,000 | **`0xb0f1b1e49e949ae7631146087119bae75e6f18bc3489dd54038070e2dc6916e2`** |
| **finalizeEvent** | pro-rata payout to payoutAddr | **`0x245f74aee75007dfaba56ccedfc86bb21af4f11f3abc83720998b6f8ec18404c`** |

The underwrite (`setClaimWindowBlocks(90)` + 5,000 bUSD capacity) is also part of the run but
its hash is not part of any proof and is not recorded here.

### coverageEvent(0) — final on-chain state

| Field | Value |
|---|---|
| chainKey / height / txIndex | 1 / 11492745 / 53 |
| debtAsset | USDC `0x98Fcde5E98980Fdf3877E699a12925e7f14B9032` |
| deficitUser | `0xa99d49e2870D327fD9cd580374d5f48f199C1a22` (borrower) |
| amountCreated / coveredAmount / claimedAmount | 1399990497 / 1399990497 / 1399990497 |
| totalSurrendered | 2000000000 (2,000 bUSD — the surrendered principal, W) |
| finalized | true |
| market (after) | capacity 5,000,000,000 · committed 0 · losses 1,399,990,497 · reserve 0 |
| totalReserve | 0 |

### Payout

Depositor bUSD balance: `5000000000` → **`6399990497`** — a payout of **+139****0497** (6 dec),
exactly `coveredAmount`. No over-payment.

Note on pro-rata math: the single claimant surrendered W = 2,000 USDC against covered C =
1,399.99. Since W > C, the payout is `mulDiv(C, W, W) = C` (capped at the covered amount) — the
claimant received the FULL coverage, not the full surrendered principal. This is the honest
insurance outcome (see README disclosure 4: Backstop insures the proven deficit occurrence, not
the depositor's whole position).
