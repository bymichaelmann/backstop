# Spike verdict — the gate is passed

The gate question: *does the Attestcoin/USC precompile, given an inclusion proof of an Ethereum
transaction, expose the **logs** of the receipt (so we can read Aave's `DeficitCreated` event)?*

**Answer: YES.** The EvmV1 `encodedTransaction` includes the full receipt with logs. Everything
below was gathered and verified **on-chain** (CC3 testnet) before this product was built.

## 1. The official decoder

`@gluwa/usc-contracts` `EvmV1Decoder.sol` (v0.1.2):

- `decodeReceiptFields(bytes)` → `ReceiptFields{ uint8 receiptStatus, uint64 receiptGasUsed,
  LogEntry[] receiptLogs, bytes receiptLogsBloom }` where
  `LogEntry{ address address_, bytes32[] topics, bytes data }`.
- `getLogsByEventSignature(ReceiptFields, bytes32)` filters logs by `topics[0] == eventSignature`.
- Layout: `txBytes = abi.encode(uint8 txType, bytes[] chunks)`; for tx types 0–2 the receipt is
  `chunks[2]`; for types 3–4 it is `chunks[3]`.
  Decoder: `(uint8, uint64, tuple(address,bytes32[],bytes)[], bytes)`.

## 2. Real on-chain validation (already executed)

**Real Aave v3 Sepolia liquidation transaction:**

- tx: `0xf62ad3115eb3dd89e28813ac59a9d1cc850048a9c064e79b2d6ae8f83eae10cb`
- pool: `0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951` (the Aave V3 Sepolia POOL)
- block `11460759` (= the attested header), txIndex `73`; the event
  `LiquidationCall(address indexed collateralAsset, address indexed debtAsset, address indexed
  user, uint256 debtToCover, uint256 liquidatedCollateralAmount, address liquidator, bool
  receiveAToken)` fired in that tx.

**Live proof builder** (`https://prover.cc3-testnet.creditcoin.network`):

```
GET /api/v1/proof-by-tx/1/0xf62ad3115eb3dd89e28813ac59a9d1cc850048a9c064e79b2d6ae8f83eae10cb
```

served `{chainKey: 1, headerNumber: 11460759, txIndex: 73, txBytes (14210 bytes),
merkleProof{root, siblings[7]}, continuityProof{lowerEndpointDigest, roots[42]}, cached: true}`.
The full JSON is preserved at `test/fixtures/real-sepolia-liquidation-proof.json` and re-used by
the deterministic tests and the replay script.

**Decode of that txBytes** (verified): txType 2, receiptStatus 1, 16 logs. The `LiquidationCall`
log is present and fully decodable:

```
emitter                    = 0x6Ae43d…8951
topics[1] (collateralAsset) = 0x29f2d40b0605204364af54ec677bd022da425d03
topics[2] (debtAsset)       = 0x94a9d9ac8a22534e3faca9f4e7f2e2cf85d5e4c8
topics[3] (user)            = 0x22b7437086bdcb911fe1777c6edf25d16cc60a18
data = abi.decode(data, (uint256,uint256,address,bool))
  → debtToCover = 10000000000
  → liquidatedCollateralAmount = 18166666
  → liquidator = 0x00F96349F0345b59074094efF68FBeb64C7c7cB3
  → receiveAToken = true
```

**eth_call on CC3 testnet** against the precompile `0x0000000000000000000000000000000000000FD2`:

- `verify(chainKey=1, height=11460759, txBytes, merkleProof, continuityProof)` → `0x…01`
  (**TRUE**)
- `calculateTxIndex(merkleProof)` → **73** (matches the real txIndex; LSB-first sibling path)

## 3. The event to read

From `aave-dao/aave-v3-origin` (`src/contracts/interfaces/IPool.sol`):

```solidity
event DeficitCreated(address indexed user, address indexed debtAsset, uint256 amountCreated);
```

→ `topics[1] = user`, `topics[2] = debtAsset`, `data = uint256 amountCreated`.

> **Version note (checked against the repo):** the `DeficitCreated` event first appears in tag
> **v3.3.0**; tags v3.1.0 and v3.2.0 do not contain it. The submodule is therefore pinned to
> **v3.3.0** (commit `5431379`, `git describe` → `v3.3.0`), and the event signature above is the
> one the contracts read. `Supply` and `LiquidationCall` are unchanged between v3.1.0 and v3.3.0.

## 4. Conclusions

- The precompile exposes receipt logs → the whole design closes. **Build the full product.**
- A real `DeficitCreated` does not currently exist on public Sepolia (Aave v3.1 bad debt is not
  active there); the live demo creates one by deploying `aave-v3-origin` v3.3.0 on Sepolia and
  running a scripted liquidation-with-deficit (keys → gated, `docs/testnet-deployment.md`).
- The deterministic tests use an ABI-faithful `DeficitCreated` fixture built from the real
  interface + the real-proof mechanics; the live demo creates the real event.
- One correction found during the build: CC3 testnet currently reports **chainId 102031**
  (not 101519 as originally assumed) — `hardhat.config.ts` and `src/config.ts` use 102031.

## 5. Reproducing

Everything in this document is reproducible from the repo, deterministically and without keys:

```bash
npx hardhat test test/real-proof.test.ts    # decode + merkle + mock-precompile assertions
npx hardhat run scripts/replay-real-liquidation.ts
```

The replay script re-runs the decode and the offline Merkle computation, then performs the
read-only `verify`/`calculateTxIndex` eth_calls against the real CC3 precompile.
