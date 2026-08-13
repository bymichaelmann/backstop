# Live deployment runbook (for the tester)

Everything in this document requires **funded keys** and is **gated** behind `ENABLE_LIVE=1` in
`.env`. CI never runs these steps. The deterministic suite (`npx hardhat test`) needs none of
this.

## 0. Prerequisites & faucets

| Asset | Where |
|---|---|
| CC3 testnet CTC | Creditcoin CC3 testnet faucet (join the Discord / faucet listed on the CC3 docs), sent to the deployer key |
| Sepolia ETH | Sepolia faucet (e.g. Alchemy / Infura / public faucets) for the aave scenario key |
| Sepolia USDC | the demo mints its own mock USDC — no faucet needed |

Requirements: Node ≥ 20, npm ≥ 10, git. The aave scenario additionally needs **Foundry** (for
the repo's own deploy scripts) — `foundryup` if not installed.

## 1. Clone + install

```bash
git clone --recurse-submodules https://github.com/bymichaelmann/backstop.git
cd backstop
npm install
cp .env.example .env        # then edit
```

`.env` (all keys documented in `.env.example`):

```bash
ENABLE_LIVE=1
PRIVATE_KEY=0x…                             # CC3 key, funded with testnet CTC
CC3_RPC=https://rpc.cc3-testnet.creditcoin.network
SEPOLIA_RPC=https://ethereum-sepolia-rpc.publicnode.com
SEPOLIA_PRIVATE_KEY=0x…                     # Sepolia key, funded with test ETH
```

Verify the deterministic baseline first:

```bash
npx hardhat compile
npx hardhat test                            # must be all green, no RPC needed
npx hardhat run scripts/replay-real-liquidation.ts
```

## 2. Deploy the demo Aave v3.1 market on Sepolia

The demo market is the real `aave-dao/aave-v3-origin` codebase (submodule, pinned to **v3.3.0** —
the first tag containing `DeficitCreated`). Follow the repo's own deployment procedure to deploy
the pool, pool configurator, ACL manager, and AaveOracle with **mock price sources** (normal for
testnets):

```bash
cd aave-v3-origin
# set up Foundry env per the repo README (forge build, .env with SEPOLIA_RPC + deployer key)
# run the repo's market deployment (its batched DeployAaveV3MarketBatched script) with a
# MarketInput that uses:
#   - a mock USDC (6 decimals)          as the debt/reserve asset
#   - a mock collateral token (18 dec.) as the collateral asset
#   - two mock price sources (setPrice) wired into the AaveOracle
# Record the deployed addresses.
cd ..
```

Then capture the addresses in `.env`:

```bash
AAVE_POOL=0x…
AAVE_POOL_CONFIGURATOR=0x…
AAVE_ACL_MANAGER=0x…
MOCK_USDC=0x…
MOCK_COLLATERAL=0x…
MOCK_USDC_SOURCE=0x…
MOCK_COLLATERAL_SOURCE=0x…
SOURCE_POOL=$AAVE_POOL
DEBT_ASSET=$MOCK_USDC
```

> The mock price sources must implement `setPrice(uint256)`. Aave's `AaveOracle` reads
> `getAssetPrice(asset)` per asset; configure it to point at the two mock sources.

## 3. Fund the market (supply + borrow)

```bash
ENABLE_LIVE=1 npx ts-node scripts/aave/setup-market.ts
```

This configures the reserves (USDC borrowable, collateral usable as collateral), mints test
balances, has the depositor supply USDC, and has the borrower supply collateral + borrow USDC.
It prints the depositor's `SUPPLY_TX_HASH` — save it:

```bash
SUPPLY_TX_HASH=0x…
```

## 4. Create the real deficit

```bash
ENABLE_LIVE=1 npx ts-node scripts/aave/crash-and-liquidate.ts
```

This crashes the collateral mock oracle (`setPrice(1)`), liquidates the now-underwater position,
and finds the `DeficitCreated` event in the liquidation receipt:

```bash
DEFICIT_TX_HASH=0x…
```

## 5. Deploy Backstop on CC3

```bash
ENABLE_LIVE=1 npx hardhat run scripts/deploy.ts --network cc3
```

Prints an env block — paste it into `.env`:

```bash
BACKSTOP_ADDRESS=0x…
POOL_TOKEN=0x…
```

Underwrite capacity + set a premium rate (one-liners with the client or via the web UI):

```bash
# via hardhat console or your own script:
#   usd.mint(uw, amount); usd.approve(backstop, amount); backstop.underwrite(DEBT_ASSET, amount)
#   backstop.setPremiumRate(DEBT_ASSET, 500)   # 5% APY
```

## 6. Run the demo

```bash
ENABLE_LIVE=1 npx hardhat run scripts/demo.ts
```

Flow (≈15 s after attestation per step):

1. finds `DEFICIT_TX_HASH` on Sepolia, waits until the block is attested,
2. fetches the proof from the CC3 proof builder,
3. `submitDeficitProof` on CC3 → coverage committed (event created),
4. (if `SUPPLY_TX_HASH` set) `claim` for the depositor → supply registered,
5. after the claim window (shorten it via `backstop.setClaimWindowBlocks(60)` for a quick demo),
   anyone can call `finalizeEvent(eventId)` → pro-rata payout to depositors.

## 7. Frontend

```bash
cd web
cp .env.example web/.env.local
# fill VITE_BACKSTOP_ADDRESS / VITE_POOL_TOKEN
npm install && npm run dev
```

Left pane: the Aave market on Sepolia (real RPC reads). Right pane: the Backstop policy on CC3
(pool balance, capacity, coverage events). With no contract configured it shows the last **real**
proof (the fixture) and its decode.

## 8. CI

`npm ci && npx hardhat compile && npx hardhat test` runs in CI on every push — deterministic,
no keys. The live steps are gated (`workflow_dispatch` + `LIVE_RPC` secret) and never fail CI.
