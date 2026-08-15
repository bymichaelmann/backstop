# Backstop

**Decentralized deposit insurance for DeFi lending markets.**

When an Aave v3 lending market registers **bad debt** on Ethereum (a liquidation recovered less
collateral than the debt), Backstop pays the affected depositors — and **nobody approves the
claim**. The blockchain testifies and the contract pays.

Underwriters deposit stablecoins into a pool on Creditcoin backing one curated lending market.
There is **no oracle, no committee, no vote, no price feed** anywhere in the system: inception,
trigger and payout. The only external inputs are Ethereum transactions, proven by the Attestcoin
protocol on Creditcoin.

```
┌────────────────────────────┐        ┌──────────────────────────────┐
│  Ethereum Sepolia          │        │  Creditcoin CC3 testnet      │
│                            │        │                              │
│  InsuredVault (immutable)  │        │  Backstop (ASC)              │
│  - deposits through it     │        │  1. anyone submits the       │
│  - supplies to Aave, mints │        │     deficit inclusion proof  │
│    a NON-TRANSFERABLE      │───────▶│  2. Attestcoin precompile    │
│    receipt                 │ proof  │     verifies                 │
│  - Aave pool emits         │        │  3. contract decodes         │
│    DeficitCreated(user,    │        │     DeficitCreated → event   │
│    debtAsset, amount)      │        │  4. depositor SURRENDERS the │
│  - depositor surrenders    │───────▶│     receipt (Sepolia) and    │
│    the receipt →           │ proof  │     proves the surrender     │
│    PositionSurrendered     │        │  5. pays the payoutAddr      │
└────────────────────────────┘        └──────────────────────────────┘
```

- **The trigger is a proven on-chain event, not a feed.** `DeficitCreated` is emitted by Aave
  v3.1+ when a liquidation creates bad debt. Anyone can submit the Attestcoin inclusion proof of
  that transaction; the BlockProver precompile verifies it natively on Creditcoin and the
  contract commits coverage — in the same transaction.
- **Eligibility is a one-time consumable capability, not a snapshot.** Depositors deposit
  through an immutable `InsuredVault` on Ethereum that supplies to Aave and mints a
  non-transferable receipt. To claim, the depositor *surrenders* the receipt — the vault burns
  it irreversibly and emits `PositionSurrendered`. Backstop pays only against an Attestcoin
  proof of that surrender. Because eligibility is a capability that immutable source-chain code
  consumes atomically, a **withdrawn, flash-supplied, or recycled position has no live receipt
  to surrender**.
- **Self-dealing is barred at the address level.** The contract rejects any surrender whose
  owner **or** `payoutAddr` is the borrower who caused the deficit (checks 6 and 6b) — the
  borrower can never name their own address as the payout recipient, even if they held a vault
  position. Identity-level collusion (the borrower collecting through a *different* address
  they control) is **not** closable in an address-only cross-chain model and is a declared
  known limit (disclosure 7 below) — it is not profitable, because the accomplice forfeits
  real capital (their surrendered position) to collect.
- **Claims are pro-rata and deterministic.** Surrendered receipts are registered during a
  window; once it closes, anyone can trigger the distribution: each surrenderer gets
  `min(principal, covered × principal / total surrendered)`, computed on-chain from a frozen
  denominator. The contract never pays more than the covered amount.

## Auto red-teaming (why not proof-of-Supply?)

Our first design proved a past `Supply` event as the claim weight. We red-teamed it and found
that proving a Supply *event* proves a **flow**, not a **balance at the deficit block** —
exploitable by exited/flash/recycled positions. The Attestcoin precompile proves transaction
inclusion, not account state, so a storage-proof snapshot is impossible on this stack. We
redesigned around the primitive that *is* available: **make holding a position a consumable
on-chain capability, provable by the inclusion of the tx that consumes it.**

> Oracle-free, parametric, and now genuinely per-depositor: the trigger is a cryptographically
> proven Aave bad-debt event; payouts go pro-rata to depositors who prove they surrendered a
> real, pre-deficit position; no committee, vote, or price feed anywhere.

The security invariants that make this sound (each with a deterministic test) are enumerated in
[`ARCHITECTURE.md`](ARCHITECTURE.md#security-invariants): the C1 attack classes, snapshot
soundness (`eligibleBlock < deficit block`), no over-payment, no double-claim, anti-front-run,
and solvency.

## Disclosures (honesty bar — read before using)

1. **Burn-then-miss-window:** surrender is irreversible on Ethereum; if the surrender proof is
   not finalized on CC3 within the claim window, the position is forfeited with no payout. Not
   fully closable cross-chain (Ethereum can't read CC3) — the demo uses a comfortable window.
2. **Surrendered collateral disposition** (subrogation) is out of scope in v1 — surrendered
   aTokens are locked in the vault.
3. **No premium/yield model** in v1 (underwriters provide altruistic/demo capital); aToken
   interest accrues to the vault as surplus.
4. **Trust relocation, not elimination:** the vault is new unaudited custody code; Backstop
   inherits Aave's source-chain governance risk (a malicious pool proxy upgrade could forge
   `DeficitCreated`). Backstop insures the *occurrence* of the proven deficit event, not that
   the deficit remains outstanding at payout, and paying a CC3 address does not itself
   recapitalize Aave — settlement-token basis risk applies.
5. **Coverage limited to vault opt-in depositors**, not all Aave suppliers.
6. **Multi-underwriter accounting (#5):** v1 socializes a realized loss by simple pro-rata
   (the free-principal formula); with several underwriters, socialization depends on
   withdrawal order and *new* capital can end up backing *historical* losses. The demo is
   single-underwriter (never triggered). Production multi-underwriter needs NAV/share-style
   accounting with loss crystallization.
7. **Finalize without a bound (#6):** the payout loop in `finalizeEvent` iterates every
   registered surrender in one tx; with very many surrenders an event could become
   unfinalizable by gas. Production needs cursor/batch finalization freezing W.

## Repository layout

```
contracts/            Backstop.sol (the ASC), InsuredVault.sol (source-chain receipt vault), interfaces, mocks
src/                  BackstopClient + VaultClient (ProofBuilder + ChainInfo + contracts), EvmV1 decode mirror
scripts/              deploy-vault, deploy, full-live-loop, demo, replay-real-liquidation, aave scenario
test/                 deterministic tests + real-proof fixtures (deficit + surrender)
web/                  split-screen demo frontend (Vite + React)
docs/                 attestcoin-integration, spike verdict, testnet deployment runbook
aave-v3-origin/       submodule (tag v3.3.0) — the demo market codebase (never compiled here;
                      the vault uses only the minimal IAavePool/IERC20 interfaces)
```

## Getting started

```bash
git clone --recurse-submodules https://github.com/bymichaelmann/backstop.git
cd backstop
npm install
npx hardhat compile
npx hardhat test          # deterministic, no RPC, no keys
```

The deterministic suite includes **real-proof fixture tests**: the genuine Attestcoin proof of a
real Aave V3 Sepolia liquidation transaction
(`0xf62ad3115eb3dd89e28813ac59a9d1cc850048a9c064e79b2d6ae8f83eae10cb`) **and** the genuine
proof of the live-run `PositionSurrendered` tx (`0xb2b5c911…c5a564`) are decoded offline, their
Merkle proofs re-computed and the exact event values asserted — the same values the live run
verified on-chain.

Replay the deficit-side proof yourself (no keys needed):

```bash
npx hardhat run scripts/replay-real-liquidation.ts
```

It decodes the fixture offline, re-computes the Merkle root, then runs the read-only `verify` and
`calculateTxIndex` against the real precompile on CC3 testnet.

## Running the full product (live)

Everything live is **gated** behind `ENABLE_LIVE=1` and funded keys — see
[`docs/testnet-deployment.md`](docs/testnet-deployment.md) for the complete runbook. The one-shot
loop (deposit → deficit → surrender → claim → payout) is:

```bash
# 1. deploy the InsuredVault on Sepolia (needs VAULT_ADDRESS later)
ENABLE_LIVE=1 npx hardhat run scripts/deploy-vault.ts --network sepolia

# 2. deploy Backstop on CC3
ENABLE_LIVE=1 npx hardhat run scripts/deploy.ts --network cc3

# 3. run the full loop (creates its own fresh deficit)
ENABLE_LIVE=1 npx hardhat run scripts/full-live-loop.ts
```

## Frontend

```bash
cd web && npm install && npm run dev
```

Split-screen: left pane reads the Aave market on Sepolia (liquidation / deficit / supply
events), right pane reads the Backstop policy on CC3 (pool balance, capacity, coverage events).
When no contract is configured it shows the last **real** proof (the fixture) with its decode.
Everything displayed is real on-chain data.

## Documentation

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — system design, the surrender↔deficit binding,
  security invariants
- [`docs/attestcoin-integration.md`](docs/attestcoin-integration.md) — the precompile, EvmV1
  encoding, receipt decoding, security checks
- [`docs/spike.md`](docs/spike.md) — the gate verdict: the real proof, the real `eth_call`
  results, the verified decode
- [`docs/testnet-deployment.md`](docs/testnet-deployment.md) — live runbook for the tester
- [`RUN-LOG.md`](RUN-LOG.md) — the verified live run with real tx hashes

## License

MIT
