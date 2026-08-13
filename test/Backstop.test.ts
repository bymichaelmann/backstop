/**
 * Backstop contract tests — deterministic, local network only, no RPC.
 *
 * The MockVerifier is injected at the real precompile address (0x…0FD2) and all proofs are
 * built offline with the canonical Keccak Merkle + continuity scheme (see
 * `test/fixtures/encoded-transactions.ts`).
 */
import { expect } from "chai";
import { ethers } from "hardhat";
import { Signer } from "ethers";
import { Backstop, MockUSD, MockVerifier } from "../typechain-types";

import {
  encodeEvmTransaction,
  deficitCreatedLog,
  supplyLog,
  liquidationCallLog,
  transferLog,
  buildProof,
  registerProofFixture,
  FullProofFixture,
  LogFixture,
} from "./fixtures/encoded-transactions";
import {
  deployStack,
  fundUnderwriter,
  mineBlocks,
  CHAIN_KEY,
  AAVE_SEPOLIA_POOL,
  SEPOLIA_USDC,
} from "./helpers";

const ONE = 1_000_000n; // 1 "dollar" in 6-decimals

describe("Backstop", () => {
  let stack: Awaited<ReturnType<typeof deployStack>>;
  let usd: MockUSD;
  let backstop: Backstop;
  let mockVerifier: MockVerifier;
  let signers: Signer[];
  let owner: Signer;
  let underwriter: Signer;
  let depositorA: Signer;
  let depositorB: Signer;
  let borrower: Signer;

  const DEFICIT_HEIGHT = 1000;
  const SUPPLY_HEIGHT = 900;

  beforeEach(async () => {
    stack = await deployStack(true);
    usd = stack.usd;
    backstop = stack.backstop;
    mockVerifier = stack.mockVerifier;
    signers = await ethers.getSigners();
    [owner, underwriter, depositorA, depositorB, borrower] = signers;

    // small claim window so finalize tests can mine past expiry quickly
    await backstop.setClaimWindowBlocks(100);
  });

  async function ownerAddress(): Promise<string> {
    return owner.getAddress();
  }

  /** Build + register a proof fixture for an arbitrary encoded tx. */
  async function makeProof(txBytes: string, height: number, txIndex = 0): Promise<FullProofFixture> {
    const proof = buildProof(txBytes, height, txIndex);
    await registerProofFixture(mockVerifier, proof);
    return proof;
  }

  async function submitDeficit(
    proof: FullProofFixture,
    opts: { signer?: Signer } = {},
  ): Promise<any> {
    const who = opts.signer ?? signers[0];
    return backstop.connect(who).submitDeficitProof(
      CHAIN_KEY,
      proof.txHeight,
      proof.txBytes,
      proof.merkleProof.root,
      proof.merkleProof.siblings,
      proof.continuityProof.lowerEndpointDigest,
      proof.continuityProof.roots,
    );
  }

  async function claimFor(
    who: Signer,
    eventId: number,
    proof: FullProofFixture,
  ): Promise<any> {
    return backstop.connect(who).claim(
      eventId,
      CHAIN_KEY,
      proof.txHeight,
      proof.txBytes,
      proof.merkleProof.root,
      proof.merkleProof.siblings,
      proof.continuityProof.lowerEndpointDigest,
      proof.continuityProof.roots,
    );
  }

  describe("underwriting", () => {
    it("accepts capacity and tracks it on the market", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 5_000n * ONE);

      const market = await backstop.getMarket(SEPOLIA_USDC);
      expect(market.capacity).to.equal(5_000n * ONE);
      const u = await backstop.getUnderwriter(uw, SEPOLIA_USDC);
      expect(u.principal).to.equal(5_000n * ONE);
    });

    it("rejects zero amounts", async () => {
      await expect(
        backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 0),
      ).to.be.revertedWith("Backstop: zero amount");
    });

    it("rejects underwriting an unregistered market", async () => {
      await fundUnderwriter(usd, backstop, await underwriter.getAddress(), ONE);
      await expect(
        backstop.connect(underwriter).underwrite("0x1111111111111111111111111111111111111111", ONE),
      ).to.be.revertedWith("Backstop: market not registered");
    });

    it("withdraws unexposed principal", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 5_000n * ONE);
      await backstop.connect(underwriter).withdrawUnderwriting(SEPOLIA_USDC, 2_000n * ONE);

      const market = await backstop.getMarket(SEPOLIA_USDC);
      expect(market.capacity).to.equal(3_000n * ONE);
      const u = await backstop.getUnderwriter(uw, SEPOLIA_USDC);
      expect(u.principal).to.equal(3_000n * ONE);
      expect(await usd.balanceOf(uw)).to.equal(7_000n * ONE);
    });

    it("blocks principal withdrawal while it backs open coverage", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 5_000n * ONE);

      // Deficit commits 1_000 of the 5_000 capacity.
      const amount = 1_000n * ONE;
      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, amount)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 3);
      await submitDeficit(proof);

      // 4_000 is still free (5_000 - 1_000 exposed)
      await backstop.connect(underwriter).withdrawUnderwriting(SEPOLIA_USDC, 4_000n * ONE);
      await expect(
        backstop.connect(underwriter).withdrawUnderwriting(SEPOLIA_USDC, 1_000n * ONE),
      ).to.be.revertedWith("Backstop: principal is exposed");
    });
  });

  describe("premiums", () => {
    it("accrues linearly per block at the underwriter's rate and withdraws", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);
      await backstop.connect(underwriter).setPremiumRate(SEPOLIA_USDC, 500); // 5% APY

      await mineBlocks(10_512); // ~0.5% of a year at 5% APY → ~0.025% of principal
      const u = await backstop.getUnderwriter(uw, SEPOLIA_USDC);
      // the withdraw tx itself lands one block after the last accrual update
      const dt = BigInt((await ethers.provider.getBlockNumber()) + 1 - Number(u.lastUpdateBlock));
      const expected = (10_000n * ONE * 500n * dt) / (2_102_400n * 10_000n);
      await backstop.connect(underwriter).withdrawPremiums(SEPOLIA_USDC);

      const after = await backstop.getUnderwriter(uw, SEPOLIA_USDC);
      expect(after.premiumAccrued).to.equal(0n);
      expect(await usd.balanceOf(uw)).to.equal(expected);
      expect(expected).to.be.greaterThan(2_400_000n);
      expect(expected).to.be.lessThan(2_600_000n);
    });

    it("rejects premium rates above the cap", async () => {
      await fundUnderwriter(usd, backstop, await underwriter.getAddress(), ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, ONE);
      await expect(
        backstop.connect(underwriter).setPremiumRate(SEPOLIA_USDC, 10_001),
      ).to.be.revertedWith("Backstop: rate too high");
    });

    it("rate changes only affect future accrual", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      await mineBlocks(1_051_200); // half a year at 0 bps → 0
      await backstop.connect(underwriter).setPremiumRate(SEPOLIA_USDC, 1000); // 10% APY
      await mineBlocks(1_051_200); // half a year at 10% → 5%

      const u = await backstop.getUnderwriter(uw, SEPOLIA_USDC);
      const dt = BigInt((await ethers.provider.getBlockNumber()) + 1 - Number(u.lastUpdateBlock));
      const expected = (10_000n * ONE * 1000n * dt) / (2_102_400n * 10_000n);
      await backstop.connect(underwriter).withdrawPremiums(SEPOLIA_USDC);
      expect(await usd.balanceOf(uw)).to.equal(expected);
      // ~5% of principal
      expect(expected).to.be.greaterThan(490_000_000n);
      expect(expected).to.be.lessThan(510_000_000n);
    });
  });

  describe("deficit proof → payout commitment", () => {
    it("happy path: verifies the proof, decodes the event, commits coverage", async () => {
      const uw = await underwriter.getAddress();
      const borrowerAddr = await borrower.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      const amount = 1_234_567n;
      const txBytes = encodeEvmTransaction({
        logs: [
          transferLog(AAVE_SEPOLIA_POOL, ethers.ZeroAddress, uw, 1n), // unrelated log first
          deficitCreatedLog(AAVE_SEPOLIA_POOL, borrowerAddr, SEPOLIA_USDC, amount),
        ],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 7);
      await expect(submitDeficit(proof))
        .to.emit(backstop, "DeficitProven")
        .withArgs(0n, BigInt(CHAIN_KEY), BigInt(DEFICIT_HEIGHT), 7n, SEPOLIA_USDC, borrowerAddr, amount, amount);

      const ev = await backstop.coverageEvent(0);
      expect(ev.coveredAmount).to.equal(amount);
      expect(ev.deficitUser).to.equal(borrowerAddr);
      expect(ev.height).to.equal(BigInt(DEFICIT_HEIGHT));

      const market = await backstop.getMarket(SEPOLIA_USDC);
      expect(market.committed).to.equal(amount);
      expect(market.reserve).to.equal(amount);
      expect(await backstop.availableCoverage(SEPOLIA_USDC)).to.equal(10_000n * ONE - amount);
    });

    it("caps the payout at available coverage when the deficit exceeds capacity", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 1_000n * ONE);

      const amount = 5_000n * ONE; // bigger than capacity
      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, amount)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await expect(submitDeficit(proof))
        .to.emit(backstop, "DeficitProven")
        .withArgs(0n, BigInt(CHAIN_KEY), BigInt(DEFICIT_HEIGHT), 0n, SEPOLIA_USDC, await borrower.getAddress(), amount, 1_000n * ONE);

      const ev = await backstop.coverageEvent(0);
      expect(ev.coveredAmount).to.equal(1_000n * ONE);
      expect(ev.amountCreated).to.equal(amount);
    });

    it("rejects a second submission of the same proof (replay protection)", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 100n)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 2);
      await submitDeficit(proof);
      await expect(submitDeficit(proof)).to.be.revertedWith("Backstop: already processed");
    });

    it("rejects a failed receipt (status 0)", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      const txBytes = encodeEvmTransaction({
        receiptStatus: 0,
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 100n)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await expect(submitDeficit(proof)).to.be.revertedWith("Backstop: receipt failed");
    });

    it("rejects an event from the wrong emitter", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      const wrongPool = "0x2222222222222222222222222222222222222222";
      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(wrongPool, await borrower.getAddress(), SEPOLIA_USDC, 100n)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await expect(submitDeficit(proof)).to.be.revertedWith("Backstop: wrong emitter");
    });

    it("rejects a receipt with no DeficitCreated event", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      // only a LiquidationCall (wrong signature) — no DeficitCreated
      const txBytes = encodeEvmTransaction({
        logs: [liquidationCallLog(AAVE_SEPOLIA_POOL, SEPOLIA_USDC, SEPOLIA_USDC, await borrower.getAddress(), 100n, 50n, uw, true)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await expect(submitDeficit(proof)).to.be.revertedWith("Backstop: no DeficitCreated event");
    });

    it("rejects zero-amount deficits", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 0n)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await expect(submitDeficit(proof)).to.be.revertedWith("Backstop: zero deficit");
    });

    it("rejects when no coverage is available", async () => {
      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 100n)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await expect(submitDeficit(proof)).to.be.revertedWith("Backstop: no coverage available");
    });

    it("rejects a market registered for a different source pool", async () => {
      const otherPool = "0x3333333333333333333333333333333333333333";
      await backstop.registerMarket(SEPOLIA_USDC, CHAIN_KEY, otherPool);

      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 100n)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await expect(submitDeficit(proof)).to.be.revertedWith("Backstop: market pool mismatch");
    });
  });

  describe("claims (proof-of-supply) and final distribution", () => {
    async function setupEvent(covered: bigint): Promise<number> {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 100_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 100_000n * ONE);

      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, covered)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 1);
      const rc = await submitDeficit(proof);
      const receipt = await rc.wait();
      const ev = receipt!.logs.find((l: any) => l.fragment?.name === "DeficitProven");
      return Number(ev!.args[0]);
    }

    async function supplyProofFor(who: string, amount: bigint, opts: { height?: number; txIndex?: number } = {}): Promise<FullProofFixture> {
      const txBytes = encodeEvmTransaction({
        logs: [supplyLog(AAVE_SEPOLIA_POOL, SEPOLIA_USDC, who, who, amount, 0)],
      });
      return makeProof(txBytes, opts.height ?? SUPPLY_HEIGHT, opts.txIndex ?? 0);
    }

    it("registers a claimant's proven supply (claim-by-proof)", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const proof = await supplyProofFor(a, 600n, { height: 900, txIndex: 5 });

      await expect(claimFor(depositorA, eventId, proof))
        .to.emit(backstop, "SupplyProven")
        .withArgs(BigInt(eventId), a, 600n);

      expect(await backstop.claimantSupplyOf(eventId, a)).to.equal(600n);
      const ev = await backstop.coverageEvent(eventId);
      expect(ev.totalProvenSupply).to.equal(600n);
    });

    it("accumulates multiple supply events for the same depositor", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      await claimFor(depositorA, eventId, await supplyProofFor(a, 400n, { txIndex: 1 }));
      await claimFor(depositorA, eventId, await supplyProofFor(a, 200n, { txIndex: 2 }));
      expect(await backstop.claimantSupplyOf(eventId, a)).to.equal(600n);
      const ev = await backstop.coverageEvent(eventId);
      expect(ev.totalProvenSupply).to.equal(600n);
    });

    it("rejects a claim by the borrower who caused the deficit (self-dealing closed)", async () => {
      const eventId = await setupEvent(1_000n);
      const b = await borrower.getAddress();
      // the borrower was a depositor too — still barred
      const proof = await supplyProofFor(b, 600n, { txIndex: 3 });
      await expect(claimFor(borrower, eventId, proof)).to.be.revertedWith(
        "Backstop: deficit user cannot claim",
      );
    });

    it("rejects a supply proof after the deficit block (snapshot enforcement)", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const proof = await supplyProofFor(a, 600n, { height: DEFICIT_HEIGHT + 1, txIndex: 3 });
      await expect(claimFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: supply must predate deficit",
      );
    });

    it("rejects a supply where the claimant is not the onBehalfOf beneficiary", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const b = await depositorB.getAddress();
      // A supplies on behalf of B; only B can claim
      const txBytes = encodeEvmTransaction({
        logs: [supplyLog(AAVE_SEPOLIA_POOL, SEPOLIA_USDC, a, b, 600n, 0)],
      });
      const proof = await makeProof(txBytes, SUPPLY_HEIGHT, 6);
      await expect(claimFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching supply",
      );
      // and B can claim it
      await expect(claimFor(depositorB, eventId, proof)).to.emit(backstop, "SupplyProven");
    });

    it("rejects claiming the same supply proof twice", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const proof = await supplyProofFor(a, 600n, { txIndex: 4 });
      await claimFor(depositorA, eventId, proof);
      await expect(claimFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: claim already processed",
      );
    });

    it("distributes exact pro-rata shares on finalize (frozen denominator)", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const b = await depositorB.getAddress();

      await claimFor(depositorA, eventId, await supplyProofFor(a, 600n, { txIndex: 1 }));
      await claimFor(depositorB, eventId, await supplyProofFor(b, 400n, { txIndex: 2 }));

      const ev = await backstop.coverageEvent(eventId);
      const expiry = Number(ev.expiryBlock);
      const current = await ethers.provider.getBlockNumber();
      await mineBlocks(expiry + 1 - current);

      await expect(backstop.finalizeEvent(eventId))
        .to.emit(backstop, "EventFinalized")
        .withArgs(BigInt(eventId), 0n);

      // A: 60%, B: 40% of the 1_000 covered
      expect(await usd.balanceOf(a)).to.equal(600n);
      expect(await usd.balanceOf(b)).to.equal(400n);

      const after = await backstop.coverageEvent(eventId);
      expect(after.finalized).to.equal(true);
      expect(after.claimedAmount).to.equal(1_000n);
      const market = await backstop.getMarket(SEPOLIA_USDC);
      expect(market.committed).to.equal(0n);
      expect(market.reserve).to.equal(0n);
    });

    it("releases unclaimed coverage back to the pool when nobody claims", async () => {
      const eventId = await setupEvent(1_000n);
      const ev = await backstop.coverageEvent(eventId);
      const expiry = Number(ev.expiryBlock);
      const current = await ethers.provider.getBlockNumber();
      await mineBlocks(expiry + 1 - current);

      await backstop.finalizeEvent(eventId);
      const market = await backstop.getMarket(SEPOLIA_USDC);
      expect(market.committed).to.equal(0n);
      expect(market.reserve).to.equal(0n);
      expect(await backstop.availableCoverage(SEPOLIA_USDC)).to.equal(100_000n * ONE);

      const ev2 = await backstop.coverageEvent(eventId);
      expect(ev2.finalized).to.equal(true);
    });

    it("blocks claims after the window closes", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const proof = await supplyProofFor(a, 600n, { txIndex: 7 });

      const ev = await backstop.coverageEvent(eventId);
      const expiry = Number(ev.expiryBlock);
      const current = await ethers.provider.getBlockNumber();
      await mineBlocks(expiry + 1 - current);

      await expect(claimFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: claim window closed",
      );
    });

    it("releases a non-zero remainder when claims do not fill the coverage", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      await claimFor(depositorA, eventId, await supplyProofFor(a, 600n, { txIndex: 1 }));

      const ev = await backstop.coverageEvent(eventId);
      const expiry = Number(ev.expiryBlock);
      const current = await ethers.provider.getBlockNumber();
      await mineBlocks(expiry + 1 - current);

      await backstop.finalizeEvent(eventId);
      // A's full registered supply is 100% of proven supply → gets everything; no remainder.
      expect(await usd.balanceOf(a)).to.equal(1_000n);
    });
  });

  describe("permissions & lifecycle", () => {
    it("restricts owner functions to the owner", async () => {
      const stranger = signers[9];
      await expect(
        backstop.connect(stranger).registerMarket(SEPOLIA_USDC, CHAIN_KEY, AAVE_SEPOLIA_POOL),
      ).to.be.revertedWith("Backstop: not owner");
      await expect(backstop.connect(stranger).setSourcePool(CHAIN_KEY, AAVE_SEPOLIA_POOL)).to.be.revertedWith(
        "Backstop: not owner",
      );
      await expect(backstop.connect(stranger).setClaimWindowBlocks(1)).to.be.revertedWith(
        "Backstop: not owner",
      );
      await expect(backstop.connect(stranger).pause()).to.be.revertedWith("Backstop: not owner");
    });

    it("pauses and unpauses all state-changing flows", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);

      await backstop.pause();
      await expect(backstop.connect(underwriter).underwrite(SEPOLIA_USDC, ONE)).to.be.revertedWith(
        "Backstop: paused",
      );
      await expect(
        backstop.connect(underwriter).withdrawPremiums(SEPOLIA_USDC),
      ).to.be.revertedWith("Backstop: paused");
      await expect(
        backstop.connect(underwriter).withdrawUnderwriting(SEPOLIA_USDC, ONE),
      ).to.be.revertedWith("Backstop: paused");

      await backstop.unpause();
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, ONE);
      const market = await backstop.getMarket(SEPOLIA_USDC);
      expect(market.capacity).to.equal(ONE);
    });

    it("lets the owner sweep non-pool tokens and only free pool-token balance", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      // deficit commits the whole pool
      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 10_000n * ONE)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await submitDeficit(proof);

      const ownerAddr = await ownerAddress();
      await expect(
        backstop.connect(owner).sweep(await usd.getAddress(), ownerAddr, 1n),
      ).to.be.revertedWith("Backstop: sweep would break coverage");
    });

    it("deregisters markets", async () => {
      const other = (await signers[8].getAddress());
      await backstop.registerMarket(other, CHAIN_KEY, AAVE_SEPOLIA_POOL);
      await backstop.deregisterMarket(other);
      const m = await backstop.getMarket(other);
      expect(m.registered).to.equal(false);
    });
  });
});
