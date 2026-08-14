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
| Sepolia ETH | Sepolia faucet (e.g. Alchemy / Infura / public faucets) for the aave scenario key |
| Mock USDC / collateral | the market-deploy script mints its own mock tokens — no faucet needed |

Requirements: Node ≥ 20, npm ≥ 10, git, and **Foundry** (`foundryup`) for the Aave market
deploy script.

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
SEPOLIA_PRIVATE_KEY=0x…      # Sepolia key, funded with test ETH (the aave scenario)
CC3_RPC=https://rpc.cc3-testnet.creditcoin.network
PRIVATE_KEY=0x…              # CC3 key, funded with testnet CTC (Backstop deploy + loop)
```

## 2. Deploy the Aave v3.3.0 market on Sepolia

The market is the real `aave-dao/aave-v3-origin` codebase (submodule, pinned to **v3.3.0** — the
first tag containing `DeficitCreated`). It is deployed by our own Foundry script, kept in this
repo at `deploy/aave-market/DeployBackstopMarket.s.sol`. It deploys the core market (batched
orchestration) + two mock ERC20s (USDC 6-dec, MCOL 18-dec) + two settable price sources, then
lists and configures the two reserves.

Run it exactly as documented in [`../deploy/aave-market/README.md`](../deploy/aave-market/README.md):

```bash
export SEPOLIA_RPC=https://ethereum-sepolia-rpc.publicnode.com
export KEY=0x…                                   # funded Sepolia deployer key (never commit)

cp deploy/aave-market/DeployBackstopMarket.s.sol aave-v3-origin/scripts/
cd aave-v3-origin
forge build
forge script scripts/DeployBackstopMarket.s.sol:DeployBackstopMarket \
  --rpc-url "$SEPOLIA_RPC" --private-key "$KEY" --broadcast --slow --skip-simulation
cd ..
```

Record the printed addresses in `.env` (`AAVE_POOL`, `AAVE_ORACLE`, `MOCK_USDC`,
`MOCK_COLLATERAL`, `MOCK_COLLATERAL_SOURCE`, …) and set `SOURCE_POOL=$AAVE_POOL`,
`DEBT_ASSET=$MOCK_USDC`.

## 3. Run the bad-debt scenario → real `DeficitCreated`

The three scripts under `scripts/aave/scenario/` drive a two-account bad-debt scenario against
the market from step 2. All addresses + RPC come from env vars (defaults = the reference-run
values); no keys are hardcoded.

```bash
# main wallet key: env, or a file path (both overridable) — see the script headers.
export SEPOLIA_PRIVATE_KEY=0x…

# the borrower is a FRESH throwaway account:
cast wallet new                                  # note the address + key
export BORROWER_ADDRESS=0x…                      # the printed address
export BORROWER_KEY=0x…                           # the printed key (env only, never committed)

./scripts/aave/scenario/01-supply.sh             # main supplies 1M USDC; funds+seeds borrower
./scripts/aave/scenario/02-borrow.sh             # borrower supplies MCOL, borrows 1,400 USDC
./scripts/aave/scenario/03-crash-liquidate.sh    # crash MCOL, liquidate → DeficitCreated
```

Stage 1 supply tx → `SUPPLY_TX_HASH`; stage 3 liquidation tx (the `DeficitCreated` tx) →
`DEFICIT_TX_HASH`. Put both in `.env` — the CC3 loop reads them.

```bash
SUPPLY_TX_HASH=0x…
DEFICIT_TX_HASH=0x…
```

## 4. Deploy Backstop on CC3

```bash
ENABLE_LIVE=1 npx hardhat run scripts/deploy.ts --network cc3
```

Prints an env block (`BACKSTOP_ADDRESS`, `POOL_TOKEN`, …) — paste it into `.env`. It reuses the
pre-deployed `EvmV1Decoder` at `0x731c…F9f` by default (`DEPLOY_DECODER=1` to deploy a fresh
one) and registers the market for `DEBT_ASSET` on `chainKey` 1.

## 5. Run the full live loop (underwrite → submit → claim → finalize)

```bash
ENABLE_LIVE=1 npx hardhat run scripts/full-live-loop.ts --network cc3
```

Reads `DEFICIT_TX_HASH` + `SUPPLY_TX_HASH` from env and runs the whole coverage loop against the
real proofs served by the CC3 prover:

1. underwrite coverage (mint + approve + `underwrite`) and shrink the claim window,
2. wait until the Sepolia deficit block is attested, fetch its proof, `submitDeficitProof` →
   coverage event created,
3. wait until the Sepolia supply block is attested, fetch its proof, `claim` → supply registered,
4. after the claim window, `finalizeEvent(eventId)` → pro-rata payout to the depositor.

Every proof is a genuine Attestcoin inclusion proof verified by the on-chain precompile; nothing
in the proof path is mocked. The reference run's tx hashes and the resulting `coverageEvent(0)`
state + payout are in [`../RUN-LOG.md`](../RUN-LOG.md).

## 6. Frontend

```bash
cd web
cp .env.example web/.env.local
# fill VITE_BACKSTOP_ADDRESS / VITE_POOL_TOKEN
npm install && npm run dev
```

Left pane: the Aave market on Sepolia (real RPC reads). Right pane: the Backstop policy on CC3
(pool balance, capacity, coverage events). With no contract configured it shows the last **real**
proof (the fixture) and its decode.

## 7. CI

`npm ci && npx hardhat compile && npx hardhat test` runs in CI on every push — deterministic,
no keys. The live steps are gated (`workflow_dispatch` + `LIVE_RPC` secret) and never fail CI.
