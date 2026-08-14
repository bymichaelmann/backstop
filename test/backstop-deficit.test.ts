/**
 * Deterministic offline test for OUR verified live run (no RPC, no keys).
 *
 * Uses the REAL Attestcoin proof of the REAL Aave v3.3 Sepolia liquidation tx
 * `0x74131331f216f32a6f5dd7ae69cc6d0677269da6c4b5a1791cc1de5dcc5d2c56`
 * (Pool 0x5AD2…A63C0, block 11482784, txIndex 112) that emitted `DeficitCreated`. The proof was
 * captured once from the CC3 prover by `scripts/capture-market-deficit-proof.ts` and saved at
 * `test/fixtures/backstop-market-deficit-proof.json`. See RUN-LOG.md.
 *
 * Everything asserted here is checked entirely OFFLINE, mirroring `test/real-proof.test.ts`:
 *  - the EvmV1 decode of txBytes yields the DeficitCreated log with the on-chain values
 *  - the canonical Keccak-Merkle root + LSB-first txIndex recompute from the proof siblings
 */
import { expect } from "chai";
import { getAddress } from "ethers";

import deficitProof from "./fixtures/backstop-market-deficit-proof.json";

import {
  DEFICIT_CREATED_SIG,
  decodeEvmTransaction,
  getLogsByEventSignature,
  decodeDeficitCreated,
  computeRootFromProof,
  computeTxIndexFromProof,
} from "../src/evm-v1";

const fixture: any = deficitProof;

// Verified on-chain values from the live run (RUN-LOG.md):
const EXPECTED = {
  sourcePool: "0x5AD28d41589Eb7843D738Ef3b1c52A701F7A63C0",
  user: "0x70A93B8a30BF898A43B2042614cC02A341c24A39", // borrower
  debtAsset: "0x98Fcde5E98980Fdf3877E699a12925e7f14B9032", // mock USDC
  amountCreated: 1399990503n, // 1399.990503 USDC (6 dec)
  height: 11482784,
  txIndex: 112,
};

describe("Backstop market DeficitCreated proof fixture (Sepolia live run)", () => {
  it("proof metadata matches the live run", () => {
    expect(fixture.chainKey).to.equal(1);
    expect(fixture.headerNumber).to.equal(EXPECTED.height);
    expect(fixture.txIndex).to.equal(EXPECTED.txIndex);
  });

  it("decodes the real txBytes offline to the verified DeficitCreated values", () => {
    const decoded = decodeEvmTransaction(fixture.txBytes);
    expect(decoded.receipt.receiptStatus).to.equal(1);

    const logs = getLogsByEventSignature(decoded.receipt, DEFICIT_CREATED_SIG);
    // exactly one DeficitCreated, emitted by the source Pool
    const fromPool = logs.filter(
      (l) => getAddress(l.address) === getAddress(EXPECTED.sourcePool),
    );
    expect(fromPool.length).to.equal(1);

    const d = decodeDeficitCreated(fromPool[0]);
    expect(getAddress(d.user)).to.equal(getAddress(EXPECTED.user));
    expect(getAddress(d.debtAsset)).to.equal(getAddress(EXPECTED.debtAsset));
    expect(d.amountCreated).to.equal(EXPECTED.amountCreated);
  });

  it("recomputes the Keccak-Merkle root and txIndex from the proof siblings", () => {
    const computedRoot = computeRootFromProof(fixture.txBytes, fixture.merkleProof.siblings);
    expect(computedRoot).to.equal(fixture.merkleProof.root);

    const txIndex = computeTxIndexFromProof(fixture.merkleProof.siblings);
    expect(txIndex).to.equal(fixture.txIndex);
    expect(txIndex).to.equal(EXPECTED.txIndex);
  });
});
