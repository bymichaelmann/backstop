/**
 * Deterministic offline test for the REAL live-run surrender proof (no RPC, no keys).
 *
 * Uses the genuine Attestcoin proof of the genuine `PositionSurrendered` tx from the live
 * Approach-I run (Sepolia block 11490697, txIndex 86), captured from the CC3 prover by
 * `scripts/capture-surrender-proof.ts` and saved at
 * `test/fixtures/surrender-proof.json`. See RUN-LOG.md.
 *
 * Everything asserted here is checked entirely OFFLINE:
 *  - the EvmV1 decode of txBytes yields the PositionSurrendered log with the on-chain values
 *  - the canonical Keccak-Merkle root + LSB-first txIndex recompute from the proof siblings
 */
import { expect } from "chai";
import { getAddress } from "ethers";

import surrenderProof from "./fixtures/surrender-proof.json";

import {
  POSITION_SURRENDERED_SIG,
  decodeEvmTransaction,
  getLogsByEventSignature,
  decodePositionSurrendered,
  computeRootFromProof,
  computeTxIndexFromProof,
} from "../src/evm-v1";

const fixture: any = surrenderProof;

// Verified on-chain values from the live run (RUN-LOG.md):
const EXPECTED = {
  vault: "0x88ac49B722D47E72Aa0e364aef0D9672d914d67B", // InsuredVault on Sepolia
  owner: "0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac", // depositor (main wallet)
  policyId: "0x0c17351ae434bec228764cc5f7dd0da11a3f1d67234cc09d280969d9b0a2cdd6",
  deficitBlock: 11490651,
  deficitTxIndex: 105,
  principal: 2000000000n, // 2,000 USDC (6 dec)
  eligibleBlock: 11490643,
  payoutAddr: "0x4039F90e1B7E5C1CBCb00D33B33FbabeF9ce0Fac", // CC3 payout address = depositor
  height: 11490697,
  txIndex: 86,
};

describe("PositionSurrendered real-proof fixture (Sepolia live run)", () => {
  it("proof metadata matches the live run", () => {
    expect(fixture.chainKey).to.equal(1);
    expect(fixture.headerNumber).to.equal(EXPECTED.height);
    expect(fixture.txIndex).to.equal(EXPECTED.txIndex);
  });

  it("decodes the real txBytes offline to the verified PositionSurrendered values", () => {
    const decoded = decodeEvmTransaction(fixture.txBytes);
    expect(decoded.receipt.receiptStatus).to.equal(1);

    const logs = getLogsByEventSignature(decoded.receipt, POSITION_SURRENDERED_SIG);
    // exactly one PositionSurrendered, emitted by the InsuredVault
    const fromVault = logs.filter(
      (l) => getAddress(l.address) === getAddress(EXPECTED.vault),
    );
    expect(fromVault.length).to.equal(1);

    const d = decodePositionSurrendered(fromVault[0]);
    expect(getAddress(d.owner)).to.equal(getAddress(EXPECTED.owner));
    expect(d.policyId).to.equal(EXPECTED.policyId);
    expect(d.deficitBlock).to.equal(BigInt(EXPECTED.deficitBlock));
    expect(d.deficitTxIndex).to.equal(BigInt(EXPECTED.deficitTxIndex));
    expect(d.principal).to.equal(EXPECTED.principal);
    expect(d.eligibleBlock).to.equal(BigInt(EXPECTED.eligibleBlock));
    expect(getAddress(d.payoutAddr)).to.equal(getAddress(EXPECTED.payoutAddr));
    expect(d.eligibleBlock).to.be.lessThan(BigInt(EXPECTED.deficitBlock)); // snapshot soundness
  });

  it("recomputes the Keccak-Merkle root and txIndex from the proof siblings", () => {
    const computedRoot = computeRootFromProof(fixture.txBytes, fixture.merkleProof.siblings);
    expect(computedRoot).to.equal(fixture.merkleProof.root);

    const txIndex = computeTxIndexFromProof(fixture.merkleProof.siblings);
    expect(txIndex).to.equal(fixture.txIndex);
    expect(txIndex).to.equal(EXPECTED.txIndex);
  });
});
