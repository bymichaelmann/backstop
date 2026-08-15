# Live deployment runbook (for the tester)

Everything in this document requires **funded keys** and is **gated** behind `ENABLE_LIVE=1` in
`.env`. CI never runs these steps. The deterministic suite (`npx hardhat test`) needs none of
this.

For the concrete addresses and transaction hashes of the reference run these steps reproduce,
see [`../RUN-LOG.md`](../RUN-LOG.md).

## 0. Prerequisites & faucets

| Asset | Where |
|---|---|
| CC3 testnet CTC | Creditcoin CC3 testnet faucet (join the Discord / faucet listed on the CC3 docs), sent to the deployer key |
| Sepolia ETH | Sepolia faucet (e.g. Alchemy / Infura / public faucets) for the vault + scenario key |
| Mock USDC / collateral | the market-deploy script mints its own mock tokens — no faucet needed |

Requirements: Node ≥ 20, npm ≥ 10, git. (Foundry is only needed if you re-deploy the Aave
market — the reference market is already live on Sepolia, see step 2.)

## 1. Clone + install + verify the deterministic baseline

```bash
git clone --recurse-submodules https://github.com/bymichaelmann/backstop.git
cd backstop
npm install
cp .env.example .env        # then edit — every var is documented there

npx hardhat compile
npx hardhat test            # must be all green, no RPC/keys needed
npx hardhat run scripts/replay-real-liquidation.ts
```

Minimum `.env` for the live steps below (see `.env.example` for the full set):

```bash
ENABLE_LIVE=1
SEPOLIA_RPC=https://ethereum-sepolia-rpc.publicnode.com
SEPOLIA_PRIVATE_KEY=0x…      # Sepolia key, funded with test ETH (vault + scenario)
CC3_RPC=https://rpc.cc3-testnet.creditcoin.network
PRIVATE_KEY=0x…              # CC3 key, funded with testnet CTC (Backstop deploy + loop)
```

## 2. The Aave v3.3.0 market on Sepolia (reference market — reuse it)

The market is the real `aave-dao/aave-v3-origin` codebase (submodule, pinned to **v3.3.0** — the
first tag containing `DeficitCreated`), deployed once by our Foundry script
(`deploy/aave-market/DeployBackstopMarket.s.sol`) and **already live**:

| Contract | Address |
|---|---|
| Pool (emits `DeficitCreated`) | `0x5AD28d41589Eb7843D738Ef3b1c52A701F7A63C0` |
| Mock USDC (6 dec, debt asset) | `0x98Fcde5E98980Fdf3877E699a12925e7f14B9032` |
| Mock MCOL (18 dec, collateral) | `0x684D65cEad1b7EB5D64646D7a3133B4Ca4024274` |
| collSource (settable aggregator) | `0x53012C09F7b5f820FDb8fCa036492a8aaaAA4Bd0` |
| ProtocolDataProvider | `0xeA02654105EdE342bbBd8ED93E02CdB9022Edb08` |

Set these in `.env` (`AAVE_POOL`, `MOCK_USDC`, `MOCK_COLLATERAL`, `MOCK_COLLATERAL_SOURCE`,
`SOURCE_POOL=$AAVE_POOL`, `DEBT_ASSET=$MOCK_USDC`). To deploy a fresh market instead, follow
[`../deploy/aave-market/README.md`](../deploy/aave-market/README.md) (needs Foundry).

> **Note for re-runs:** the collSource aggregator is global and the reference run left it crashed
> at $0.01. `scripts/full-live-loop.ts` resets it to $2000 before borrowing and crashes it again
> after — no manual step needed.

## 3. Deploy the InsuredVault on Sepolia (custody + receipts)

```bash
ENABLE_LIVE=1 npx hardhat run scripts/deploy-vault.ts --network sepolia
```

Fetches the aToken via `ProtocolDataProvider.getReserveTokensAddresses(asset)`, computes the
canonical `policyId = keccak256(abi.encode(chainKey, sourcePool, debtAsset))`, deploys the
immutable vault, and prints `VAULT_ADDRESS` — paste it into `.env`.

## 4. Deploy Backstop on CC3

```bash
ENABLE_LIVE=1 npx hardhat run scripts/deploy.ts --network cc3
```

Prints an env block (`BACKSTOP_ADDRESS`, `POOL_TOKEN`, …) — paste it into `.env`. It reuses the
pre-deployed `EvmV1Decoder` at `0x731c…F9f` by default (`DEPLOY_DECODER=1` to deploy a fresh
one) and registers the market for `DEBT_ASSET` with the vault + policyId on `chainKey` 1.

## 5. Run the full live loop (deposit → deficit → surrender → claim → finalize)

```bash
ENABLE_LIVE=1 npx hardhat run scripts/full-live-loop.ts
```

`scripts/full-live-loop.ts` drives the ENTIRE Approach-I loop in one process — it creates its
own fresh borrower and its own fresh deficit, so no manual scenario steps are needed:

1. **vault.deposit** (Sepolia) — the depositor supplies the insured asset through the vault →
   non-transferable receipt,
2. **create the deficit** (Sepolia) — fresh borrower supplies MCOL (price reset to $2000),
   borrows 1,400 USDC, then the price is crashed and the position liquidated →
   real `DeficitCreated`,
3. **underwrite** (CC3) — mint + approve + `underwrite` + shrink the claim window,
4. **submitDeficitProof** (CC3) — wait for attestation, fetch the REAL deficit proof, submit →
   coverage event; the eventId is resolved from the `DeficitProven` log,
5. **vault.surrender** (Sepolia) — burn the receipt, naming the exact
   `deficitBlock`/`deficitTxIndex`, `payoutAddr` = the CC3 depositor address,
6. **claimSurrender** (CC3) — wait for attestation, fetch the REAL surrender proof, submit →
   surrender registered (W = surrendered principal),
7. **finalizeEvent** (CC3) — after the window, distribute; the depositor is paid on
   `payoutAddr`.

Both proofs are genuine Attestcoin inclusion proofs verified by the on-chain precompile; nothing
in the proof path is mocked. The reference run's tx hashes and the resulting `coverageEvent(0)`
state + payout are in [`../RUN-LOG.md`](../RUN-LOG.md).

### Manual stage-by-stage alternative

For a step-by-step repro of just the deficit leg, the old scenario scripts still exist under
`scripts/aave/scenario/` (`01-supply.sh` now deposits through the vault; `02-borrow.sh`;
`03-crash-liquidate.sh`) and `scripts/demo.ts` replays a surrender against an existing
`DEFICIT_TX_HASH` + `VAULT_RECEIPT_ID`.

## 6. Frontend

```bash
cd web
cp .env.example web/.env.local
# fill VITE_BACKSTOP_ADDRESS / VITE_POOL_TOKEN / VITE_SOURCE_POOL / VITE_DEBT_ASSET
npm install && npm run dev
```

Left pane: the Aave market on Sepolia (real RPC reads). Right pane: the Backstop policy on CC3
(pool balance, capacity, coverage events). With no contract configured it shows the last **real**
proof (the fixture) and its decode.

## 7. CI

`npm ci && npx hardhat compile && npx hardhat test && npx tsc --noEmit` runs in CI on every
push — deterministic, no keys. The live steps are gated (`workflow_dispatch` + `LIVE_RPC`
secret) and never fail CI.
