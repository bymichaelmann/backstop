# RUN-LOG — verified live MVP run

**Date:** 2026-08-13
**Result:** a real Aave v3.3 bad-debt event on Ethereum Sepolia was proven, via a genuine
Attestcoin inclusion proof, to the Backstop contract on Creditcoin CC3 testnet, which paid out
the full deficit to the depositor — end to end, oracle-free, no committee, no vote.

This log records the exact addresses and transaction hashes of that run so anyone can reproduce
it. For the reproducible procedure see [`docs/testnet-deployment.md`](docs/testnet-deployment.md);
for the market-deploy script see [`deploy/aave-market/README.md`](deploy/aave-market/README.md);
for the bad-debt scenario see [`scripts/aave/scenario/`](scripts/aave/scenario/).

## Actors

| Role | Address |
|---|---|
| deployer / depositor / liquidator (main wallet) | `0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac` |
| borrower (fresh throwaway account) | `0x70A93B8a30BF898A43B2042614cC02A341c24A39` |

## What is real vs mock

- **Real:** the entire Aave v3.3.0 market (Pool, PoolConfigurator, ACLManager, AaveOracle,
  liquidation logic), the `DeficitCreated` event and the resulting protocol deficit, the
  Attestcoin inclusion proof and its verification by the on-chain BlockProver precompile on CC3,
  and the Backstop coverage payout.
- **Mock:** only the two test ERC20s (`USDC`, `MCOL`) and the two settable aggregators
  (`usdcSource`, `collSource`) — they stand in for a testnet asset and its oracle feed, which is
  normal for testnets. Nothing in the proof path or the payout path is mocked.

---

## Sepolia (chainId 11155111) — real Aave v3.3 market + real DeficitCreated

Market deployed by [`deploy/aave-market/DeployBackstopMarket.s.sol`](deploy/aave-market/DeployBackstopMarket.s.sol).

### Market addresses

| Contract | Address |
|---|---|
| Pool | `0x5AD28d41589Eb7843D738Ef3b1c52A701F7A63C0` |
| PoolConfigurator | `0x0a97CE6aae524f33Ae7d7894B90700B31155F8A6` |
| ACLManager | `0x601A5666000FA37Cd3604C9d7B6db02c161D3f5B` |
| AaveOracle | `0xa6894b741fDb2D14f1420B7Ab5DD2d07B6Cc85C0` |
| ProtocolDataProvider | `0xeA02654105EdE342bbBd8ED93E02CdB9022Edb08` |
| DefaultInterestRateStrategy | `0x273387a52fBDB027fAD4E638f4cd44bAC94DFd79` |
| Treasury | `0x840bE0EF3b56FE2cf5D50156c9f2442473c0F874` |
| aToken impl | `0x980c5BF5909Ed14ACA7dDcFC89e56f5F2fBfaEa6` |
| variableDebtToken impl | `0x2af01C284405cF90549288e3C59442c263d41480` |

### Mock assets & price sources

| Asset / source | Address | Notes |
|---|---|---|
| USDC (6 dec, debt asset) | `0x98Fcde5E98980Fdf3877E699a12925e7f14B9032` | borrowable, not collateral |
| MCOL (18 dec, collateral) | `0x684D65cEad1b7EB5D64646D7a3133B4Ca4024274` | 75% LTV / 80% LT / 5% bonus |
| usdcSource (aggregator, $1) | `0xa835a31DcD42c86Dc4f2C4a3E1d46aA0f46f58dF` | fixed $1 |
| collSource (settable aggregator) | `0x53012C09F7b5f820FDb8fCa036492a8aaaAA4Bd0` | $2000 → crashed to $0.01 |

### Transactions (all status success)

Explorer: `https://sepolia.etherscan.io/tx/<hash>`

| Step | Detail | Block | Tx hash |
|---|---|---|---|
| supply | main supplies 1,000,000 USDC, onBehalfOf main | 11482772 | `0x1cc044ebdeb6c0e001bcd5f7c49d430b941c6f61d2aca4fd651e92eab8be791e` |
| borrow | borrower borrows 1,400 USDC | 11482779 | `0xa085447f7498b90609833bfa684a3fb29f657ce5816495ac92ce43748f9c324a` |
| crash | collSource `setAnswer` → $0.01 | 11482783 | `0xaadaaab46a5abd0cc6763ad513f6309711402f8e071c5969dda5f1bd9d825fed` |
| deficit | `liquidationCall` → `DeficitCreated` | 11482784 | `0x74131331f216f32a6f5dd7ae69cc6d0677269da6c4b5a1791cc1de5dcc5d2c56` |

Direct links:
- supply — https://sepolia.etherscan.io/tx/0x1cc044ebdeb6c0e001bcd5f7c49d430b941c6f61d2aca4fd651e92eab8be791e
- borrow — https://sepolia.etherscan.io/tx/0xa085447f7498b90609833bfa684a3fb29f657ce5816495ac92ce43748f9c324a
- crash — https://sepolia.etherscan.io/tx/0xaadaaab46a5abd0cc6763ad513f6309711402f8e071c5969dda5f1bd9d825fed
- deficit — https://sepolia.etherscan.io/tx/0x74131331f216f32a6f5dd7ae69cc6d0677269da6c4b5a1791cc1de5dcc5d2c56

### DeficitCreated decode (from the deficit tx receipt)

`DeficitCreated(address indexed user, address indexed debtAsset, uint256 amountCreated)`

| Field | Value |
|---|---|
| user | `0x70A93B8a30BF898A43B2042614cC02A341c24A39` (borrower) |
| debtAsset | `0x98Fcde5E98980Fdf3877E699a12925e7f14B9032` (USDC) |
| amountCreated | **1399990503** (1399.990503 USDC, 6 dec) |

Cross-check: `pool.getReserveDeficit(USDC)` = `1399990503`.

---

## CC3 testnet (chainId 102031) — Backstop coverage & payout

RPC: `https://rpc.cc3-testnet.creditcoin.network`
Backstop deployed by [`scripts/deploy.ts`](scripts/deploy.ts); loop run by
[`scripts/full-live-loop.ts`](scripts/full-live-loop.ts).

### Addresses

| Contract | Address | Notes |
|---|---|---|
| Backstop | `0xAA4Fb7251dc2661297C6943A2C5035E1a966B3FA` | coverage + payout |
| MockUSD (bUSD, 6 dec) | `0x2cBE14390B64b08203F113ddbf8261BaAD9E38F1` | the pool token |
| EvmV1Decoder (pre-deployed) | `0x731c345d79Fb8BbDC541f9DF3b6317585F849F9f` | linked library |
| Attestcoin verifier precompile | `0x0000000000000000000000000000000000000FD2` | BlockProver |
| ChainInfo precompile | `0x0000000000000000000000000000000000000FD3` | attested-height info |

### Transactions (all status success)

Explorer: `https://creditcoin-testnet.blockscout.com/tx/<hash>` — the CC3 testnet block
explorer (Blockscout). If a link 404s, use the CC3-testnet explorer linked from the Creditcoin
docs; the tx hashes below are canonical regardless of explorer.

| Step | Detail | Block | Tx hash |
|---|---|---|---|
| submitDeficitProof | proof of the Sepolia deficit tx → coverage event created | 5304674 | `0xaf98fdea9534f460ae5861348b499f7519f99d1e9e6355977ec0b99d0c7bbc9f` |
| claim | depositor proves supply (proof of the Sepolia supply tx) | 5304675 | `0xcb46563b95b718b51af4f1dda562cbde5d612e1d79481dba6adee6f2c1bb467c` |
| finalizeEvent | pro-rata payout to depositor | 5304706 | `0x2c43a99ad39087b489706784d57b6613e4aecc9a61c0ab93a491a6b52818fe4e` |

Direct links:
- submitDeficitProof — https://creditcoin-testnet.blockscout.com/tx/0xaf98fdea9534f460ae5861348b499f7519f99d1e9e6355977ec0b99d0c7bbc9f
- claim — https://creditcoin-testnet.blockscout.com/tx/0xcb46563b95b718b51af4f1dda562cbde5d612e1d79481dba6adee6f2c1bb467c
- finalizeEvent — https://creditcoin-testnet.blockscout.com/tx/0x2c43a99ad39087b489706784d57b6613e4aecc9a61c0ab93a491a6b52818fe4e

### coverageEvent(0) — final on-chain state

| Field | Value |
|---|---|
| chainKey | 1 (Ethereum Sepolia) |
| height | 11482784 |
| txIndex | 112 |
| debtAsset | USDC `0x98Fcde5E98980Fdf3877E699a12925e7f14B9032` |
| deficitUser | `0x70A93B8a30BF898A43B2042614cC02A341c24A39` (borrower) |
| amountCreated | 1399990503 |
| coveredAmount | 1399990503 |
| claimedAmount | 1399990503 |
| totalProvenSupply | 1000000000000 (1,000,000 bUSD, 6 dec) |
| finalized | true |

### Payout

Depositor bUSD balance: `5000000000` → **`6399990503`** — a payout of **+1399990503**
(6 dec), exactly the full DeficitCreated amount from Sepolia.
