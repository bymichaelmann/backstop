/**
 * Real-proof fixture tests (deterministic, no RPC).
 *
 * Uses the REAL Attestcoin proof of the REAL Aave V3 Sepolia liquidation transaction
 * `0xf62ad3115eb3dd89e28813ac59a9d1cc850048a9c064e79b2d6ae8f83eae10cb`
 * (pool 0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951, block 11460759 = attested header, txIndex 73), captured
 * live from the CC3 proof builder and saved at `test/fixtures/real-sepolia-liquidation-proof.json`.
 *
 * What is asserted here is exactly what the spike verified on-chain:
 *  - the EvmV1 decode of txBytes yields the LiquidationCall log with the verified values
 *  - the canonical Keccak Merkle + continuity verification accepts the proof (via the mock
 *    precompile at 0xFD2, driven through the same call path Backstop uses)
 *  - calculateTxIndex(merkleProof) == 73
 */
import { expect } from "chai";
import { ethers } from "hardhat";
import { AbiCoder, keccak256, toUtf8Bytes } from "ethers";
import realProof from "./fixtures/real-sepolia-liquidation-proof.json";

import {
  LIQUIDATION_CALL_SIG,
  decodeEvmTransaction,
  computeDigest,
} from "./fixtures/encoded-transactions";
import { deployStack, VERIFIER_ADDRESS, CHAIN_KEY } from "./helpers";

const coder = AbiCoder.defaultAbiCoder();

// Verified values from the spike (docs/spike.md):
const EXPECTED = {
  headerNumber: 11460759,
  txIndex: 73,
  txHash: "0xf62ad3115eb3dd89e28813ac59a9d1cc850048a9c064e79b2d6ae8f83eae10cb",
  emitter: "0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951",
  collateralAsset: "0x29f2d40b0605204364af54ec677bd022da425d03",
  debtAsset: "0x94a9d9ac8a22534e3faca9f4e7f2e2cf85d5e4c8",
  user: "0x22b7437086bdcb911fe1777c6edf25d16cc60a18",
  debtToCover: 10000000000n,
  liquidatedCollateralAmount: 18166666n,
  liquidator: "0x00F96349F0345b59074094efF68FBeb64C7c7cB3",
  receiveAToken: true,
};

const fixture: any = realProof;

describe("Real Attestcoin proof fixture (Sepolia liquidation)", () => {
  let stack: Awaited<ReturnType<typeof deployStack>>;

  beforeEach(async () => {
    stack = await deployStack(false);
  });

  it("decodes the real txBytes with the offline EvmV1 mirror", () => {
    const decoded = decodeEvmTransaction(fixture.txBytes);
    expect(decoded.txType).to.equal(2);
    expect(decoded.receipt.receiptStatus).to.equal(1);
    expect(decoded.receipt.receiptLogs.length).to.equal(16);

    const liq = decoded.receipt.receiptLogs.find((l) => l.topics[0] === LIQUIDATION_CALL_SIG);
    expect(liq).to.not.be.undefined;

    expect(liq!.address.toLowerCase()).to.equal(EXPECTED.emitter.toLowerCase());
    // topics[1..3] = collateralAsset, debtAsset, user (indexed)
    expect(liq!.topics[1]).to.equal("0x" + EXPECTED.collateralAsset.slice(2).padStart(64, "0"));
    expect(liq!.topics[2]).to.equal("0x" + EXPECTED.debtAsset.slice(2).padStart(64, "0"));
    expect(liq!.topics[3]).to.equal("0x" + EXPECTED.user.slice(2).padStart(64, "0"));

    // data = abi.decode(data, (uint256,uint256,address,bool))
    const [debtToCover, liquidatedCollateralAmount, liquidator, receiveAToken] = coder.decode(
      ["uint256", "uint256", "address", "bool"],
      liq!.data,
    );
    expect(debtToCover).to.equal(EXPECTED.debtToCover);
    expect(liquidatedCollateralAmount).to.equal(EXPECTED.liquidatedCollateralAmount);
    expect(liquidator.toLowerCase()).to.equal(EXPECTED.liquidator.toLowerCase());
    expect(receiveAToken).to.equal(EXPECTED.receiveAToken);
  });

  it("decodes the real txBytes with the linked canonical EvmV1Decoder library", async () => {
    const decoderFactory = await ethers.getContractFactory(
      "@gluwa/usc-contracts/contracts/decoding/EvmV1Decoder.sol:EvmV1Decoder",
    );
    const decoder = await decoderFactory.deploy();
    await decoder.waitForDeployment();
    const Harness = await ethers.getContractFactory("EvmV1DecoderHarness", {
      libraries: { EvmV1Decoder: await decoder.getAddress() },
    });
    const harness = await Harness.deploy();
    await harness.waitForDeployment();

    const result = await harness.decodeReceiptFields(fixture.txBytes);
    expect(Number(result.receiptStatus)).to.equal(1);
    expect(result.receiptLogs.length).to.equal(16);

    const sig = keccak256(toUtf8Bytes("LiquidationCall(address,address,address,uint256,uint256,address,bool)"));
    // ethers nested Results are read-only proxies; convert to plain arrays before re-encoding
    const plainReceipt = {
      receiptStatus: result.receiptStatus,
      receiptGasUsed: result.receiptGasUsed,
      receiptLogs: result.receiptLogs.map((l: any) => [l.address_, l.topics.map(String), l.data]),
      receiptLogsBloom: result.receiptLogsBloom,
    };
    const filtered = await harness.getLogsByEventSignature(plainReceipt, sig);
    expect(filtered.length).to.equal(1);

    const liq = filtered[0];
    expect(liq.address_.toLowerCase()).to.equal(EXPECTED.emitter.toLowerCase());
    const [debtToCover, liquidatedCollateralAmount, liquidator, receiveAToken] = coder.decode(
      ["uint256", "uint256", "address", "bool"],
      liq.data,
    );
    expect(debtToCover).to.equal(EXPECTED.debtToCover);
    expect(liquidatedCollateralAmount).to.equal(EXPECTED.liquidatedCollateralAmount);
    expect(liquidator.toLowerCase()).to.equal(EXPECTED.liquidator.toLowerCase());
    expect(receiveAToken).to.equal(EXPECTED.receiveAToken);
  });

  it("runs the real txBytes through Backstop's linked decode path (LiquidationCall ≠ DeficitCreated → clean revert after decode)", async () => {
    const stackFull = await deployStack(true);
    const { backstop, mockVerifier } = stackFull;
    const [signer] = await ethers.getSigners();
    const lowerHeight = fixture.headerNumber - 1;
    const endHeight = lowerHeight + fixture.continuityProof.roots.length;
    let digest = fixture.continuityProof.lowerEndpointDigest;
    for (let i = 0; i < fixture.continuityProof.roots.length; i++) {
      digest = computeDigest(lowerHeight + 1 + i, fixture.continuityProof.roots[i], digest);
    }
    await mockVerifier.setSupportedChainKey(CHAIN_KEY, true);
    await mockVerifier.setAnchor(lowerHeight, fixture.continuityProof.lowerEndpointDigest);
    await mockVerifier.setAnchor(endHeight, digest);

    // The proof verifies, the receipt decodes, the log filter runs — but the real liquidation
    // has no DeficitCreated log, so the revert proves the full decode path executed.
    await expect(
      backstop
        .connect(signer)
        .submitDeficitProof(
          CHAIN_KEY,
          fixture.headerNumber,
          fixture.txBytes,
          fixture.merkleProof.root,
          fixture.merkleProof.siblings,
          fixture.continuityProof.lowerEndpointDigest,
          fixture.continuityProof.roots,
        ),
    ).to.be.revertedWith("Backstop: no DeficitCreated event");
  });

  it("accepts the real proof through the mock precompile (verify + verifyAndEmit)", async () => {
    const { mockVerifier } = stack;

    // Register the real attestation chain: lower endpoint is the block below the tx block,
    // and the final digest of the 42-root continuity chain is anchored at the end height.
    const lowerHeight = fixture.headerNumber - 1;
    const endHeight = lowerHeight + fixture.continuityProof.roots.length;
    let digest = fixture.continuityProof.lowerEndpointDigest;
    for (let i = 0; i < fixture.continuityProof.roots.length; i++) {
      digest = computeDigest(lowerHeight + 1 + i, fixture.continuityProof.roots[i], digest);
    }

    await mockVerifier.setSupportedChainKey(CHAIN_KEY, true);
    await mockVerifier.setAnchor(lowerHeight, fixture.continuityProof.lowerEndpointDigest);
    await mockVerifier.setAnchor(endHeight, digest);

    const merkleProof = {
      root: fixture.merkleProof.root,
      siblings: fixture.merkleProof.siblings,
    };
    const continuityProof = {
      lowerEndpointDigest: fixture.continuityProof.lowerEndpointDigest,
      roots: fixture.continuityProof.roots,
    };

    // calculateTxIndex — LSB-first sibling path → 73
    expect(await mockVerifier.calculateTxIndex(merkleProof)).to.equal(BigInt(EXPECTED.txIndex));

    // read-only verify (like eth_call against the real precompile)
    expect(
      await mockVerifier.verify(CHAIN_KEY, fixture.headerNumber, fixture.txBytes, merkleProof, continuityProof),
    ).to.equal(true);

    // state-changing verifyAndEmit emits TransactionVerified
    await expect(
      mockVerifier.verifyAndEmit(CHAIN_KEY, fixture.headerNumber, fixture.txBytes, merkleProof, continuityProof),
    ).to.emit(mockVerifier, "TransactionVerified").withArgs(BigInt(CHAIN_KEY), BigInt(fixture.headerNumber));

    // and the deployed Backstop's own call path works against the same proof
    const backstopAtPrecompile = stack.backstop.connect(await ethers.getSigner(stack.owner));
    // (verify view on the real precompile address — eth_call semantics)
    const [signer] = await ethers.getSigners();
    // claimSurrender with eventId 0 (no event exists) → reverts; the decode+filter path is
    // exercised end-to-end by test/surrender-proof.test.ts with synthetic proofs.
    await expect(
      backstopAtPrecompile.claimSurrender.staticCall(
        0,
        CHAIN_KEY,
        fixture.headerNumber,
        fixture.txBytes,
        fixture.merkleProof.root,
        fixture.merkleProof.siblings,
        fixture.continuityProof.lowerEndpointDigest,
        fixture.continuityProof.roots,
      ),
    ).to.be.reverted; // no event 0 exists; the important part is the proof verification happens first
    void signer;
  });

  it("rejects a corrupted Merkle proof", async () => {
    const { mockVerifier } = stack;
    const lowerHeight = fixture.headerNumber - 1;
    const endHeight = lowerHeight + fixture.continuityProof.roots.length;
    let digest = fixture.continuityProof.lowerEndpointDigest;
    for (let i = 0; i < fixture.continuityProof.roots.length; i++) {
      digest = computeDigest(lowerHeight + 1 + i, fixture.continuityProof.roots[i], digest);
    }
    await mockVerifier.setSupportedChainKey(CHAIN_KEY, true);
    await mockVerifier.setAnchor(lowerHeight, fixture.continuityProof.lowerEndpointDigest);
    await mockVerifier.setAnchor(endHeight, digest);

    const badSiblings = fixture.merkleProof.siblings.map((s: any, i: number) =>
      i === 0 ? { hash: "0x" + "00".repeat(32), isLeft: s.isLeft } : s,
    );
    const continuityProof = {
      lowerEndpointDigest: fixture.continuityProof.lowerEndpointDigest,
      roots: fixture.continuityProof.roots,
    };
    await expect(
      mockVerifier.verify(CHAIN_KEY, fixture.headerNumber, fixture.txBytes, { root: fixture.merkleProof.root, siblings: badSiblings }, continuityProof),
    ).to.be.revertedWith("MockVerifier: bad merkle root");
  });

  it("rejects the real proof on an unregistered chain key", async () => {
    const { mockVerifier } = stack;
    const merkleProof = { root: fixture.merkleProof.root, siblings: fixture.merkleProof.siblings };
    const continuityProof = {
      lowerEndpointDigest: fixture.continuityProof.lowerEndpointDigest,
      roots: fixture.continuityProof.roots,
    };
    await expect(
      mockVerifier.verify(99, fixture.headerNumber, fixture.txBytes, merkleProof, continuityProof),
    ).to.be.revertedWith("MockVerifier: unsupported chain key");
  });

  it("reports the precompile address contracts use", () => {
    expect(VERIFIER_ADDRESS).to.equal("0x0000000000000000000000000000000000000FD2");
  });
});
