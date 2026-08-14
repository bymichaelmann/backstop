# Aave v3.3 market deploy script (Foundry)

`DeployBackstopMarket.s.sol` deploys a self-contained **Aave v3.3.0** lending market on a
testnet, plus the two mock assets and two settable price sources the Backstop bad-debt
scenario needs. It is the exact script that produced the reference market recorded in
[`../../RUN-LOG.md`](../../RUN-LOG.md) (Sepolia section).

## What it deploys

1. The **core Aave v3.3 market** via `AaveV3BatchOrchestration.deployAaveV3(...)` (batched
   orchestration — Pool, PoolConfigurator, ACLManager, AaveOracle, ProtocolDataProvider,
   default interest-rate strategy, treasury, aToken/variableDebtToken implementations).
2. Two **mock ERC20s** (`TestnetERC20`): `USDC` (6 decimals, the borrowable/debt asset) and
   `MCOL` (18 decimals, the collateral asset).
3. Two **settable Chainlink-style aggregators** (`SettableAggregator`, 8 decimals): a $1 source
   for USDC and a $2000 source for MCOL. `AaveOracle` reads only `latestAnswer()`, so
   `setAnswer(int256)` lets the scenario crash the collateral price on demand.
4. **Wires** the two sources into `AaveOracle`, **lists** the two reserves, and **configures**
   them: USDC borrowable (not collateral), MCOL as collateral (75% LTV / 80% LT / 5% bonus).

It then `console.log`s every deployed address (POOL, POOLCONFIGURATOR, ACLMANAGER, AAVEORACLE,
DATAPROVIDER, ATOKENIMPL, VDEBTIMPL, TREASURY, IRSTRATEGY, USDC, COLL, USDCSOURCE, COLLSOURCE).

## Why it lives here (and how to run it)

This script has **relative imports** (`../src/...`) that resolve only from *inside* the Aave
submodule at `aave-v3-origin/scripts/`. It is kept in this repo (not left inside the submodule)
so a `git submodule update` cannot delete it. The reproducible recipe is: copy it into the
submodule, build there, and run it — no second Foundry project and no remapping fiddling in the
Hardhat root.

```bash
# from the repo root, with Foundry installed (foundryup) and env set:
#   SEPOLIA_RPC = an Ethereum Sepolia RPC URL
#   KEY         = the funded deployer private key (0x…)  — NEVER commit this
export SEPOLIA_RPC=https://ethereum-sepolia-rpc.publicnode.com
export KEY=0x…                                   # funded Sepolia deployer key

cp deploy/aave-market/DeployBackstopMarket.s.sol aave-v3-origin/scripts/
cd aave-v3-origin
forge build
forge script scripts/DeployBackstopMarket.s.sol:DeployBackstopMarket \
  --rpc-url "$SEPOLIA_RPC" \
  --private-key "$KEY" \
  --broadcast --slow --skip-simulation
cd ..
```

`--slow` sends the batched deployment txs one at a time (needed on public Sepolia RPCs);
`--skip-simulation` avoids the pre-flight simulation choking on the multi-contract batch.

Record the printed addresses in `.env` (see `.env.example`: `AAVE_POOL`, `MOCK_USDC`,
`MOCK_COLLATERAL`, `MOCK_COLLATERAL_SOURCE`, …) — the scenario scripts under
`scripts/aave/scenario/` read them from there.

> The copy inside `aave-v3-origin/scripts/` is a working copy, ignored by the submodule and by
> our repo. The canonical source is **this** file; keep it byte-identical to whatever last ran.

## Reference deployment

The addresses this script produced for the verified live run are in
[`../../RUN-LOG.md`](../../RUN-LOG.md). Everything the market deploys is real Aave v3.3 code;
only the two ERC20s and the two aggregators are mocks (standing in for a testnet asset + its
oracle feed).
