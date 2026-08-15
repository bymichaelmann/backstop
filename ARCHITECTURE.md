# Backstop — architecture

## 1. System overview

Backstop is a smart contract system on Creditcoin (CC3 testnet) that insures a curated DeFi
lending market on an attested source chain (Ethereum Sepolia). The insured event is **bad debt**,
which Aave v3.1+ reports on-chain with:

```solidity
event DeficitCreated(address indexed user, address indexed debtAsset, uint256 amountCreated);
```

Because the event exists on the *source* chain and Creditcoin attests source-chain blocks via the
Attestcoin protocol, Backstop can treat the event as a **provable fact**: anyone can submit the
inclusion proof of the transaction that emitted it, and the contract can pay out based on what it
decodes from the receipt — no oracle, no committee, no vote.

### Components

| Component | Where | Role |
|---|---|---|
| `Backstop` | CC3 | Underwriter pool, deficit proof ingestion, surrender claims, distribution |
| `InsuredVault` | Sepolia | Custody + non-transferable receipts; burns on surrender (immutable) |
| `INativeQueryVerifier` | CC3 precompile `0x…0FD2` | Verifies tx inclusion (Keccak Merkle + continuity chain) |
| `ChainInfo` precompile `0x…0FD3` | CC3 | Attestation bounds, supported chains |
| `EvmV1Decoder` | linked library (CC3: `0x731c…F9f`) | Decodes the EvmV1-encoded receipt |
| Aave v3 pool | Sepolia | Emits `DeficitCreated` / `Supply` / `LiquidationCall` |
| `BackstopClient` + `VaultClient` (`src/`) | off-chain | Proof builder + chain-info + contract glue |

## 2. The payout path

```
DeficitCreated(tx) on Sepolia
   │  (anyone)
   ▼
submitDeficitProof(chainKey, height, txBytes, merkleProof, continuityProof)
   │
   ├─ 1. verifyAndEmit() on the 0xFD2 precompile   (reverts on bad proof)
   ├─ 2. calculateTxIndex(merkleProof)             (tx position; stored on the event)
   ├─ 3. per-asset replay key: keccak256(abi.encode(chainKey, keccak256(txBytes), debtAsset))
   │        (tx+asset-intrinsic; an asset skipped for zero coverage does NOT consume its key)
   ├─ 4. decodeReceiptFields(txBytes)              (linked EvmV1Decoder)
   │        require receiptStatus == 1
   ├─ 5. PASS 1 — aggregate: every valid DeficitCreated log is folded into per-asset sums
   │        (user = topics[1], debtAsset = topics[2], amount = data; same parse filters for
   │        ALL passes — foreign emitters / malformed / zero-amount / unregistered skipped)
   ├─ 6. PASS 2 — size ONCE per asset, first-appearance order:
   │        coveredAmount = min(Σamounts for this asset, availableCoverage)
   │        availableCoverage = min(capacity − committed, balance − totalReserve)
   │        an asset with zero remaining coverage is SKIPPED (its key NOT set → re-submittable)
   └─ 7. push CoverageEvent; committed += covered; reserve += covered; totalReserve += covered
            emit DeficitProven(..., Σamounts, coveredAmount)   (+ PASS 3 bars EVERY aggregated borrower)
```

The coverage is **committed atomically with the proof**. Underwriters' capacity is now exposed
and cannot be withdrawn until the event resolves.

## 3. The claim model: Attested Surrender Receipts (Approach I)

### Why not proof-of-Supply (the red team found C1)

The Attestcoin precompile proves **transaction inclusion**, not account state. Proving a past
`Supply` event proves a *flow*, not a *balance at the deficit block* — exploitable by:

- **(a) exited depositors** — supplied then withdrew; the old Supply proof is still valid;
- **(b) flash-supply** — atomically supply + claim + withdraw;
- **(c) recycled loops** — the same capital re-supplied many times to inflate proven supply.

A storage-proof snapshot of aToken balances is impossible on this stack, so Approach I makes
eligibility a **one-time consumable capability that immutable source-chain code destroys
atomically**:

### The vault

Depositors deposit the insured asset through the immutable `InsuredVault` (Sepolia), which
supplies to Aave and mints a **non-transferable receipt**:

```solidity
struct Receipt { address owner; uint256 principal; uint256 aTokenAmount; uint64 depositBlock; ReceiptState state; }
enum ReceiptState { NONE, ALIVE, WITHDRAWN, SURRENDERED }
```

- `deposit(amount)` → pulls the asset, supplies it to Aave (vault custodies the aTokens), mints a
  receipt stamped with the vault's own `block.number`.
- `withdraw(receiptId)` → returns the principal, **consumes** the receipt (`WITHDRAWN`).
- `surrender(receiptId, deficitBlock, deficitTxIndex, payoutAddr)` → **burns** the receipt
  (`SURRENDERED`, irreversible), locks the aTokens, and emits:

```solidity
event PositionSurrendered(
  bytes32 indexed nullifier,      // keccak256(abi.encode(vault, receiptId))
  bytes32 indexed policyId,       // must equal the Backstop market's policyId
  uint64 deficitBlock,            // data
  uint64 deficitTxIndex,          // data
  address indexed owner,
  uint256 principal,              // data
  uint64 eligibleBlock,           // data — depositBlock + eligibilityDelayBlocks
  address payoutAddr              // data — CC3 recipient, fixed at surrender
);
```

The vault is deliberately dumb: it never checks anything about the deficit. The only field
Backstop trusts for snapshot soundness — `eligibleBlock` — is derived from the vault's own
`block.number`, which cannot be forged.

### The binding: `claimSurrender` (spec §3 — all seven checks load-bearing)

```solidity
claimSurrender(eventId, chainKey, blockHeight /* ⚠ the SURRENDER tx's block */, txBytes, proof…)
```

1. **(1) emitter** — `PositionSurrendered` must come from the registered `market.vault`.
2. **(2) policyId** — the surrender's policyId must equal the market's (epoch roll belt-and-suspenders).
3. **(3)+(4) deficit identity** — `deficitBlock == ev.height && deficitTxIndex == ev.txIndex`:
   the surrender names exactly the one verified deficit. The deficit identity is
   `(chainKey, height, txIndex)` PLUS the market's `policyId` PLUS the §G2 aggregation rule:
   batched deficits for the SAME asset inside ONE tx are AGGREGATED into a single coverage
   event. Coverage is sized **once per asset, in first-appearance order, against the available
   liquidity** — the full same-asset sum is covered up to what the pool has at that asset's
   turn (never partially under-covered by an interleaved co-log consuming the shared liquidity
   between two folds of the same asset). A deficit of a DIFFERENT asset that finds no remaining
   liquidity is skipped without consuming its per-asset key and can be re-submitted later once
   the pool is funded — no deficit is ever lost. ALL the aggregated borrowers are barred from
   claiming.
4. **(5) snapshot soundness** — `eligibleBlock < ev.height`: the position existed strictly before
   the deficit. A position opened at/after the deficit block cannot pass.
5. **(6) self-dealing bar** — `owner != ev.deficitUser`.
6. **(7) replay** — `processedSurrenders[nullifier]` (contract-level; combined with the vault's
   burn, two independent layers).

Anti-front-run: `payoutAddr` is fixed by the receipt owner inside `surrender()` and embedded in
the vault log, so anyone may relay the proof; funds always go to `payoutAddr`.

### Distribution: `finalizeEvent` (strict CEI)

```solidity
finalized = true; committed -= C; reserve -= C; totalReserve -= C;   // EFFECTS FIRST
for each surrender: payout = (W <= C) ? principal : mulDiv(C, principal, W);
```

Math guarantees: if `W ≤ C`, Σ payout = W ≤ C; if `W > C`, Σ mulDiv(C, pᵢ, W) ≤ C (round-down).
**Never pays more than C.** `finalized` is set before any transfer, so re-entrant finalize
reverts (I4). The remainder `C − distributed` is released back to the pool.

## 4. Underwriter pool math

- `underwrite(market, amount)` — deposit pool token; `principal += amount`, `totalPrincipal +=
  amount`, `capacity += amount`.
- v1 has **no premium engine** (C2 removed — see disclosures): underwriters provide capital
  without earning on-chain yield in v1.
- `withdrawUnderwriting(market, amount)` — withdraw unexposed principal only:
  `free = principal − principal × (losses + reserve) / capacity`, capped by available liquidity.

Pool invariants:

- `availableCoverage = min(capacity − committed, balance − totalReserve)` — the contract never
  commits more than it can actually pay.
- `totalReserve` is a storage counter (I5): Σ coveredAmount over open events, incremented at
  commit and decremented at finalize. No O(events) loop anywhere in the hot paths.
- `sweep` of the pool token is bounded by `balance − totalPrincipal − totalReserve` (I3) — the
  owner can never drain principal or open-event reserves. Non-pool tokens bypass the check.

## 5. Trust model

| Question | Answer |
|---|---|
| Who can submit a deficit proof? | Anyone. Verifying is expensive in gas, so a relayer does it. |
| Who can claim? | The receipt owner, by surrendering their receipt (irreversible) and proving the surrender. |
| What if the borrower was also a depositor? | Barred by address — the `deficitUser` can never be the receipt owner or the `payoutAddr` (checks 6 + 6b). Identity-level collusion via a borrower-controlled second address is a declared residual (§7). |
| What stops fake proofs? | The Attestcoin precompile (reverts on invalid Merkle/continuity). |
| What stops double-spending the pool? | Tx-intrinsic replay keys + nullifier replay + `committed` accounting + reserve checks. |
| What stops post-deficit deposits claiming? | `eligibleBlock < ev.height` — stamped by the vault from its own block number. |
| What stops front-running a surrender? | `payoutAddr` is fixed at surrender inside the vault log; relaying is harmless. |
| Who sets premiums/prices? | No premiums and no prices in v1. |

## 6. Security invariants (each has a deterministic test)

1. **C1-exited closed** — withdraw consumes the receipt; a withdrawn receipt cannot be
   surrendered (`state == ALIVE` required) → no `PositionSurrendered` → no payout.
2. **C1-flash closed** — a payout requires a live receipt surrendered *and* the async CC3
   pipeline (proof → window → finalize). A flash loan is atomic and cannot hold the forfeited
   position across the async payout; payout ≤ principal and the position is forfeited → no profit.
3. **C1-cycling closed** — one deposit = one receipt; surrender/withdraw consumes it. Re-surrender
   reverts (`not alive`); re-submitting a surrender proof reverts (`already claimed`).
4. **No over-payment** — `Σ payout ≤ coveredAmount` in both `W ≤ C` and `W > C` branches; the
   remainder returns to the pool.
5. **No double-claim** — `processedSurrenders[nullifier]` (contract-level) + the vault's burn.
6. **No surrender-proof front-run harm** — funds always go to the owner-chosen `payoutAddr`
   regardless of who relays the proof.
7. **Post-deficit deposits excluded** — `eligibleBlock = depositBlock + delay` < `ev.height`
   required.
8. **Self-dealing bar (address-level)** — `owner != ev.deficitUser` AND `payoutAddr != ev.deficitUser` (checks 6 + 6b). Identity-level collusion via a borrower-controlled second address is a declared residual (§7).
9. **Solvency** — `sweep` cannot drain principal/reserve (`totalPrincipal + totalReserve`
   bound); no premiums can mint unbacked value; `finalizeEvent` is reentrancy-safe (CEI).
10. **Burn-then-miss-window (documented residual)** — surrender burns irreversibly; if the
    surrender proof is not claimed before `expiryBlock`, the position is forfeited with no
    payout. Not fully closable cross-chain; disclosed in README; the demo uses a comfortable
    window.

## 7. Security notes (documented limits)

- The claim window is a **claim deadline**, not a coverage window: after it closes, unclaimed
  coverage returns to the pool. The window is owner-configurable.
- `finalizeEvent` iterates registered surrenders; gas grows linearly with surrender count. A
  production deployment should bound this (batch finalization) — the demo is fine.
- **Multi-underwriter accounting (#5):** v1 uses simple pro-rata socialization (the
  free-principal formula); with a realized loss, the socialization depends on withdrawal order
  and *new* capital can end up backing *historical* losses. The demo is single-underwriter
  (never triggered). Production multi-underwriter needs NAV/share accounting with loss
  crystallization.
- **Finalize without a bound (#6):** the `finalizeEvent` payout loop is NOT bounded — with
  very many surrenders an event could become unfinalizable by gas. Production: finalize by
  cursor/batch, freezing W (the demo's surrender counts are tiny).
- **Self-dealing residual (address-level only):** the bar rejects `deficitUser` as owner or
  `payoutAddr`; a borrower controlling a second address could collect through it. Not closable
  in an address-only cross-chain model; not profitable (the accomplice's real capital is
  forfeited).
- The pool token is a mock (MockUSD) for testnets; mainnet would use an audited stablecoin.
- The owner can pause the contract and sweep non-pool tokens; the pool token itself can only be
  swept up to the balance above `totalPrincipal + totalReserve`.
- `eligibilityDelayBlocks` is 0 in the demo; production should set ≥ a few minutes of blocks to
  defeat mempool front-running of a visible deficit.
