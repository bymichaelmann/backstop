# Attestcoin integration — deep dive

This document explains exactly how Backstop talks to the Attestcoin / USC stack on Creditcoin:
the BlockProver precompile, the EvmV1 transaction encoding, receipt decoding, and the security
checks the contract performs.

## 1. The precompile (`0x…0FD2`)

The BlockProver precompile at `0x0000000000000000000000000000000000000FD2` implements the
`INativeQueryVerifier` interface (vendored at `contracts/interfaces/INativeQueryVerifier.sol`):

```solidity
struct MerkleProofEntry { bytes32 hash; bool isLeft; }
struct MerkleProof { bytes32 root; MerkleProofEntry[] siblings; }
struct ContinuityProof { bytes32 lowerEndpointDigest; bytes32[] roots; }

function verify(uint64 chainKey, uint64 height, bytes calldata encodedTransaction,
                MerkleProof calldata merkleProof, ContinuityProof calldata continuityProof)
                external view returns (bool);
function verifyAndEmit(uint64 chainKey, uint64 height, bytes calldata encodedTransaction,
                       MerkleProof calldata merkleProof, ContinuityProof calldata continuityProof)
                       external returns (bool);
function calculateTxIndex(MerkleProof calldata merkleProof) external view returns (uint64);
```

`verifyAndEmit` is the state-changing entry: it verifies the proof and emits `TransactionVerified`
on success, reverting on failure. Backstop uses it so that a successful verification is an
on-chain, replayable fact — this is what makes "the blockchain testifies" non-refutable.

The `ChainInfo` precompile (`0x…0FD3`) exposes attested heights/bounds and is used by the client
(`PrecompileChainInfoProvider`) to wait for attestation and build continuity proofs.

## 2. EvmV1 transaction encoding

The proof service serves `txBytes` in the canonical checkpoint format (`@gluwa/usc-contracts`):

```
txBytes = abi.encode(uint8 txType, bytes[] chunks)
```

- `chunks[0]` — common fields: `(uint64 nonce, uint64 gasLimit, address from, bool toIsNull,
  address to, uint256 value, bytes data)`
- `chunks[1]` — type-specific fields (EIP-1559: `(uint64 chainId, uint128 maxPriorityFeePerGas,
  uint128 maxFeePerGas, (address,bytes32[])[] accessList, uint8 yParity, bytes32 r, bytes32 s)`)
- **last chunk** — the receipt: `(uint8 receiptStatus, uint64 receiptGasUsed,
  (address,bytes32[],bytes)[] logs, bytes receiptLogsBloom)`; for tx types 0–2 it is `chunks[2]`,
  for types 3–4 it is `chunks[3]`.

Because the receipt — and therefore the **event logs** — are part of the attested payload, the
precompile's verification binds the contract to the true receipt of the true transaction. There
is no way to fabricate a log without breaking the Merkle/continuity proof.

`src/evm-v1.ts` mirrors this layout offline (encode + decode); the deployed `EvmV1Decoder`
library is linked into `Backstop` via DELEGATECALL — the canonical usage — using the pre-deployed
decoder on CC3 at `0x731c345d79Fb8BbDC541f9DF3b6317585F849F9f`.

## 3. Receipt decoding and event extraction

`Backstop` decodes the receipt with the linked decoder and filters logs by event signature:

```solidity
EvmV1Decoder.ReceiptFields memory receipt = EvmV1Decoder.decodeReceiptFields(encodedTransaction);
require(receipt.receiptStatus == 1, "Backstop: receipt failed");
EvmV1Decoder.LogEntry[] memory logs =
    EvmV1Decoder.getLogsByEventSignature(receipt, DEFICIT_CREATED_SIG);
```

### `DeficitCreated` — the trigger

```solidity
event DeficitCreated(address indexed user, address indexed debtAsset, uint256 amountCreated);
// topics[1] = user, topics[2] = debtAsset, data = abi.encode(uint256 amountCreated)
```

Checks applied to every matching log:

1. `log.address_ == sourcePools[chainKey]` — the emitter must be the registered Aave pool.
2. `topics.length >= 3` — well-formed event.
3. `amountCreated > 0` — a real deficit.
4. the market keyed by `debtAsset` must be registered **for that chain and that pool**.

### `PositionSurrendered` — the claim proof (Approach I)

```solidity
event PositionSurrendered(bytes32 indexed nullifier, bytes32 indexed policyId,
                         uint64 deficitBlock, uint64 deficitTxIndex,
                         address indexed owner, uint256 principal,
                         uint64 eligibleBlock, address payoutAddr);
// topics = [sig, nullifier, policyId, ownerPadded]
// data   = abi.encode(uint64 deficitBlock, uint64 deficitTxIndex, uint256 principal,
//                     uint64 eligibleBlock, address payoutAddr)
```

Emitted by the immutable `InsuredVault` (source chain) when a receipt is surrendered — the
receipt is burned irreversibly. Claim checks (`Backstop.claimSurrender`):

1. emitter == `market.vault` — the registered InsuredVault.
2. `policyId` == market policyId — epoch binding.
3. `deficitBlock`/`deficitTxIndex` == the event's height/txIndex — binds this surrender to
   exactly the one verified deficit (`(chainKey, height, txIndex)` is globally unique).
4. `eligibleBlock < event.height` — the position existed strictly before the deficit
   (`eligibleBlock` is stamped by the vault from its own block.number).
5. `owner != event.deficitUser` — the borrower is structurally barred.
6. `processedSurrenders[nullifier]` not set — one claim per receipt, ever.

The `Supply` event is still decoded by the client (read-only frontend monitoring) but is **no
longer part of the claim path** — the old claim-by-`Supply` model was retired (C1, see
README "Auto red-teaming").

## 4. Merkle + continuity verification (what the precompile checks)

```
leaf  = keccak256(0x00 ‖ encodedTransaction)
inner = keccak256(0x01 ‖ left ‖ right)          // missing right sibling = ZERO_HASH
digest(n) = keccak256(uint64(n) ‖ root(n) ‖ digest(n-1))
```

- The Merkle path is **LSB-first**: `calculateTxIndex` reconstructs the tx index from the
  sibling path (`bit i = isLeft ? 1 : 0`), matching the proof service's `txIndex`.
- `continuityProof.roots[0]` must equal the transaction block's Merkle root; the continuity
  chain must terminate in a digest attested on Creditcoin.

`test/fixtures/encoded-transactions.ts` implements this scheme offline so the deterministic
tests can build and verify proofs without a network; `MockVerifier` (injected at `0xFD2` via
`hardhat_setCode`) implements it on-chain so contracts exercise the real call path.

## 5. Replay protection & keying

- Deficit proofs: `processedQueries[keccak(chainKey, keccak(txBytes), debtAsset)]` — per-asset
  replay key: each (tx, asset) pair can be processed at most once, so assets are independent
  and one skipped for lack of coverage stays re-submittable later. (Same-asset deficits inside
  one tx are aggregated into a single coverage event.)
- Surrenders: `processedSurrenders[keccak(chainKey, nullifier)]` (contract-level) — a receipt
  is claimable exactly once, ever; the vault's burn is the second, independent layer.

## 6. Why no oracle / price feed

Every decision point is a deterministic function of proven facts:

| Decision | Input |
|---|---|
| Did bad debt happen? | `DeficitCreated` log inside a precompile-verified receipt |
| How much? | `amountCreated` decoded from that log |
| Who is covered? | depositors who surrendered a pre-deficit receipt (`PositionSurrendered` proven) |
| How much does each get? | frozen pro-rata over surrendered principal, capped at the covered amount |
| Premiums? | none in v1 (see README disclosures) |

The only external inputs in the entire system are Ethereum transactions proven by Attestcoin.
