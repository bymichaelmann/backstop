# Backstop

**Decentralized deposit insurance for DeFi lending markets.**

When an Aave v3 lending market registers **bad debt** on Ethereum (a liquidation recovered less
collateral than the debt), Backstop pays the affected depositors — and **nobody approves the
claim**. The blockchain testifies and the contract pays.

Underwriters deposit stablecoins into a pool on Creditcoin backing one curated lending market.
They set their own premium rate in basis points. There is **no oracle, no committee, no vote,
no price feed** anywhere in the system: inception, premium, trigger and payout. The only external
input is an Ethereum transaction, proven by the Attestcoin protocol on Creditcoin.

```
┌───────────────────────────┐        ┌──────────────────────────────┐
│  Ethereum Sepolia         │        │  Creditcoin CC3 testnet      │
│                           │        │                              │
│  Aave v3 pool emits       │        │  Backstop (ASC)              │
│  DeficitCreated(user,     │───────▶│  1. anyone submits the       │
│  debtAsset, amount)       │ proof  │     inclusion proof          │
│                           │        │  2. Attestcoin precompile    │
│  depositor's Supply tx    │───────▶│     verifies (~1 block)      │
│  (before the deficit)     │ proof  │  3. contract decodes the     │
│                           │        │     event, commits payout    │
│                           │        │  4. depositors claim pro-    │
│                           │        │     rata by proof of supply  │
└───────────────────────────┘        └──────────────────────────────┘
```

- **The trigger is a proven on-chain event, not a feed.** `DeficitCreated` is emitted by Aave
  v3.1+ when a liquidation creates bad debt. Anyone can submit the Attestcoin inclusion proof of
  that transaction; the BlockProver precompile verifies it natively on Creditcoin and the
  contract pays — in the same transaction.
- **Self-dealing is closed structurally.** The borrower who caused the deficit can never be a
  beneficiary. Depositors claim by proving — with a second inclusion proof — that they supplied
  the insured asset *before* the deficit block.
- **Claims are pro-rata and deterministic.** Claimants register their proven supply during a
  window; once it closes, anyone can trigger the distribution: each claimant gets
  `supply / total proven supply × covered amount`, computed on-chain from a frozen denominator.

## Why this design

Live aToken balances are not readable cross-chain — no one can snapshot "who held what" at the
deficit block from Creditcoin. The honest, fully-provable model is to let each depositor prove
their own `Supply` event (which is on the source chain and attested by Creditcoin) and compute
shares against the total proven supply. Every number in the system is either a proven on-chain
fact or a deterministic computation over one.

## Repository layout

```
contracts/            Backstop.sol (the ASC), interfaces, mocks
src/                  BackstopClient (ProofBuilder + ChainInfo + contract), EvmV1 decode mirror
scripts/              deploy, replay-real-liquidation, demo, aave scenario
test/                 deterministic tests + the real-proof fixture
web/                  split-screen demo frontend (Vite + React)
docs/                 attestcoin-integration, spike verdict, testnet deployment runbook
aave-v3-origin/       submodule (tag v3.3.0) — the demo market codebase
```

## Getting started

```bash
git clone --recurse-submodules https://github.com/bymichaelmann/backstop.git
cd backstop
npm install
npx hardhat compile
npx hardhat test          # deterministic, no RPC, no keys
```

The deterministic suite includes the **real-proof fixture test**: the genuine Attestcoin proof of
a real Aave V3 Sepolia liquidation transaction
(`0xf62ad3115eb3dd89e28813ac59a9d1cc850048a9c064e79b2d6ae8f83eae10cb`, pool
`0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951`) is decoded, its Merkle proof re-computed and the
exact `LiquidationCall` values asserted — the same values the spike verified on-chain via
`eth_call` against the CC3 precompile.

Replay that proof yourself (no keys needed):

```bash
npx hardhat run scripts/replay-real-liquidation.ts
```

It decodes the fixture offline, re-computes the Merkle root, then runs the read-only `verify` and
`calculateTxIndex` against the real precompile on CC3 testnet.

## Running the full product (live)

Everything live is **gated** behind `ENABLE_LIVE=1` and a funded key — see
[`docs/testnet-deployment.md`](docs/testnet-deployment.md) for the complete runbook: faucets,
deploying the demo Aave v3.1 market on Sepolia, crashing the mock oracle, creating the real
`DeficitCreated`, and running the demo.

```bash
# 1. deploy Backstop on CC3
ENABLE_LIVE=1 npx hardhat run scripts/deploy.ts --network cc3

# 2. after the aave scenario creates a deficit:
DEFICIT_TX_HASH=0x… SUPPLY_TX_HASH=0x… ENABLE_LIVE=1 npx hardhat run scripts/demo.ts
```

## Frontend

```bash
cd web && npm install && npm run dev
```

Split-screen: left pane reads the Aave market on Sepolia (liquidation / deficit events), right
pane reads the Backstop policy on CC3 (pool balance, capacity, coverage events). When no
contract is configured it shows the last **real** proof (the fixture) with its decode. Everything
displayed is real on-chain data.

## Documentation

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — system design, pool math, claim model
- [`docs/attestcoin-integration.md`](docs/attestcoin-integration.md) — the precompile, EvmV1
  encoding, receipt decoding, security checks
- [`docs/spike.md`](docs/spike.md) — the gate verdict: the real proof, the real `eth_call`
  results, the verified decode
- [`docs/testnet-deployment.md`](docs/testnet-deployment.md) — live runbook for the tester

## License

MIT
