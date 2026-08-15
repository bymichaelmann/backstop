/**
 * Backstop contract tests — deterministic, local network only, no RPC.
 *
 * The MockVerifier is injected at the real precompile address (0x…0FD2) and all proofs are
 * built offline with the canonical Keccak Merkle + continuity scheme (see
 * `test/fixtures/encoded-transactions.ts`). The claim model under test is the Attested
 * Surrender Receipts model (Approach I): claim-by-`Supply`-event and premiums were REMOVED in
 * the C1/C2 rework — see test/surrender-proof.test.ts for the full binding-check suite.
 */
import { expect } from "chai";
import { ethers } from "hardhat";
import { Signer, keccak256, toUtf8Bytes } from "ethers";
import { Backstop, MockUSD, MockVerifier } from "../typechain-types";

import {
  encodeEvmTransaction,
  deficitCreatedLog,
  positionSurrenderedLog,
  liquidationCallLog,
  transferLog,
  buildProof,
  registerProofFixture,
  FullProofFixture,
} from "./fixtures/encoded-transactions";
import {
  deployStack,
  fundUnderwriter,
  mineBlocks,
  CHAIN_KEY,
  AAVE_SEPOLIA_POOL,
  SEPOLIA_USDC,
  POLICY_ID,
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
  const SURRENDER_HEIGHT = 1100;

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

  /** Build + register a proof fixture for an arbitrary encoded tx. */
  async function makeProof(txBytes: string, height: number, txIndex = 0): Promise<FullProofFixture> {
    const proof = buildProof(txBytes, height, txIndex);
    await registerProofFixture(mockVerifier, proof);
    return proof;
  }

  async function submitDeficit(proof: FullProofFixture, opts: { signer?: Signer } = {}): Promise<any> {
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

  /** Create a funded market + a verified deficit event; returns the eventId. */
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

  /** Build a surrender proof for a receipt owner against an event. */
  async function surrenderProofFor(
    eventId: number,
    who: string,
    principal: bigint,
    opts: { payoutAddr?: string; eligibleBlock?: number; txIndex?: number; emitter?: string } = {},
  ): Promise<FullProofFixture> {
    const ev = await backstop.coverageEvent(eventId);
    const txBytes = encodeEvmTransaction({
      logs: [
        positionSurrenderedLog(
          opts.emitter ?? (await stack.vault.getAddress()),
          keccak256(toUtf8Bytes(`nullifier-${eventId}-${opts.txIndex ?? 1}-${who}`)),
          POLICY_ID,
          Number(ev.height),
          Number(ev.txIndex),
          who,
          principal,
          opts.eligibleBlock ?? DEFICIT_HEIGHT - 100,
          opts.payoutAddr ?? who,
        ),
      ],
    });
    return makeProof(txBytes, SURRENDER_HEIGHT, opts.txIndex ?? 1);
  }

  async function claimSurrenderFor(
    who: Signer,
    eventId: number,
    proof: FullProofFixture,
  ): Promise<any> {
    return backstop.connect(who).claimSurrender(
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
      expect(await backstop.totalReserve()).to.equal(amount);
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

    it("rejects a second submission of the same proof (per-asset replay key — same txBytes)", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 100n)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 2);
      await submitDeficit(proof);
      // the (tx, asset) key is already consumed → the loop creates nothing and the whole tx reverts
      await expect(submitDeficit(proof)).to.be.revertedWith("Backstop: no processable deficit");
    });

    it("rejects the same txBytes re-served at a DIFFERENT txIndex (per-asset replay key is tx-intrinsic)", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 100n)],
      });
      const proof1 = await makeProof(txBytes, DEFICIT_HEIGHT, 2);
      await submitDeficit(proof1);

      // same txBytes, different index/block → the (tx, asset) key still matches → nothing new
      const proof2 = await makeProof(txBytes, DEFICIT_HEIGHT, 5);
      await expect(submitDeficit(proof2)).to.be.revertedWith("Backstop: no processable deficit");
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

    it("skips an event from the wrong emitter and reverts with no processable deficit (no DoS)", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      const wrongPool = "0x2222222222222222222222222222222222222222";
      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(wrongPool, await borrower.getAddress(), SEPOLIA_USDC, 100n)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await expect(submitDeficit(proof)).to.be.revertedWith("Backstop: no processable deficit");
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

    it("skips zero-amount deficits and reverts with no processable deficit", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 0n)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await expect(submitDeficit(proof)).to.be.revertedWith("Backstop: no processable deficit");
    });

    it("reverts with no processable deficit when no coverage is available", async () => {
      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 100n)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await expect(submitDeficit(proof)).to.be.revertedWith("Backstop: no processable deficit");
    });
  });

  describe("surrender claims and final distribution", () => {
    it("registers a surrendered receipt (claim-by-surrender)", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const proof = await surrenderProofFor(eventId, a, 600n, { txIndex: 5 });

      await expect(claimSurrenderFor(depositorA, eventId, proof))
        .to.emit(backstop, "SurrenderRegistered")
        .withArgs(BigInt(eventId), keccak256(toUtf8Bytes(`nullifier-${eventId}-5-${a}`)), a, 600n);

      const ev = await backstop.coverageEvent(eventId);
      expect(ev.totalSurrendered).to.equal(600n);
    });

    it("accumulates multiple surrenders for the same event", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const b = await depositorB.getAddress();
      await claimSurrenderFor(depositorA, eventId, await surrenderProofFor(eventId, a, 400n, { txIndex: 1 }));
      await claimSurrenderFor(depositorB, eventId, await surrenderProofFor(eventId, b, 200n, { txIndex: 2 }));
      const ev = await backstop.coverageEvent(eventId);
      expect(ev.totalSurrendered).to.equal(600n);
    });

    it("rejects a surrender by the borrower who caused the deficit (self-dealing closed, no match)", async () => {
      const eventId = await setupEvent(1_000n);
      const b = await borrower.getAddress();
      const proof = await surrenderProofFor(eventId, b, 600n, { txIndex: 3 });
      await expect(claimSurrenderFor(borrower, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
    });

    it("rejects a surrender whose position was opened at/after the deficit block (snapshot enforced, no match)", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const proof = await surrenderProofFor(eventId, a, 600n, { txIndex: 3, eligibleBlock: DEFICIT_HEIGHT });
      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
    });

    it("rejects claiming the same surrender proof twice (nullifier replay, no match)", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const proof = await surrenderProofFor(eventId, a, 600n, { txIndex: 4 });
      await claimSurrenderFor(depositorA, eventId, proof);
      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
    });

    it("distributes full principal when W <= C and releases the remainder to the pool", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const b = await depositorB.getAddress();

      await claimSurrenderFor(depositorA, eventId, await surrenderProofFor(eventId, a, 300n, { txIndex: 1 }));
      await claimSurrenderFor(depositorB, eventId, await surrenderProofFor(eventId, b, 200n, { txIndex: 2 }));

      const ev = await backstop.coverageEvent(eventId);
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));

      await expect(backstop.finalizeEvent(eventId))
        .to.emit(backstop, "EventFinalized")
        .withArgs(BigInt(eventId), 500n);

      expect(await usd.balanceOf(a)).to.equal(300n);
      expect(await usd.balanceOf(b)).to.equal(200n);

      const after = await backstop.coverageEvent(eventId);
      expect(after.finalized).to.equal(true);
      expect(after.claimedAmount).to.equal(500n);
      const market = await backstop.getMarket(SEPOLIA_USDC);
      expect(market.committed).to.equal(0n);
      expect(market.reserve).to.equal(0n);
      expect(await backstop.totalReserve()).to.equal(0n);
    });

    it("pro-rates when W > C and never pays more than the covered amount", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const b = await depositorB.getAddress();

      // W = 4_000 > C = 1_000
      await claimSurrenderFor(depositorA, eventId, await surrenderProofFor(eventId, a, 1_000n, { txIndex: 1 }));
      await claimSurrenderFor(depositorB, eventId, await surrenderProofFor(eventId, b, 3_000n, { txIndex: 2 }));

      const ev = await backstop.coverageEvent(eventId);
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));
      await backstop.finalizeEvent(eventId);

      // 1000 * 1000 / 4000 = 250 ; 1000 * 3000 / 4000 = 750 → Σ = 1000 = C
      expect(await usd.balanceOf(a)).to.equal(250n);
      expect(await usd.balanceOf(b)).to.equal(750n);
    });

    it("releases unclaimed coverage back to the pool when nobody surrenders", async () => {
      const eventId = await setupEvent(1_000n);
      const ev = await backstop.coverageEvent(eventId);
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));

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
      const proof = await surrenderProofFor(eventId, a, 600n, { txIndex: 7 });

      const ev = await backstop.coverageEvent(eventId);
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));

      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: window closed",
      );
    });
  });

  describe("permissions & lifecycle", () => {
    it("restricts owner functions to the owner", async () => {
      const stranger = signers[9];
      const vaultAddr = await stack.vault.getAddress();
      await expect(
        backstop.connect(stranger).registerMarket(SEPOLIA_USDC, CHAIN_KEY, AAVE_SEPOLIA_POOL, vaultAddr, POLICY_ID),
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
        backstop.connect(underwriter).withdrawUnderwriting(SEPOLIA_USDC, ONE),
      ).to.be.revertedWith("Backstop: paused");

      await backstop.unpause();
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, ONE);
      const market = await backstop.getMarket(SEPOLIA_USDC);
      expect(market.capacity).to.equal(ONE);
    });

    it("market registration is immutable per epoch (re-register while registered reverts)", async () => {
      const other = signers[8];
      const vaultAddr = await stack.vault.getAddress();
      await expect(
        backstop.connect(owner).registerMarket(SEPOLIA_USDC, CHAIN_KEY, AAVE_SEPOLIA_POOL, vaultAddr, POLICY_ID),
      ).to.be.revertedWith("Backstop: already registered");

      // different source pool ALSO cannot take over an already-registered asset
      const otherPool = "0x3333333333333333333333333333333333333333";
      await expect(
        backstop.connect(owner).registerMarket(SEPOLIA_USDC, CHAIN_KEY, otherPool, vaultAddr, POLICY_ID),
      ).to.be.revertedWith("Backstop: already registered");
      void other;
    });

    it("deregister then re-register with a new vault + policyId is the epoch roll", async () => {
      const other = signers[8];
      const otherAddr = await other.getAddress();
      const newPolicy = keccak256(toUtf8Bytes("epoch-2-policy"));
      await backstop.deregisterMarket(SEPOLIA_USDC);
      await backstop.registerMarket(SEPOLIA_USDC, CHAIN_KEY, AAVE_SEPOLIA_POOL, otherAddr, newPolicy);

      const m = await backstop.getMarket(SEPOLIA_USDC);
      expect(m.registered).to.equal(true);
      expect(m.vault).to.equal(otherAddr);
      expect(m.policyId).to.equal(newPolicy);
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

    it("sweep cannot drain principal even with no open events", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      const ownerAddr = await ownerAddress();
      // totalPrincipal = 10_000 → only a balance ABOVE that is sweepable (0 here)
      await expect(
        backstop.connect(owner).sweep(await usd.getAddress(), ownerAddr, 1n),
      ).to.be.revertedWith("Backstop: sweep would break coverage");
    });

    it("deregisters markets", async () => {
      const other = await signers[8].getAddress();
      await backstop.registerMarket(other, CHAIN_KEY, AAVE_SEPOLIA_POOL, other, POLICY_ID);
      await backstop.deregisterMarket(other);
      const m = await backstop.getMarket(other);
      expect(m.registered).to.equal(false);
    });
  });
});

async function ownerAddress(): Promise<string> {
  const signers = await ethers.getSigners();
  return signers[0].getAddress();
}
