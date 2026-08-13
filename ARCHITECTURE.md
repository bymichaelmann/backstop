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
| `Backstop` | CC3 | Underwriter pool, deficit proof ingestion, claims, distribution |
| `INativeQueryVerifier` | CC3 precompile `0x…0FD2` | Verifies tx inclusion (Keccak Merkle + continuity chain) |
| `ChainInfo` precompile `0x…0FD3` | CC3 | Attestation bounds, supported chains |
| `EvmV1Decoder` | linked library (CC3: `0x731c…F9f`) | Decodes the EvmV1-encoded receipt |
| Aave v3 pool | Sepolia | Emits `DeficitCreated` / `Supply` / `LiquidationCall` |
| `BackstopClient` (`src/`) | off-chain | Proof builder + chain-info + contract glue |

## 2. The payout path

```
DeficitCreated(tx) on Sepolia
   │  (anyone)
   ▼
submitDeficitProof(chainKey, height, txBytes, merkleProof, continuityProof)
   │
   ├─ 1. verifyAndEmit() on the 0xFD2 precompile   (reverts on bad proof)
   ├─ 2. calculateTxIndex(merkleProof)             (replay key, LSB-first)
   ├─ 3. decodeReceiptFields(txBytes)              (linked EvmV1Decoder)
   │        require receiptStatus == 1
   ├─ 4. getLogsByEventSignature(DeficitCreated)
   │        require emitter == registered source pool
   │        user = topics[1], debtAsset = topics[2], amount = data
   ├─ 5. coveredAmount = min(amountCreated, availableCoverage)
   │        availableCoverage = min(capacity − committed, balance − reserve)
   └─ 6. push CoverageEvent; committed += covered; reserve += covered
            emit DeficitProven(...)
```

The payout is **committed atomically with the proof**. Underwriters' capacity is now exposed and
cannot be withdrawn until the event resolves.

## 3. Claims: proof-of-supply, pro-rata, frozen denominator

Live aToken balances are not readable cross-chain, so "who was a depositor at the snapshot
block" is answered the only way that is provable end-to-end: each depositor proves their own
`Supply` event from the Aave pool:

```solidity
event Supply(
  address indexed reserve,      // topics[1] — the insured asset
  address user,                 // data      — the actor (may differ)
  address indexed onBehalfOf,   // topics[2] — the beneficiary — must equal the claimant
  uint256 amount,               // data
  uint16 indexed referralCode   // topics[3]
);
```

**Snapshot model** (deliberate): the snapshot block is the deficit transaction's block. A valid
claim proof must show a `Supply` log with `onBehalfOf == msg.sender`, asset == the insured
debt asset, emitted by the source pool, at a block height **strictly below** the deficit block.

Two phases, so nobody can game the order:

1. **Window** (`claim()`): anyone proves their supply and registers it. Multiple supply events
   accumulate per claimant. Replay-safe per (event, chain, height, txIndex, claimant).
2. **Distribution** (`finalizeEvent()`): after the window, anyone can trigger it. Each registered
   claimant receives `coveredAmount × supply_i / totalProvenSupply` — the denominator is frozen
   at finalize, so the payout is exact pro-rata, order-independent, fully on-chain. The
   unclaimed remainder is released back to the pool.

Self-dealing is closed structurally: the borrower who caused the deficit (`DeficitCreated.user`)
is barred from claiming, and the claim path requires a pre-deficit `Supply` proof anyway.

## 4. Underwriter pool math

- `underwrite(market, amount)` — deposit pool token; `principal += amount`, `capacity += amount`.
- `setPremiumRate(market, rateBps)` — per-underwriter annual rate (≤ 10_000 bps). Premiums
  accrue **linearly per block** at `principal × rateBps × dt / (BLOCKS_PER_YEAR × 10_000)`,
  `BLOCKS_PER_YEAR = 2_102_400` (12 s blocks). No price feed anywhere.
- `withdrawPremiums(market)` — take accrued premiums (claims have priority over the pool balance).
- `withdrawUnderwriting(market, amount)` — withdraw unexposed principal only:
  `free = principal − principal × (losses + reserve) / capacity`, capped by available liquidity.

Pool invariants:

- `availableCoverage = min(capacity − committed, balance − reserve)` — the contract never commits
  more than it can actually pay; claims are always payable while `balance ≥ reserve`.
- `reserve = Σ over open events (coveredAmount − claimedAmount)` — recomputed on the fly for
  withdrawals/sweeps.
- When an event finalizes, `committed` and `reserve` shrink by the full `coveredAmount`;
  the distributed portion is booked as permanent `losses`.

## 5. Trust model

| Question | Answer |
|---|---|
| Who can submit a deficit proof? | Anyone. Verifying is expensive in gas, so a relayer does it. |
| Who can claim? | The depositor (`onBehalfOf`) proven by a Supply log before the deficit. |
| What if the borrower was also a depositor? | Still barred — `deficitUser` can never claim. |
| What stops fake proofs? | The Attestcoin precompile (reverts on invalid Merkle/continuity). |
| What stops double-spending the pool? | Replay protection + `committed` accounting + reserve checks. |
| What stops a depositor over-claiming? | `onBehalfOf == claimant`, per-event replay keys, frozen pro-rata denominator. |
| Who sets premiums/prices? | Underwriters set their own bps rate. There are no prices. |

## 6. Security notes (documented limits)

- The claim window is a **claim deadline**, not a coverage window: after it closes, unclaimed
  coverage returns to the pool. The window is owner-configurable.
- `finalizeEvent` iterates registered claimants; gas grows linearly with claimant count. A
  production deployment should bound this (batch finalization) — the demo is fine with
  reasonable participant counts.
- The pool token is a mock (MockUSD) for testnets; mainnet would use an audited stablecoin.
- The owner can pause the contract and sweep non-pool tokens; the pool token itself can only be
  swept up to the unreserved, unwithdrawable remainder.
