# RUN-LOG — verified live run: Attested Surrender Receipts (Approach I) — two-phase deficit aggregation

**Date:** 2026-08-15
**Run:** fresh deploy (Vault + Backstop) → deposit → DeficitCreated → submitDeficitProof →
surrender (coords from the PROOF) → claimSurrender → finalizeEvent → payout, on the contracts
with the two-phase aggregation fix (same-asset deficits aggregated per tx FIRST, coverage sized
ONCE per asset against the liquidity available at its turn, per-asset replay key) — closing the
interleaved-asset under-coverage residual: an unrelated co-log can no longer consume shared
liquidity between two folds of the same asset and strand part of its coverage forever.

**Result:** the full Approach-I loop ran end-to-end on REAL chains with TWO genuine Attestcoin
inclusion proofs. The Backstop paid the depositor **+1,399,990,492 bUSD = 1,399.99**, exactly
the covered amount (`payout == coveredAmount`, no overpayment). Oracle-free, no committee, no
vote — the trigger and the claim are both cryptographically proven Ethereum transactions.

This log records the exact addresses and transaction hashes so anyone can reproduce it. For the
reproducible procedure see [`docs/testnet-deployment.md`](docs/testnet-deployment.md); for the
claim model, its security invariants and the two-phase aggregation/replay-key design see
[`README.md`](README.md) and [`ARCHITECTURE.md`](ARCHITECTURE.md).

> Historical note: the 2026-08-13 live run proved the OLD claim model (claim-by-`Supply`-event),
> which was red-teamed and retired (C1 — a Supply event proves a flow, not a balance at the
> deficit block). The 2026-08-14 run was the first Approach-I (Attested Surrender Receipts) run;
> the 2026-08-15 hardening run added §F1–§F8 (DoS-resistant proof loops, self-dealing recipient
> bar, domain-separated replay keys, epoch-roll guard) and the §G same-asset aggregation +
> per-asset replay key. Their hashes are preserved in the commit history of this file. The
> record below is the current, security-reviewed model with the **two-phase aggregation** fix:
> aggregation first (per asset), then coverage sizing once per asset — no under-coverage from
> interleaved logs.

## Actors

| Role | Address |
|---|---|
| deployer / depositor / liquidator / payout recipient (main wallet) | `0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac` |
| borrower (fresh throwaway, created by the live loop) | `0xF1de1524Aca9a1e42F2c2834Cab60671C682Bbad` |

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
| **InsuredVault** (fresh, this run) | `0x05497823005eE938aC906B7496efc7F065201579` |
| aToken (fetched via ProtocolDataProvider) | `0x438223a5723c2D4746F685d2cD113461875687C4` |

Vault config: `pool=0x5AD2…A63C0`, `asset=0x98Fc…B9032`, `policyId=0x0c1735…2cdd6`,
`eligibilityDelayBlocks=0` (demo; production recommendation ≥ a few minutes of blocks to defeat
mempool front-running of a visible deficit).

### Transactions (all status success)

Explorer: `https://sepolia.etherscan.io/tx/<hash>`

| Step | Detail | Block | Tx hash |
|---|---|---|---|
| **vault.deposit** | main deposits 2,000 USDC through the fresh vault → **receipt #0** (principal 2,000,000,000, depositBlock 11493349) | 11493349 | **`0xa0c41479ce563d06fe71b82b86a97c08d116cf8bc996f7574e650b9c88e3c74e`** |
| **deficit** | `liquidationCall` → **`DeficitCreated`** (the loop first reset collSource to $2000, the fresh borrower borrowed 1,400 USDC, then the price was crashed to $0.01 and liquidated) | **11493362** | **`0xd5a25f1351e04b764d391981b6abadcda12c9d7193483f9bd01101489cc67b26`** |
| **surrender** | vault.surrender(receipt #0) → **`PositionSurrendered`** (burns the receipt; coords passed from the PROOF — `ev.height`/`ev.txIndex` — never the native receipt, per §F4) | **11493408** | **`0x3c5fa6dcc66211f17dec029e44a2a9fb0bbe042f44a100d690204673f4793112`** |

The two Sepolia transactions that feed the Attestcoin proof path are the **deficit** and
**surrender** txs (both proven to CC3 below). The intermediate scenario txs (price reset,
borrow, crash, collateral mint) are created by `scripts/full-live-loop.ts` but are not part of
any proof and their hashes are not recorded here.

### DeficitCreated decode (from the deficit tx receipt)

`DeficitCreated(address indexed user, address indexed debtAsset, uint256 amountCreated)`

| Field | Value |
|---|---|
| user | `0xF1de1524Aca9a1e42F2c2834Cab60671C682Bbad` (borrower — barred from claiming by address) |
| debtAsset | `0x98Fcde5E98980Fdf3877E699a12925e7f14B9032` (USDC) |
| amountCreated | **1399990492** (1399.990492 USDC, 6 dec) |
| block / txIndex | 11493362 / 100 |

### PositionSurrendered decode (from the surrender tx receipt)

`PositionSurrendered(bytes32 indexed nullifier, bytes32 indexed policyId, uint64 deficitBlock, uint64 deficitTxIndex, address indexed owner, uint256 principal, uint64 eligibleBlock, address payoutAddr)`

| Field | Value |
|---|---|
| nullifier | `0x7071351283e6877a58883e4ce27ffa0ca5568725c4e7dd0c4fdc1f62ce2a59d8` |
| policyId | `0x0c17351ae434bec228764cc5f7dd0da11a3f1d67234cc09d280969d9b0a2cdd6` (== Backstop market) |
| deficitBlock / deficitTxIndex | 11493362 / 100 (from the proof: `ev.height`/`ev.txIndex`; binds to the exact verified deficit) |
| owner | `0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac` (receipt holder) |
| principal | 2000000000 (2,000 USDC surrendered) |
| eligibleBlock | 11493349 (= depositBlock + 0 delay) < deficitBlock ✓ snapshot sound |
| payoutAddr | `0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac` (CC3 payout recipient) |

---

## CC3 testnet (chainId 102031) — Backstop coverage & payout

RPC: `https://rpc.cc3-testnet.creditcoin.network`
Backstop + vault deployed by `scripts/deploy-vault.ts` + `scripts/deploy.ts`; loop run by
`scripts/full-live-loop.ts`.

### Addresses

| Contract | Address | Notes |
|---|---|---|
| **Backstop** (fresh, this run) | `0xc9407663E3aa5702453841bd7F19C19AC755E117` | coverage + payout |
| MockUSD (bUSD, 6 dec) | `0xc027073CA774c2F7D503669A67BCC07C09154051` | the pool token (fresh) |
| EvmV1Decoder (pre-deployed) | `0x731c345d79Fb8BbDC541f9DF3b6317585F849F9f` | linked library (reused) |
| Attestcoin verifier precompile | `0x0000000000000000000000000000000000000FD2` | BlockProver |
| ChainInfo precompile | `0x0000000000000000000000000000000000000FD3` | attested-height info |

### Transactions (all status success)

Explorer: `https://creditcoin-testnet.blockscout.com/tx/<hash>` (CC3 testnet Blockscout; if a
link 404s, use the CC3-testnet explorer from the Creditcoin docs — the hashes are canonical).

| Step | Detail | Tx hash |
|---|---|---|
| **submitDeficitProof** | proof of the Sepolia **deficit** tx → event #0 (covered 1,399,990,492) | **`0x354de75225b197a34c41cb5597383c80a1c7c9abd02f32b4fcd042d4dda9dd5f`** |
| **claimSurrender** | proof of the Sepolia **surrender** tx → W = 2,000,000,000 | **`0x0ab96d219f3bcf899962b71e69e0ef6c1b14c9cdcc85a2f2e6e5ec9646b9b786`** |
| **finalizeEvent** | pro-rata payout to payoutAddr | **`0x490f2836f598a432c925bf94187f652867dc6036be82085832223c2c09687d01`** |

The underwrite (`setClaimWindowBlocks(90)` + 5,000 bUSD capacity) is also part of the run but
its hash is not part of any proof and is not recorded here.

### coverageEvent(0) — final on-chain state

| Field | Value |
|---|---|
| chainKey / height / txIndex | 1 / 11493362 / 100 |
| debtAsset | USDC `0x98Fcde5E98980Fdf3877E699a12925e7f14B9032` |
| deficitUser | `0xF1de1524Aca9a1e42F2c2834Cab60671C682Bbad` (borrower) |
| amountCreated / coveredAmount / claimedAmount | 1399990492 / 1399990492 / 1399990492 |
| totalSurrendered | 2000000000 (2,000 bUSD — the surrendered principal, W) |
| finalized | true |
| market (after) | capacity 5,000,000,000 · committed 0 · losses 1,399,990,492 · reserve 0 |
| totalReserve | 0 |

### Payout

Depositor bUSD balance: `5000000000` → **`6399990492`** — a payout of **+1399990492** (6 dec),
exactly `coveredAmount`. No over-payment.

Note on pro-rata math: the single claimant surrendered W = 2,000 USDC against covered C =
1,399.99. Since W > C, the payout is `mulDiv(C, W, W) = C` (capped at the covered amount) — the
claimant received the FULL coverage, not the full surrendered principal. This is the honest
insurance outcome (see README disclosure 4: Backstop insures the proven deficit occurrence, not
the depositor's whole position).
