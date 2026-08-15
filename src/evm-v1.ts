/**
 * EvmV1 encoding/decoding + Attestcoin proof helpers — the offline mirror of the canonical
 * `@gluwa/usc-contracts` checkpoint format and the BlockProver verification scheme.
 *
 * These functions are used by the BackstopClient (to decode proofs it submits and to render
 * proof contents), by the deterministic tests, and by the demo scripts. Nothing here touches
 * the network.
 */
import {
  AbiCoder,
  keccak256,
  toUtf8Bytes,
  solidityPacked,
  zeroPadValue,
  toBeHex,
} from "ethers";

export const coder = AbiCoder.defaultAbiCoder();

// ---------------------------------------------------------------------------
// Aave v3 event signatures (exact strings from aave-dao/aave-v3-origin IPool.sol)
// ---------------------------------------------------------------------------

export const DEFICIT_CREATED_SIG = keccak256(toUtf8Bytes("DeficitCreated(address,address,uint256)"));
// MONITORING-ONLY — NOT an eligibility path. Claims are by surrender (Approach I). The Supply
// helpers below exist only so the frontend can render market activity; nothing on-chain claims
// by Supply (the claim-by-Supply model was red-teamed and retired — C1).
export const SUPPLY_SIG = keccak256(toUtf8Bytes("Supply(address,address,address,uint256,uint16)"));
export const POSITION_SURRENDERED_SIG = keccak256(
  toUtf8Bytes("PositionSurrendered(bytes32,bytes32,uint64,uint64,address,uint256,uint64,address)"),
);
export const LIQUIDATION_CALL_SIG = keccak256(
  toUtf8Bytes("LiquidationCall(address,address,address,uint256,uint256,address,bool)"),
);
export const TRANSFER_SIG = keccak256(toUtf8Bytes("Transfer(address,address,uint256)"));

export const ZERO_HASH = "0x0000000000000000000000000000000000000000000000000000000000000000";

export function zeroPad(addr: string): string {
  return zeroPadValue(addr, 32);
}

export function zeroPadUint(value: number | bigint): string {
  return zeroPadValue(toBeHex(BigInt(value)), 32);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LogFixture {
  address: string;
  topics: string[];
  data: string;
}

export interface DecodedReceipt {
  receiptStatus: number;
  receiptGasUsed: bigint;
  receiptLogs: LogFixture[];
  receiptLogsBloom: string;
}

export interface DecodedCommonTx {
  nonce: bigint;
  gasLimit: bigint;
  from: string;
  toIsNull: boolean;
  to: string;
  value: bigint;
  data: string;
}

export interface DecodedEvmTransaction {
  txType: number;
  chunks: string[];
  common: DecodedCommonTx;
  receipt: DecodedReceipt;
}

// ---------------------------------------------------------------------------
// EvmV1 encoding (canonical layout, mirrors @gluwa/usc-contracts EvmV1Decoder)
// ---------------------------------------------------------------------------

export interface EvmTxParams {
  txType?: number;
  from?: string;
  to?: string;
  nonce?: number;
  gasLimit?: number;
  value?: bigint;
  data?: string;
  chainId?: number;
  maxPriorityFeePerGas?: number;
  maxFeePerGas?: number;
  receiptStatus?: number;
  gasUsed?: number;
  logs?: LogFixture[];
  bloom?: string;
}

const DUMMY_ADDR = "0x1111111111111111111111111111111111111111";

/**
 * Encode a transaction + receipt in the canonical EvmV1 `(uint8, bytes[])` layout.
 * Defaults to an EIP-1559 (type 2) transaction, which is what the real Sepolia fixture uses.
 */
export function encodeEvmTransaction(params: EvmTxParams = {}): string {
  const txType = params.txType ?? 2;
  const from = params.from ?? DUMMY_ADDR;
  const to = params.to ?? DUMMY_ADDR;

  const chunk0 = coder.encode(
    ["uint64", "uint64", "address", "bool", "address", "uint256", "bytes"],
    [BigInt(params.nonce ?? 0), BigInt(params.gasLimit ?? 21000), from, false, to, params.value ?? 0n, params.data ?? "0x"],
  );

  let chunk1: string;
  switch (txType) {
    case 0:
      chunk1 = coder.encode(["uint128", "uint256", "bytes32", "bytes32"], [BigInt(1_000_000_000), 0n, ZERO_HASH, ZERO_HASH]);
      break;
    case 1:
      chunk1 = coder.encode(
        ["uint64", "uint128", "tuple(address,bytes32[])[]", "uint8", "bytes32", "bytes32"],
        [BigInt(params.chainId ?? 1), BigInt(1_000_000_000), [], 0, ZERO_HASH, ZERO_HASH],
      );
      break;
    case 2:
      chunk1 = coder.encode(
        ["uint64", "uint128", "uint128", "tuple(address,bytes32[])[]", "uint8", "bytes32", "bytes32"],
        [
          BigInt(params.chainId ?? 1),
          BigInt(params.maxPriorityFeePerGas ?? 1_000_000_000),
          BigInt(params.maxFeePerGas ?? 2_000_000_000),
          [],
          0,
          ZERO_HASH,
          ZERO_HASH,
        ],
      );
      break;
    case 3:
      chunk1 = coder.encode(
        ["uint64", "uint128", "uint128", "tuple(address,bytes32[])[]", "uint256", "bytes32[]", "uint8", "bytes32", "bytes32"],
        [BigInt(params.chainId ?? 1), BigInt(1e9), BigInt(2e9), [], 0n, [], 0, ZERO_HASH, ZERO_HASH],
      );
      break;
    default:
      throw new Error(`Unsupported tx type ${txType}`);
  }

  const receipt = coder.encode(
    ["uint8", "uint64", "tuple(address,bytes32[],bytes)[]", "bytes"],
    [params.receiptStatus ?? 1, BigInt(params.gasUsed ?? 100_000), (params.logs ?? []).map((l) => [l.address, l.topics, l.data]), params.bloom ?? "0x"],
  );

  return coder.encode(["uint8", "bytes[]"], [txType, [chunk0, chunk1, receipt]]);
}

/**
 * Decode an EvmV1-encoded transaction (mirror of the canonical EvmV1Decoder).
 * The receipt chunk is chunks[2] for tx types 0–2 and chunks[3] for types 3–4.
 */
export function decodeEvmTransaction(txBytes: string): DecodedEvmTransaction {
  const [txType, chunks] = coder.decode(["uint8", "bytes[]"], txBytes);
  const receiptChunk = chunks[Number(txType) <= 2 ? 2 : 3];
  const [receiptStatus, receiptGasUsed, logs, receiptLogsBloom] = coder.decode(
    ["uint8", "uint64", "tuple(address,bytes32[],bytes)[]", "bytes"],
    receiptChunk,
  );
  const [nonce, gasLimit, from, toIsNull, to, value, data] = coder.decode(
    ["uint64", "uint64", "address", "bool", "address", "uint256", "bytes"],
    chunks[0],
  );
  return {
    txType: Number(txType),
    chunks: chunks.map((c: string) => c),
    common: { nonce, gasLimit, from, toIsNull, to, value, data },
    receipt: {
      receiptStatus: Number(receiptStatus),
      receiptGasUsed,
      receiptLogs: logs.map((l: string[]) => ({ address: l[0], topics: l[1], data: l[2] })),
      receiptLogsBloom,
    },
  };
}

/** Filter decoded logs by event signature (topics[0]). */
export function getLogsByEventSignature(receipt: DecodedReceipt, eventSignature: string): LogFixture[] {
  return receipt.receiptLogs.filter((l) => l.topics.length > 0 && l.topics[0] === eventSignature);
}

// ---------------------------------------------------------------------------
// Aave v3 event log builders / decoders
// ---------------------------------------------------------------------------

/** Aave v3.1 `DeficitCreated(address indexed user, address indexed debtAsset, uint256 amountCreated)`. */
export function deficitCreatedLog(
  emitter: string,
  user: string,
  debtAsset: string,
  amountCreated: bigint,
): LogFixture {
  return {
    address: emitter,
    topics: [DEFICIT_CREATED_SIG, zeroPad(user), zeroPad(debtAsset)],
    data: coder.encode(["uint256"], [amountCreated]),
  };
}

export interface DeficitCreatedData {
  user: string;
  debtAsset: string;
  amountCreated: bigint;
}

/** Decode a DeficitCreated log: topics[1]=user, topics[2]=debtAsset, data=amountCreated. */
export function decodeDeficitCreated(log: LogFixture): DeficitCreatedData {
  if (log.topics.length < 3) throw new Error("malformed DeficitCreated log");
  const [amountCreated] = coder.decode(["uint256"], log.data);
  return {
    user: "0x" + log.topics[1].slice(26),
    debtAsset: "0x" + log.topics[2].slice(26),
    amountCreated,
  };
}

/**
 * Aave v3.1 `Supply(address indexed reserve, address user, address indexed onBehalfOf,
 * uint256 amount, uint16 indexed referralCode)`.
 * NOTE the real interface (verified against aave-dao/aave-v3-origin): the supplier is NOT
 * indexed; topics are reserve / onBehalfOf / referralCode and data is (user, amount).
 * MONITORING-ONLY — NOT an eligibility path. Claims are by surrender (Approach I).
 */
export function supplyLog(
  emitter: string,
  reserve: string,
  user: string,
  onBehalfOf: string,
  amount: bigint,
  referralCode = 0,
): LogFixture {
  return {
    address: emitter,
    topics: [SUPPLY_SIG, zeroPad(reserve), zeroPad(onBehalfOf), zeroPadUint(referralCode)],
    data: coder.encode(["address", "uint256"], [user, amount]),
  };
}

export interface SupplyData {
  reserve: string;
  user: string;
  onBehalfOf: string;
  referralCode: number;
  amount: bigint;
}

/**
 * MONITORING-ONLY — NOT an eligibility path. Claims are by surrender (Approach I); this decode
 * exists for the frontend's market-activity pane.
 */
export function decodeSupply(log: LogFixture): SupplyData {
  if (log.topics.length < 4) throw new Error("malformed Supply log");
  const [user, amount] = coder.decode(["address", "uint256"], log.data);
  return {
    reserve: "0x" + log.topics[1].slice(26),
    onBehalfOf: "0x" + log.topics[2].slice(26),
    referralCode: Number(BigInt(log.topics[3])),
    user,
    amount,
  };
}

/** Aave v3 `LiquidationCall(address indexed collateralAsset, address indexed debtAsset, address indexed user, ...)`. */
export function liquidationCallLog(
  emitter: string,
  collateralAsset: string,
  debtAsset: string,
  user: string,
  debtToCover: bigint,
  liquidatedCollateralAmount: bigint,
  liquidator: string,
  receiveAToken: boolean,
): LogFixture {
  return {
    address: emitter,
    topics: [LIQUIDATION_CALL_SIG, zeroPad(collateralAsset), zeroPad(debtAsset), zeroPad(user)],
    data: coder.encode(["uint256", "uint256", "address", "bool"], [debtToCover, liquidatedCollateralAmount, liquidator, receiveAToken]),
  };
}

export interface LiquidationCallData {
  collateralAsset: string;
  debtAsset: string;
  user: string;
  debtToCover: bigint;
  liquidatedCollateralAmount: bigint;
  liquidator: string;
  receiveAToken: boolean;
}

export function decodeLiquidationCall(log: LogFixture): LiquidationCallData {
  if (log.topics.length < 4) throw new Error("malformed LiquidationCall log");
  const [debtToCover, liquidatedCollateralAmount, liquidator, receiveAToken] = coder.decode(
    ["uint256", "uint256", "address", "bool"],
    log.data,
  );
  return {
    collateralAsset: "0x" + log.topics[1].slice(26),
    debtAsset: "0x" + log.topics[2].slice(26),
    user: "0x" + log.topics[3].slice(26),
    debtToCover,
    liquidatedCollateralAmount,
    liquidator,
    receiveAToken,
  };
}

/**
 * InsuredVault `PositionSurrendered(bytes32 indexed nullifier, bytes32 indexed policyId,
 * uint64 deficitBlock, uint64 deficitTxIndex, address indexed owner, uint256 principal,
 * uint64 eligibleBlock, address payoutAddr)`.
 *
 * EXACT layout — Backstop.claimSurrender and the vault decode this. Do not reorder.
 * topics = [sig, nullifier, policyId, ownerPadded];
 * data   = abi.encode(uint64 deficitBlock, uint64 deficitTxIndex, uint256 principal,
 *                     uint64 eligibleBlock, address payoutAddr).
 */
export function positionSurrenderedLog(
  vault: string,
  nullifier: string,
  policyId: string,
  deficitBlock: number | bigint,
  deficitTxIndex: number | bigint,
  owner: string,
  principal: bigint,
  eligibleBlock: number | bigint,
  payoutAddr: string,
): LogFixture {
  return {
    address: vault,
    topics: [POSITION_SURRENDERED_SIG, nullifier, policyId, zeroPad(owner)],
    data: coder.encode(
      ["uint64", "uint64", "uint256", "uint64", "address"],
      [BigInt(deficitBlock), BigInt(deficitTxIndex), principal, BigInt(eligibleBlock), payoutAddr],
    ),
  };
}

export interface PositionSurrenderedData {
  nullifier: string;
  policyId: string;
  deficitBlock: bigint;
  deficitTxIndex: bigint;
  owner: string;
  principal: bigint;
  eligibleBlock: bigint;
  payoutAddr: string;
}

/** Decode a PositionSurrendered log (mirror of the vault event / Backstop decode). */
export function decodePositionSurrendered(log: LogFixture): PositionSurrenderedData {
  if (log.topics.length < 4) throw new Error("malformed PositionSurrendered log");
  const [deficitBlock, deficitTxIndex, principal, eligibleBlock, payoutAddr] = coder.decode(
    ["uint64", "uint64", "uint256", "uint64", "address"],
    log.data,
  );
  return {
    nullifier: log.topics[1],
    policyId: log.topics[2],
    owner: "0x" + log.topics[3].slice(26),
    deficitBlock,
    deficitTxIndex,
    principal,
    eligibleBlock,
    payoutAddr,
  };
}

/** ERC20 Transfer log (used to pad receipts with unrelated logs). */
export function transferLog(emitter: string, from: string, to: string, amount: bigint): LogFixture {
  return {
    address: emitter,
    topics: [TRANSFER_SIG, zeroPad(from), zeroPad(to)],
    data: coder.encode(["uint256"], [amount]),
  };
}

// ---------------------------------------------------------------------------
// Attestcoin proof scheme (canonical Keccak Merkle + continuity chain)
// ---------------------------------------------------------------------------

export function hashLeaf(leaf: string): string {
  return keccak256(solidityPacked(["uint8", "bytes"], [0x00, leaf]));
}

export function hashInner(left: string, right: string): string {
  return keccak256(solidityPacked(["uint8", "bytes32", "bytes32"], [0x01, left, right]));
}

/** digest(n) = keccak256(uint64(n) ‖ root(n) ‖ digest(n-1)) */
export function computeDigest(blockNumber: number, merkleRoot: string, prevDigest: string): string {
  return keccak256(solidityPacked(["uint64", "bytes32", "bytes32"], [BigInt(blockNumber), merkleRoot, prevDigest]));
}

export interface MerkleProofFixture {
  root: string;
  siblings: { hash: string; isLeft: boolean }[];
}

export interface ContinuityProofFixture {
  lowerEndpointDigest: string;
  roots: string[];
}

export interface FullProofFixture {
  chainKey: number;
  txHeight: number;
  txIndex: number;
  txBytes: string;
  merkleProof: MerkleProofFixture;
  continuityProof: ContinuityProofFixture;
  anchors: [number, string][];
}

/** Build a Merkle tree over leaves and produce the LSB-first sibling proof for `txIndex`. */
export function buildMerkleProof(leaves: string[], txIndex: number): MerkleProofFixture {
  let level = leaves.map(hashLeaf);
  const path: { hash: string; isLeft: boolean }[] = [];
  let idx = txIndex;

  while (level.length > 1) {
    const next: string[] = [];
    const siblingOffset = 1 - (idx % 2);
    const siblingIndex = idx + 2 * siblingOffset - 1;
    path.push({ hash: level[siblingIndex] ?? ZERO_HASH, isLeft: siblingOffset === 0 });
    for (let i = 0; i < level.length; i += 2) {
      next.push(hashInner(level[i], level[i + 1] ?? ZERO_HASH));
    }
    level = next;
    idx = Math.floor(idx / 2);
  }

  return { root: level[0], siblings: path };
}

/** Recompute the Merkle root from a leaf and its LSB-first sibling path. */
export function computeRootFromProof(txBytes: string, siblings: { hash: string; isLeft: boolean }[]): string {
  let h = hashLeaf(txBytes);
  for (const s of siblings) {
    h = s.isLeft ? hashInner(s.hash, h) : hashInner(h, s.hash);
  }
  return h;
}

/** Recover the transaction index from an LSB-first sibling path. */
export function computeTxIndexFromProof(siblings: { hash: string; isLeft: boolean }[]): number {
  let idx = 0;
  siblings.forEach((s, i) => {
    if (s.isLeft) idx |= 1 << i;
  });
  return idx;
}

/**
 * Build a complete, mock-verifiable proof for `txBytes` placed in a synthetic block.
 *
 * @param txBytes    the EvmV1-encoded transaction
 * @param txHeight   the block height of the transaction (must be >= 1)
 * @param txIndex    index of the transaction inside its block
 * @param blockSize  total transactions in the block (txIndex < blockSize)
 * @param extraBlocks number of fake blocks after the tx block in the continuity chain
 */
export function buildProof(
  txBytes: string,
  txHeight: number,
  txIndex: number,
  blockSize = 8,
  extraBlocks = 4,
): FullProofFixture {
  const leaves: string[] = [];
  for (let i = 0; i < blockSize; i++) {
    leaves.push(i === txIndex ? txBytes : encodeEvmTransaction({ from: dummyAddress(i), nonce: i }));
  }
  const merkleProof = buildMerkleProof(leaves, txIndex);

  const lowerHeight = txHeight - 1;
  const lowerEndpointDigest = computeDigest(lowerHeight, randomHash(`block-${lowerHeight}`), randomHash("genesis"));
  const roots: string[] = [merkleProof.root];
  for (let i = 1; i <= extraBlocks; i++) {
    roots.push(randomHash(`root-${txHeight + i}`));
  }
  let digest = lowerEndpointDigest;
  for (let i = 0; i <= extraBlocks; i++) {
    digest = computeDigest(txHeight + i, roots[i], digest);
  }
  const endHeight = txHeight + extraBlocks;

  return {
    chainKey: 1,
    txHeight,
    txIndex,
    txBytes,
    merkleProof,
    continuityProof: { lowerEndpointDigest, roots },
    anchors: [
      [lowerHeight, lowerEndpointDigest],
      [endHeight, digest],
    ],
  };
}

// ---------------------------------------------------------------------------
// Deterministic pseudo-random helpers (seeded, so fixtures are reproducible)
// ---------------------------------------------------------------------------

function seeded(seed: string): () => string {
  let state = BigInt("0x" + keccak256(toUtf8Bytes(seed)).slice(2, 18));
  return () => {
    state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return "0x" + state.toString(16).padStart(64, "0");
  };
}

export function randomHash(seed: string): string {
  return seeded(seed)();
}

export function dummyAddress(i: number): string {
  return "0x" + (0x1000 + i).toString(16).padStart(40, "0");
}

/** Deterministic "random" address for a seed. */
export function randomAddress(seed: string): string {
  return "0x" + seeded(seed)().slice(24);
}
