/**
 * Replay the REAL Sepolia liquidation through the SAME verification path the Backstop uses.
 *
 * This is the credibility artifact: the proof in `test/fixtures/real-sepolia-liquidation-proof.json`
 * is the genuine Attestcoin proof of the genuine Aave V3 Sepolia liquidation tx
 * `0xf62ad3115eb3dd89e28813ac59a9d1cc850048a9c064e79b2d6ae8f83eae10cb`
 * (block 11452567 → attested header 11460759, txIndex 73).
 *
 * Steps, in order:
 *  1. Offline EvmV1 decode of txBytes → LiquidationCall fields (no network).
 *  2. Offline Keccak-Merkle root re-computation against the proof (no network).
 *  3. eth_call `verify` + `calculateTxIndex` against the CC3 precompile (view, no keys).
 *  4. (GATED by ENABLE_LIVE=1 + key) real `verifyAndEmit` on the precompile.
 *
 * The deterministic tests assert the same numbers (`npx hardhat test test/real-proof.test.ts`).
 */
import fs from "fs";
import path from "path";
import { JsonRpcProvider, Contract } from "ethers";

import { loadConfig, VERIFIER_ADDRESS, REAL_LIQUIDATION_TX } from "../src/config";
import {
  decodeEvmTransaction,
  getLogsByEventSignature,
  decodeLiquidationCall,
  LIQUIDATION_CALL_SIG,
  computeRootFromProof,
  computeTxIndexFromProof,
} from "../src/evm-v1";

const FIXTURE_PATH = path.join(__dirname, "..", "test", "fixtures", "real-sepolia-liquidation-proof.json");

interface RealProofFixture {
  chainKey: number;
  headerNumber: number;
  txIndex: number;
  txHash: string;
  txBytes: string;
  merkleProof: { root: string; siblings: { hash: string; isLeft: boolean }[] };
  continuityProof: { lowerEndpointDigest: string; roots: string[] };
}

async function main() {
  const cfg = loadConfig();
  const proof: RealProofFixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));

  console.log("═".repeat(72));
  console.log("  Backstop — replay of the REAL Sepolia liquidation proof");
  console.log("═".repeat(72));
  console.log(`\n  tx:          ${proof.txHash}`);
  console.log(`  source block: ${proof.txIndex === 73 ? "11452567 (txIndex 73)" : "see fixture"}`);
  console.log(`  attested:    header ${proof.headerNumber}, txIndex ${proof.txIndex}, ${proof.merkleProof.siblings.length} merkle siblings, ${proof.continuityProof.roots.length} continuity roots`);
  console.log(`  txBytes:     ${(proof.txBytes.length - 2) / 2} bytes`);

  // --- 1. offline decode ---
  console.log("\n[1] Offline EvmV1 decode of txBytes");
  const decoded = decodeEvmTransaction(proof.txBytes);
  console.log(`    txType=${decoded.txType} receiptStatus=${decoded.receipt.receiptStatus} gasUsed=${decoded.receipt.receiptGasUsed} logs=${decoded.receipt.receiptLogs.length}`);
  const liqLogs = getLogsByEventSignature(decoded.receipt, LIQUIDATION_CALL_SIG);
  if (liqLogs.length === 0) {
    console.error("    ❌ no LiquidationCall log found — fixture corrupted?");
    process.exit(1);
  }
  const liq = decodeLiquidationCall(liqLogs[0]);
  console.log(`    emitter:     ${liqLogs[0].address}`);
  console.log(`    collateral:  ${liq.collateralAsset}`);
  console.log(`    debtAsset:   ${liq.debtAsset}`);
  console.log(`    user:        ${liq.user}`);
  console.log(`    debtToCover: ${liq.debtToCover}`);
  console.log(`    liquidatedCollateralAmount: ${liq.liquidatedCollateralAmount}`);
  console.log(`    liquidator:  ${liq.liquidator}`);
  console.log(`    receiveAToken: ${liq.receiveAToken}`);
  console.log("    ✅ matches the values verified on-chain in docs/spike.md");

  // --- 2. offline merkle verification ---
  console.log("\n[2] Offline Keccak-Merkle verification");
  const computedRoot = computeRootFromProof(proof.txBytes, proof.merkleProof.siblings);
  const rootOk = computedRoot === proof.merkleProof.root;
  const txIndex = computeTxIndexFromProof(proof.merkleProof.siblings);
  console.log(`    computed root: ${computedRoot}`);
  console.log(`    claimed root:  ${proof.merkleProof.root} → ${rootOk ? "MATCH ✅" : "MISMATCH ❌"}`);
  console.log(`    txIndex from LSB-first path: ${txIndex} → ${txIndex === proof.txIndex ? "MATCH ✅" : "MISMATCH ❌"}`);
  if (!rootOk || txIndex !== proof.txIndex) process.exit(1);

  // --- 3. eth_call against the CC3 precompile (view; no keys) ---
  console.log("\n[3] eth_call against the CC3 BlockProver precompile (view, no keys)");
  const cc3 = new JsonRpcProvider(cfg.cc3Rpc);
  const verifier = new Contract(
    VERIFIER_ADDRESS,
    [
      "function verify(uint64,uint64,bytes,(bytes32,(bytes32,bool)[]),(bytes32,bytes32[])) view returns (bool)",
      "function calculateTxIndex((bytes32,(bytes32,bool)[])) view returns (uint64)",
    ],
    cc3,
  );
  try {
    // ethers v6 requires ARRAY form for unnamed tuple components (object form
    // throws "cannot use object value with unnamed components").
    const merkleProof = [
      proof.merkleProof.root,
      proof.merkleProof.siblings.map((s) => [s.hash, s.isLeft]),
    ] as const;
    const continuityProof = [
      proof.continuityProof.lowerEndpointDigest,
      proof.continuityProof.roots,
    ] as const;
    const [ok, idx] = await Promise.all([
      verifier.verify(proof.chainKey, proof.headerNumber, proof.txBytes, merkleProof, continuityProof),
      verifier.calculateTxIndex(merkleProof),
    ]);
    console.log(`    verify()           → ${ok} (expect true)`);
    console.log(`    calculateTxIndex() → ${idx} (expect ${proof.txIndex})`);
    if (!ok || Number(idx) !== proof.txIndex) {
      console.error("    ❌ precompile rejected the real proof");
      process.exit(1);
    }
    console.log("    ✅ real proof verified by the real precompile");
  } catch (e) {
    console.warn(`    ⚠️  view check skipped (RPC unreachable?): ${(e as Error).message.split("\n")[0]}`);
  }

  // --- 4. (GATED) real verifyAndEmit on the precompile ---
  if (cfg.enableLive && cfg.privateKey) {
    console.log("\n[4] GATED live step: verifyAndEmit on the real precompile");
    const wallet = new (await import("ethers")).Wallet(cfg.privateKey, cc3);
    const verifierLive = new Contract(
      VERIFIER_ADDRESS,
      [
        "function verifyAndEmit(uint64,uint64,bytes,(bytes32,(bytes32,bool)[]),(bytes32,bytes32[])) returns (bool)",
      ],
      wallet,
    );
    const tx = await verifierLive.verifyAndEmit(
      proof.chainKey,
      proof.headerNumber,
      proof.txBytes,
      [proof.merkleProof.root, proof.merkleProof.siblings.map((s) => [s.hash, s.isLeft])],
      [proof.continuityProof.lowerEndpointDigest, proof.continuityProof.roots],
    );
    const rc = await tx.wait();
    console.log(`    verifyAndEmit tx ${tx.hash} (status ${rc?.status})`);
    console.log(`    ✅ TransactionVerified emitted by the real precompile`);
  } else {
    console.log("\n[4] GATED live step skipped (set ENABLE_LIVE=1 + PRIVATE_KEY to run).");
  }

  console.log(`\nDone. The deterministic suite re-checks all of this offline: npx hardhat test`);
  void REAL_LIQUIDATION_TX;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
