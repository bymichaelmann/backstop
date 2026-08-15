/**
 * Surrender-proof claim tests — the credibility layer for the Approach I ("Attested Surrender
 * Receipts") claim model. Deterministic, local network only, no RPC.
 *
 * Every `PositionSurrendered` proof here is a synthetic tx built with the canonical EvmV1
 * encoding and verified through the MockVerifier at the real precompile address — the exact
 * call path `claimSurrender` uses on CC3. Each test pins one of the binding checks in spec §3
 * and one of the security invariants in spec §5.
 */
import { expect } from "chai";
import { ethers } from "hardhat";
import { Signer, AbiCoder, keccak256, toUtf8Bytes, getAddress } from "ethers";
import {
  Backstop,
  InsuredVault,
  MockUSD,
  MockAavePool__factory,
  MockAToken__factory,
  MockReentrantPoolToken__factory,
  MockVerifier,
  InsuredVault__factory,
} from "../typechain-types";

import {
  encodeEvmTransaction,
  deficitCreatedLog,
  positionSurrenderedLog,
  buildProof,
  registerProofFixture,
  FullProofFixture,
} from "./fixtures/encoded-transactions";
import {
  deployStack,
  fundUnderwriter,
  fundVaultDepositor,
  mineBlocks,
  CHAIN_KEY,
  AAVE_SEPOLIA_POOL,
  SEPOLIA_USDC,
  POLICY_ID,
  policyIdOf,
} from "./helpers";

const ONE = 1_000_000n; // 1 "dollar" in 6-decimals
const DEFICIT_HEIGHT = 1000;
const SURRENDER_HEIGHT = 1100; // the surrender tx's block (≠ the deficit block, by design)

describe("claimSurrender (Attested Surrender Receipts)", () => {
  let stack: Awaited<ReturnType<typeof deployStack>>;
  let usd: MockUSD;
  let backstop: Backstop;
  let vault: InsuredVault;
  let mockVerifier: MockVerifier;
  let signers: Signer[];
  let owner: Signer;
  let underwriter: Signer;
  let depositorA: Signer;
  let depositorB: Signer;
  let borrower: Signer;
  let relayer: Signer;

  beforeEach(async () => {
    stack = await deployStack(true);
    usd = stack.usd;
    backstop = stack.backstop;
    vault = stack.vault;
    mockVerifier = stack.mockVerifier;
    signers = await ethers.getSigners();
    [owner, underwriter, depositorA, depositorB, borrower, , , , , relayer] = signers;

    await backstop.setClaimWindowBlocks(100);
  });

  const vaultAddr = async () => (await vault.getAddress()).toLowerCase();

  /** Build + register a proof fixture for an arbitrary encoded tx. */
  async function makeProof(txBytes: string, height: number, txIndex = 0): Promise<FullProofFixture> {
    const proof = buildProof(txBytes, height, txIndex);
    await registerProofFixture(mockVerifier, proof);
    return proof;
  }

  async function submitDeficit(proof: FullProofFixture, signer: Signer = signers[0]): Promise<number> {
    const rc = await (
      await backstop.connect(signer).submitDeficitProof(
        CHAIN_KEY,
        proof.txHeight,
        proof.txBytes,
        proof.merkleProof.root,
        proof.merkleProof.siblings,
        proof.continuityProof.lowerEndpointDigest,
        proof.continuityProof.roots,
      )
    ).wait();
    const ev = rc!.logs.find((l: any) => l.fragment?.name === "DeficitProven") as any;
    return Number(ev!.args[0]);
  }

  /** Create a funded market and a verified deficit event; returns the eventId. */
  async function setupEvent(deficit: bigint = 10_000n): Promise<number> {
    const uw = await underwriter.getAddress();
    await fundUnderwriter(usd, backstop, uw, 100_000n * ONE);
    await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 100_000n * ONE);

    const txBytes = encodeEvmTransaction({
      logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, deficit)],
    });
    const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 3);
    return submitDeficit(proof);
  }

  /**
   * Build a surrender proof whose PositionSurrendered log names `deficitBlock`/`deficitTxIndex`
   * (defaults: the event's own), emitted by `emitter` (default: the registered vault), with the
   * given eligibleBlock, owner, principal and payoutAddr.
   */
  async function surrenderProof(opts: {
    eventId?: number;
    emitter?: string;
    nullifier?: string;
    deficitBlock?: number;
    deficitTxIndex?: number;
    owner?: string;
    principal?: bigint;
    eligibleBlock?: number;
    payoutAddr?: string;
    txIndex?: number;
  } = {}): Promise<FullProofFixture> {
    const ev = opts.eventId !== undefined ? await backstop.coverageEvent(opts.eventId) : null;
    const emitter = opts.emitter ?? (await vault.getAddress());
    const nullifier = opts.nullifier ?? keccak256(toUtf8Bytes(`nullifier-${opts.txIndex ?? 0}`));
    const txBytes = encodeEvmTransaction({
      logs: [
        positionSurrenderedLog(
          emitter,
          nullifier,
          POLICY_ID,
          opts.deficitBlock ?? (ev ? Number(ev.height) : DEFICIT_HEIGHT),
          opts.deficitTxIndex ?? (ev ? Number(ev.txIndex) : 3),
          opts.owner ?? (await depositorA.getAddress()),
          opts.principal ?? 5_000n,
          opts.eligibleBlock ?? DEFICIT_HEIGHT - 100,
          opts.payoutAddr ?? (await depositorA.getAddress()),
        ),
      ],
    });
    return makeProof(txBytes, SURRENDER_HEIGHT, opts.txIndex ?? 1);
  }

  async function claimSurrenderFor(
    signer: Signer,
    eventId: number,
    proof: FullProofFixture,
  ): Promise<any> {
    return backstop.connect(signer).claimSurrender(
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

  // ================================================================ §3 binding checks

  describe("binding: surrender ↔ deficit (spec §3, checks 1-7)", () => {
    it("happy path: a surrendered receipt for THIS deficit registers a payout", async () => {
      const eventId = await setupEvent();
      const a = await depositorA.getAddress();
      const proof = await surrenderProof({ eventId, owner: a, principal: 5_000n, payoutAddr: a });

      await expect(claimSurrenderFor(depositorA, eventId, proof))
        .to.emit(backstop, "SurrenderRegistered")
        .withArgs(BigInt(eventId), keccak256(toUtf8Bytes("nullifier-0")), a, 5_000n);

      const ev = await backstop.coverageEvent(eventId);
      expect(ev.totalSurrendered).to.equal(5_000n);
    });

    it("(1) ignores surrenders emitted by a different vault (no matching surrender)", async () => {
      const eventId = await setupEvent();
      const stranger = "0x2222222222222222222222222222222222222222";
      const proof = await surrenderProof({ eventId, emitter: stranger });

      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
    });

    it("(2) rejects a receipt minted under a different policy/epoch", async () => {
      const eventId = await setupEvent();
      const txBytes = encodeEvmTransaction({
        logs: [
          positionSurrenderedLog(
            await vault.getAddress(),
            keccak256(toUtf8Bytes("old-epoch-nullifier")),
            keccak256(toUtf8Bytes("PolicyIdOfAnotherEpoch")), // wrong policyId
            DEFICIT_HEIGHT,
            3,
            await depositorA.getAddress(),
            5_000n,
            DEFICIT_HEIGHT - 100,
            await depositorA.getAddress(),
          ),
        ],
      });
      const proof = await makeProof(txBytes, SURRENDER_HEIGHT, 1);
      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
    });

    it("(3) rejects a surrender naming a different deficit block", async () => {
      const eventId = await setupEvent();
      const proof = await surrenderProof({ eventId, deficitBlock: DEFICIT_HEIGHT - 1 });

      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
    });

    it("(4) rejects a surrender naming a different deficit tx index", async () => {
      const eventId = await setupEvent();
      const proof = await surrenderProof({ eventId, deficitTxIndex: 99 });

      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
    });

    it("(5) rejects a surrender whose position opened at/after the deficit (eligibleBlock >= ev.height — no match)", async () => {
      const eventId = await setupEvent();
      const proof = await surrenderProof({ eventId, eligibleBlock: DEFICIT_HEIGHT }); // == height

      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
    });

    it("(6) bars the deficit user from claiming even if they held a vault position (no match)", async () => {
      const eventId = await setupEvent();
      const b = await borrower.getAddress();
      const proof = await surrenderProof({ eventId, owner: b, payoutAddr: b });

      await expect(claimSurrenderFor(borrower, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
    });

    it("(7) a nullifier can be claimed only once (replay)", async () => {
      const eventId = await setupEvent();
      const a = await depositorA.getAddress();
      const proof = await surrenderProof({ eventId, owner: a, payoutAddr: a });

      await claimSurrenderFor(depositorA, eventId, proof);
      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
    });

    it("rejects a bad surrender (zero payout addr / zero principal)", async () => {
      const eventId = await setupEvent();
      const proof = await surrenderProof({
        eventId,
        principal: 0n,
        payoutAddr: ethers.ZeroAddress,
      });

      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
    });

    it("rejects claims after the window closes", async () => {
      const eventId = await setupEvent();
      const a = await depositorA.getAddress();
      const proof = await surrenderProof({ eventId, owner: a, payoutAddr: a });

      const ev = await backstop.coverageEvent(eventId);
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));
      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: window closed",
      );
    });
  });

  // ================================================================ vault state machine (spec §5 invariants 1 & 3)

  describe("vault receipt state machine (C1 closure)", () => {
    it("invariant 1: deposit → withdraw → surrender reverts (exited depositor closed)", async () => {
      const a = await depositorA.getAddress();
      await fundVaultDepositor(usd, vault, a, 10_000n);
      const receiptId = await (await vault.connect(depositorA).deposit(10_000n)).wait()
        .then(async () => Number(await vault.nextReceiptId()) - 1);

      await vault.connect(depositorA).withdraw(receiptId);
      const r = await vault.receipts(receiptId);
      expect(Number(r.state)).to.equal(2); // WITHDRAWN

      await expect(
        vault.connect(depositorA).surrender(receiptId, DEFICIT_HEIGHT, 3, a),
      ).to.be.revertedWith("Vault: not alive");
    });

    it("invariant 3: a receipt is a one-shot capability — re-surrender reverts (no recycling)", async () => {
      const a = await depositorA.getAddress();
      await fundVaultDepositor(usd, vault, a, 10_000n);
      const receiptId = await (await vault.connect(depositorA).deposit(10_000n)).wait()
        .then(async () => Number(await vault.nextReceiptId()) - 1);

      await vault.connect(depositorA).surrender(receiptId, DEFICIT_HEIGHT, 3, a);
      await expect(
        vault.connect(depositorA).surrender(receiptId, DEFICIT_HEIGHT, 3, a),
      ).to.be.revertedWith("Vault: not alive");

      const r = await vault.receipts(receiptId);
      expect(Number(r.state)).to.equal(3); // SURRENDERED
    });

    it("invariant 3: surrendering is the only way to produce a claim — a never-held position has no receipt", async () => {
      // deposit id 0 is owned by depositorA; depositorB cannot surrender it
      const a = await depositorA.getAddress();
      const b = await depositorB.getAddress();
      await fundVaultDepositor(usd, vault, a, 10_000n);
      await vault.connect(depositorA).deposit(10_000n);
      await expect(
        vault.connect(depositorB).surrender(0, DEFICIT_HEIGHT, 3, b),
      ).to.be.revertedWith("Vault: not owner");
    });

    it("vault stamps eligibleBlock from its own deposit block (snapshot source of truth)", async () => {
      const a = await depositorA.getAddress();
      await fundVaultDepositor(usd, vault, a, 10_000n);
      const depositBlock = await ethers.provider.getBlockNumber();
      await vault.connect(depositorA).deposit(10_000n);

      const r = await vault.receipts(0);
      expect(Number(r.depositBlock)).to.equal(depositBlock + 1); // deposit lands one block later
      expect(Number(r.principal)).to.equal(10_000n);
      expect(Number(r.aTokenAmount)).to.equal(10_000n); // 1:1 mock aToken
    });
  });

  // ================================================================ finalize distribution (spec §5 invariants 4, 6)

  describe("finalizeEvent distribution (frozen W, cap-to-principal)", () => {
    it("invariant 4a/6: W <= C — every surrenderer receives FULL principal, remainder returns to the pool", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const b = await depositorB.getAddress();

      await claimSurrenderFor(depositorA, eventId, await surrenderProof({ eventId, owner: a, principal: 300n, payoutAddr: a, txIndex: 1 }));
      await claimSurrenderFor(depositorB, eventId, await surrenderProof({ eventId, owner: b, principal: 200n, payoutAddr: b, txIndex: 2 }));

      const ev = await backstop.coverageEvent(eventId);
      expect(ev.totalSurrendered).to.equal(500n); // W = 500 <= C = 1000

      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));
      await expect(backstop.finalizeEvent(eventId))
        .to.emit(backstop, "EventFinalized")
        .withArgs(BigInt(eventId), 500n); // C - W remainder back to the pool

      expect(await usd.balanceOf(a)).to.equal(300n);
      expect(await usd.balanceOf(b)).to.equal(200n);

      const after = await backstop.coverageEvent(eventId);
      expect(after.finalized).to.equal(true);
      expect(after.claimedAmount).to.equal(500n);
      const m = await backstop.getMarket(SEPOLIA_USDC);
      expect(m.committed).to.equal(0n);
      expect(m.reserve).to.equal(0n);
    });

    it("invariant 4b: W > C — pro-rata with round-down, Σ payout <= C, dust back to the pool", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const b = await depositorB.getAddress();

      // W = 4000 > C = 1000
      await claimSurrenderFor(depositorA, eventId, await surrenderProof({ eventId, owner: a, principal: 1_000n, payoutAddr: a, txIndex: 1 }));
      await claimSurrenderFor(depositorB, eventId, await surrenderProof({ eventId, owner: b, principal: 3_000n, payoutAddr: b, txIndex: 2 }));

      const ev = await backstop.coverageEvent(eventId);
      expect(ev.totalSurrendered).to.equal(4_000n);

      const beforeA = await usd.balanceOf(a);
      const beforeB = await usd.balanceOf(b);
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));
      const rc = await (await backstop.finalizeEvent(eventId)).wait();
      const finalized = rc!.logs.find((l: any) => l.fragment?.name === "EventFinalized") as any;
      expect(finalized!.args[1]).to.equal(0n); // releasedAmount dust = C - (250 + 750) = 0

      const paidA = (await usd.balanceOf(a)) - beforeA;
      const paidB = (await usd.balanceOf(b)) - beforeB;
      expect(paidA).to.equal(250n);
      expect(paidB).to.equal(750n);
      expect(paidA + paidB).to.equal(1_000n); // exactly C — never more than covered
    });

    it("invariant 4: with no surrenders, all coverage returns to the pool", async () => {
      const eventId = await setupEvent(1_000n);
      const ev = await backstop.coverageEvent(eventId);
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));

      await expect(backstop.finalizeEvent(eventId))
        .to.emit(backstop, "EventFinalized")
        .withArgs(BigInt(eventId), 1_000n);

      const after = await backstop.coverageEvent(eventId);
      expect(after.finalized).to.equal(true);
      expect(await backstop.availableCoverage(SEPOLIA_USDC)).to.equal(100_000n * ONE);
    });

    it("invariant 4: finalize is reentrancy-safe — a pool-token transfer callback cannot re-finalize the event", async () => {
      const [deployer] = await ethers.getSigners();
      const reentrant = await new MockReentrantPoolToken__factory(deployer).deploy();
      await reentrant.waitForDeployment();

      // fresh stack whose pool token can re-enter Backstop.finalizeEvent on transfer
      stack = await deployStack(true, await reentrant.getAddress());
      usd = stack.usd;
      backstop = stack.backstop;
      vault = stack.vault;
      mockVerifier = stack.mockVerifier;
      signers = await ethers.getSigners();
      [owner, underwriter, depositorA, depositorB, borrower, , , , , relayer] = signers;
      await backstop.setClaimWindowBlocks(100);

      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 100_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 100_000n * ONE);

      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 1_000n)],
      });
      const eventId = await submitDeficit(await makeProof(txBytes, DEFICIT_HEIGHT, 3));

      const a = await depositorA.getAddress();
      await claimSurrenderFor(
        depositorA,
        eventId,
        await surrenderProof({ eventId, owner: a, principal: 500n, payoutAddr: a }),
      );

      const ev = await backstop.coverageEvent(eventId);
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));

      // arm the reentrancy: the next pool-token transfer tries to finalize the SAME event
      await reentrant.setReenter(await backstop.getAddress(), eventId);
      await reentrant.setReenterEnabled(true);

      // the nested finalizeEvent reverts (finalized already true) and rolls back the whole tx
      await expect(backstop.finalizeEvent(eventId)).to.be.revertedWith("Backstop: already finalized");
      await reentrant.setReenterEnabled(false);

      // atomic rollback: the event is NOT finalized and no payout moved
      const after = await backstop.coverageEvent(eventId);
      expect(after.finalized).to.equal(false);
      expect(await usd.balanceOf(a)).to.equal(0n);
    });

    it("invariant 4: double finalize reverts (already finalized)", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      await claimSurrenderFor(depositorA, eventId, await surrenderProof({ eventId, owner: a, principal: 500n, payoutAddr: a }));

      const ev = await backstop.coverageEvent(eventId);
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));
      await backstop.finalizeEvent(eventId);
      await expect(backstop.finalizeEvent(eventId)).to.be.revertedWith("Backstop: already finalized");
    });
  });

  // ================================================================ anti-front-run (spec §5 invariant 6)

  describe("anti-front-run (invariant 6)", () => {
    it("funds always go to the owner-chosen payoutAddr, even when a THIRD PARTY relays the proof", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const b = await depositorB.getAddress();
      // depositorA surrenders with payoutAddr = b; the relayer (a stranger) submits the proof
      const proof = await surrenderProof({ eventId, owner: a, principal: 500n, payoutAddr: b });

      await expect(claimSurrenderFor(relayer, eventId, proof))
        .to.emit(backstop, "SurrenderRegistered")
        .withArgs(BigInt(eventId), keccak256(toUtf8Bytes("nullifier-0")), b, 500n);

      const ev = await backstop.coverageEvent(eventId);
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));
      await backstop.finalizeEvent(eventId);

      expect(await usd.balanceOf(a)).to.equal(0n); // the owner never receives anything
      expect(await usd.balanceOf(b)).to.equal(500n); // payoutAddr does
    });
  });

  // ================================================================ solvency (spec §5 invariant 9)

  describe("solvency (invariant 9)", () => {
    it("sweep of the pool token reverts when it would drain principal or reserve", async () => {
      const uw = await underwriter.getAddress();
      const ownerAddr = await owner.getAddress();
      await fundUnderwriter(usd, backstop, uw, 10_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 10_000n * ONE);

      // a deficit commits the entire pool → totalReserve = 10_000, nothing is free
      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 10_000n * ONE)],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 0);
      await submitDeficit(proof);

      await expect(
        backstop.connect(owner).sweep(await usd.getAddress(), ownerAddr, 1n),
      ).to.be.revertedWith("Backstop: sweep would break coverage");
    });

    it("totalReserve counter is decremented at finalize so liquidity is released back", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 100_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 100_000n * ONE);

      const txBytes = encodeEvmTransaction({
        logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 1_000n)],
      });
      const eventId = await submitDeficit(await makeProof(txBytes, DEFICIT_HEIGHT, 0));
      expect(await backstop.totalReserve()).to.equal(1_000n);

      const ev = await backstop.coverageEvent(eventId);
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));
      await backstop.finalizeEvent(eventId);
      expect(await backstop.totalReserve()).to.equal(0n);
    });
  });

  // ================================================================ misc

  describe("event view", () => {
    it("coverageEvent exposes totalSurrendered (frozen at finalize) instead of proven supply", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      await claimSurrenderFor(depositorA, eventId, await surrenderProof({ eventId, owner: a, principal: 400n, payoutAddr: a }));

      const ev = await backstop.coverageEvent(eventId);
      expect(ev.totalSurrendered).to.equal(400n);
    });
  });

  // ================================================================ hardening fixes (§F1–§F3)
  // One test per fix. Each FAILS on HEAD e8564b3 (pre-fix behavior) and passes with the
  // hardening applied.

  describe("hardening: §F1 self-dealing recipient bar (#1)", () => {
    it("#1: surrender whose payoutAddr is the deficit user is NOT registered (check 6b)", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const b = await borrower.getAddress(); // the deficit user
      const proof = await surrenderProof({ eventId, owner: a, principal: 500n, payoutAddr: b });

      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );
      const ev = await backstop.coverageEvent(eventId);
      expect(ev.totalSurrendered).to.equal(0n);
      expect(ev.claimedAmount).to.equal(0n);
    });
  });

  describe("hardening: §F2 DoS-resistant + unique identity", () => {
    async function fundedMarket(): Promise<void> {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 100_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 100_000n * ONE);
    }

    /** Deploy a second InsuredVault + register a second market keyed by `debtAsset` (own policyId). */
    async function registerSecondMarket(debtAsset: string): Promise<string> {
      const [deployer] = await ethers.getSigners();
      const pool2 = await new MockAavePool__factory(deployer).deploy(await usd.getAddress());
      await pool2.waitForDeployment();
      const aToken2 = MockAToken__factory.connect(await pool2.aToken(), deployer);
      const policy2 = policyIdOf(CHAIN_KEY, AAVE_SEPOLIA_POOL, debtAsset);
      const vault2 = await new InsuredVault__factory(deployer).deploy(
        await pool2.getAddress(),
        await usd.getAddress(),
        await aToken2.getAddress(),
        policy2,
        0, // eligibilityDelayBlocks — demo value
      );
      await vault2.waitForDeployment();
      await pool2.setVault(await vault2.getAddress());
      await backstop.registerMarket(debtAsset, CHAIN_KEY, AAVE_SEPOLIA_POOL, await vault2.getAddress(), policy2);
      return await vault2.getAddress();
    }

    it("#3: a foreign emitter's log with the SAME DeficitCreated signature is skipped, not fatal (no DoS)", async () => {
      await fundedMarket();
      const before = await backstop.eventCount();
      const fakeEmitter = "0x2222222222222222222222222222222222222222";
      const fakeAsset = "0x3333333333333333333333333333333333333333";
      const txBytes = encodeEvmTransaction({
        logs: [
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 1_000n), // real
          deficitCreatedLog(fakeEmitter, await borrower.getAddress(), fakeAsset, 9_999_999n), // same signature, wrong emitter
        ],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 3);
      await backstop.connect(signers[0]).submitDeficitProof(
        CHAIN_KEY,
        proof.txHeight,
        proof.txBytes,
        proof.merkleProof.root,
        proof.merkleProof.siblings,
        proof.continuityProof.lowerEndpointDigest,
        proof.continuityProof.roots,
      );

      expect(await backstop.eventCount()).to.equal(BigInt(before) + 1n); // exactly ONE event
      const ev = await backstop.coverageEvent(before);
      expect(ev.debtAsset).to.equal(SEPOLIA_USDC);
      expect(ev.amountCreated).to.equal(1_000n);
    });

    it("#2: two DeficitCreated for the SAME debtAsset in one tx create ONE AGGREGATED event", async () => {
      await fundedMarket();
      const before = await backstop.eventCount();
      const txBytes = encodeEvmTransaction({
        logs: [
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 1_000n),
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 500n),
        ],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 3);
      await backstop.connect(signers[0]).submitDeficitProof(
        CHAIN_KEY,
        proof.txHeight,
        proof.txBytes,
        proof.merkleProof.root,
        proof.merkleProof.siblings,
        proof.continuityProof.lowerEndpointDigest,
        proof.continuityProof.roots,
      );

      expect(await backstop.eventCount()).to.equal(BigInt(before) + 1n); // ONE event, AGGREGATED
      const ev = await backstop.coverageEvent(before);
      expect(ev.amountCreated).to.equal(1_500n); // 1000 + 500 — NOT the first-wins skip
      expect(ev.coveredAmount).to.equal(1_500n); // min(Σamounts, avail) with avail >> sum
    });

    it("#G2a: same-asset aggregation bars ALL borrowers — the SECOND borrower (B) cannot claim as owner or payoutAddr", async () => {
      await fundedMarket();
      const before = await backstop.eventCount();
      const borrowerSmall = await signers[7].getAddress(); // A (first DeficitCreated log)
      const borrowerBig = await borrower.getAddress(); // B (second DeficitCreated log)
      const txBytes = encodeEvmTransaction({
        logs: [
          deficitCreatedLog(AAVE_SEPOLIA_POOL, borrowerSmall, SEPOLIA_USDC, 1_000n),
          deficitCreatedLog(AAVE_SEPOLIA_POOL, borrowerBig, SEPOLIA_USDC, 500n),
        ],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 3);
      await backstop.connect(signers[0]).submitDeficitProof(
        CHAIN_KEY,
        proof.txHeight,
        proof.txBytes,
        proof.merkleProof.root,
        proof.merkleProof.siblings,
        proof.continuityProof.lowerEndpointDigest,
        proof.continuityProof.roots,
      );

      const eventId = Number(before);
      const ev = await backstop.coverageEvent(eventId);
      expect(ev.amountCreated).to.equal(1_500n); // aggregated

      // (6) sOwner == B (the SECOND borrower) → barred
      const a = await depositorA.getAddress();
      const proofOwnerB = await surrenderProof({ eventId, owner: borrowerBig, payoutAddr: a });
      await expect(claimSurrenderFor(depositorA, eventId, proofOwnerB)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );

      // (6b) payoutAddr == B (the SECOND borrower) → barred
      const proofPayoutB = await surrenderProof({ eventId, owner: a, payoutAddr: borrowerBig, txIndex: 2 });
      await expect(claimSurrenderFor(depositorA, eventId, proofPayoutB)).to.be.revertedWith(
        "Backstop: no matching surrender",
      );

      const after = await backstop.coverageEvent(eventId);
      expect(after.totalSurrendered).to.equal(0n);
    });

    it("#G2b: per-asset replay key — an asset with zero coverage is skipped WITHOUT consuming its key and the SAME tx can be re-submitted later", async () => {
      // market X (SEPOLIA_USDC) funded with plenty of coverage
      await fundedMarket();
      // market Y (second debt asset) registered with ZERO coverage
      const assetY = getAddress("0x9999999999999999999999999999999999999999");
      await registerSecondMarket(assetY);

      const before = await backstop.eventCount();
      const txBytes = encodeEvmTransaction({
        logs: [
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 1_000n), // X: covered
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await signers[7].getAddress(), assetY, 500n), // Y: zero coverage now
        ],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 3);

      // first submit: X gets an event, Y is skipped (its per-asset key is NOT set)
      await backstop.connect(signers[0]).submitDeficitProof(
        CHAIN_KEY,
        proof.txHeight,
        proof.txBytes,
        proof.merkleProof.root,
        proof.merkleProof.siblings,
        proof.continuityProof.lowerEndpointDigest,
        proof.continuityProof.roots,
      );
      expect(await backstop.eventCount()).to.equal(BigInt(before) + 1n);
      const evX = await backstop.coverageEvent(before);
      expect(evX.debtAsset).to.equal(SEPOLIA_USDC);
      expect(evX.amountCreated).to.equal(1_000n);
      expect(evX.coveredAmount).to.equal(1_000n);

      // fund market Y
      const uwY = await signers[6].getAddress();
      await fundUnderwriter(usd, backstop, uwY, 10_000n * ONE);
      await backstop.connect(signers[6]).underwrite(assetY, 10_000n * ONE);

      // RE-submit the SAME tx → Y's event is created, X is NOT duplicated
      await backstop.connect(signers[0]).submitDeficitProof(
        CHAIN_KEY,
        proof.txHeight,
        proof.txBytes,
        proof.merkleProof.root,
        proof.merkleProof.siblings,
        proof.continuityProof.lowerEndpointDigest,
        proof.continuityProof.roots,
      );
      expect(await backstop.eventCount()).to.equal(BigInt(before) + 2n); // exactly ONE more
      const evY = await backstop.coverageEvent(before + 1n);
      expect(evY.debtAsset).to.equal(assetY);
      expect(evY.amountCreated).to.equal(500n);
      expect(evY.coveredAmount).to.equal(500n);
      // X still has exactly ONE event
      const evXafter = await backstop.coverageEvent(before);
      expect(evXafter.amountCreated).to.equal(1_000n);
      expect(evXafter.coveredAmount).to.equal(1_000n);
    });

    it("#G2c: same-asset aggregation CAPS coveredAmount at available coverage (sum > avail) and never over-commits", async () => {
      // tiny underwrite: pool balance = capacity = 1_000n raw → _availableCoverage == 1_000n (the cap)
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 1_000n);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 1_000n);

      const before = await backstop.eventCount();
      const txBytes = encodeEvmTransaction({
        logs: [
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 800n),
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 500n),
        ],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 3);
      await backstop.connect(signers[0]).submitDeficitProof(
        CHAIN_KEY,
        proof.txHeight,
        proof.txBytes,
        proof.merkleProof.root,
        proof.merkleProof.siblings,
        proof.continuityProof.lowerEndpointDigest,
        proof.continuityProof.roots,
      );

      expect(await backstop.eventCount()).to.equal(BigInt(before) + 1n); // ONE aggregated event
      const ev = await backstop.coverageEvent(before);
      expect(ev.debtAsset).to.equal(SEPOLIA_USDC);
      expect(ev.amountCreated).to.equal(1_300n); // 800 + 500 — the FULL sum, aggregation still happens
      expect(ev.coveredAmount).to.equal(1_000n); // the CAP — min(Σamounts, avail), NOT the sum

      const m = await backstop.getMarket(SEPOLIA_USDC);
      expect(m.committed).to.equal(1_000n); // only the capped amount is committed
      expect(m.reserve).to.equal(1_000n); // no over-commitment beyond avail
    });

    it("#G2d: after the cap is hit, further same-asset logs hit extra == 0 — amountCreated keeps growing, coveredAmount stays capped", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 1_000n);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 1_000n);

      const before = await backstop.eventCount();
      const txBytes = encodeEvmTransaction({
        logs: [
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 800n),
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 500n),
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 400n),
        ],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 3);
      await backstop.connect(signers[0]).submitDeficitProof(
        CHAIN_KEY,
        proof.txHeight,
        proof.txBytes,
        proof.merkleProof.root,
        proof.merkleProof.siblings,
        proof.continuityProof.lowerEndpointDigest,
        proof.continuityProof.roots,
      );

      expect(await backstop.eventCount()).to.equal(BigInt(before) + 1n); // STILL one aggregated event
      const ev = await backstop.coverageEvent(before);
      expect(ev.debtAsset).to.equal(SEPOLIA_USDC);
      expect(ev.amountCreated).to.equal(1_700n); // 800 + 500 + 400 — keeps aggregating past the cap
      expect(ev.coveredAmount).to.equal(1_000n); // STILL the cap — third log hits extra == 0

      const m = await backstop.getMarket(SEPOLIA_USDC);
      expect(m.committed).to.equal(1_000n); // unchanged by the third log
      expect(m.reserve).to.equal(1_000n); // unchanged by the third log
    });

    it("#G2e: DeficitProven emits the AGGREGATED amountCreated (Σ) and the final coveredAmount — not the first log's amounts", async () => {
      await fundedMarket();
      const txBytes = encodeEvmTransaction({
        logs: [
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await signers[7].getAddress(), SEPOLIA_USDC, 800n),
          deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 500n),
        ],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 3);
      const rc = await (
        await backstop
          .connect(signers[0])
          .submitDeficitProof(
            CHAIN_KEY,
            proof.txHeight,
            proof.txBytes,
            proof.merkleProof.root,
            proof.merkleProof.siblings,
            proof.continuityProof.lowerEndpointDigest,
            proof.continuityProof.roots,
          )
      ).wait();
      const dp = rc!.logs.find((l: any) => l.fragment?.name === "DeficitProven") as any;
      expect(dp!.args[6]).to.equal(1_300n); // amountCreated == Σ (800 + 500), NOT the first log's 800
      expect(dp!.args[7]).to.equal(1_300n); // coveredAmount == the final min(Σ, avail) — not the first fold's
      expect(dp!.args[4]).to.equal(SEPOLIA_USDC);
    });

    it("#G2f: interleaved logs (X,40),(Y,60),(X,100) with global free liquidity 100 — X is covered min(Σ,avail)=100, NEVER 40; Y is skipped and its per-asset key is NOT consumed (re-submittable)", async () => {
      // State: both markets have capacity >= 100 but the pool's FREE liquidity is exactly 100.
      // Build it by settling a large deficit on X: underwrite X 300 + Y 100 (balance 400),
      // create a 300 deficit on X (reserve 300), then surrender + finalize → payout drains
      // the pool to 100 (capacity X = 300, Y = 100 stay registered; committed/reserve = 0).
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 300n);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 300n);
      const assetY = getAddress("0x9999999999999999999999999999999999999999");
      await registerSecondMarket(assetY);
      const uwY = await signers[6].getAddress();
      await fundUnderwriter(usd, backstop, uwY, 100n);
      await backstop.connect(signers[6]).underwrite(assetY, 100n);

      const a = await depositorA.getAddress();
      const drainEvent = await submitDeficit(
        await makeProof(
          encodeEvmTransaction({
            logs: [deficitCreatedLog(AAVE_SEPOLIA_POOL, await borrower.getAddress(), SEPOLIA_USDC, 300n)],
          }),
          DEFICIT_HEIGHT,
          3,
        ),
      );
      await claimSurrenderFor(depositorA, drainEvent, await surrenderProof({ eventId: drainEvent, owner: a, principal: 300n, payoutAddr: a }));
      const evDrain = await backstop.coverageEvent(drainEvent);
      await mineBlocks(Number(evDrain.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));
      await backstop.finalizeEvent(drainEvent); // payout 300 → pool balance 100, free liquidity 100

      const mX = await backstop.getMarket(SEPOLIA_USDC);
      const mY = await backstop.getMarket(assetY);
      expect(mX.capacity).to.equal(300n); // capacity X >= 100, registered
      expect(mY.capacity).to.equal(100n); // capacity Y >= 100, registered
      expect(mX.committed).to.equal(0n); // fully settled
      expect(mY.committed).to.equal(0n);

      // the interleaved tx: X(40) → Y(60) → X(100), free liquidity = 100
      const userA = await depositorA.getAddress();
      const userB = await borrower.getAddress();
      const userC = await signers[7].getAddress();
      const txBytes = encodeEvmTransaction({
        logs: [
          deficitCreatedLog(AAVE_SEPOLIA_POOL, userA, SEPOLIA_USDC, 40n), // X, first appearance
          deficitCreatedLog(AAVE_SEPOLIA_POOL, userC, assetY, 60n), // Y, interleaved
          deficitCreatedLog(AAVE_SEPOLIA_POOL, userB, SEPOLIA_USDC, 100n), // X, second fold
        ],
      });
      const proof = await makeProof(txBytes, DEFICIT_HEIGHT, 4);
      const before = await backstop.eventCount();
      const rc = await (
        await backstop
          .connect(signers[0])
          .submitDeficitProof(
            CHAIN_KEY,
            proof.txHeight,
            proof.txBytes,
            proof.merkleProof.root,
            proof.merkleProof.siblings,
            proof.continuityProof.lowerEndpointDigest,
            proof.continuityProof.roots,
          )
      ).wait();
      const dp = rc!.logs.find((l: any) => l.fragment?.name === "DeficitProven") as any;
      expect(dp!.args[6]).to.equal(140n); // Σ(X) = 40 + 100
      expect(dp!.args[7]).to.equal(100n); // min(140, 100) — the ONE sizing pass, NOT the first fold's 40

      expect(await backstop.eventCount()).to.equal(BigInt(before) + 1n); // ONLY X got an event
      const evX = await backstop.coverageEvent(before);
      expect(evX.debtAsset).to.equal(SEPOLIA_USDC);
      expect(evX.amountCreated).to.equal(140n);
      expect(evX.coveredAmount).to.equal(100n); // == min(140, 100), NOT 40 — interleaving cannot under-cover
      expect(evX.deficitUser).to.equal(userA); // first-appearance primary

      // per-asset replay keys: X consumed, Y NOT consumed → Y is re-submittable
      const txHash = keccak256(txBytes);
      const coder = AbiCoder.defaultAbiCoder();
      const keyX = keccak256(coder.encode(["uint64", "bytes32", "address"], [BigInt(CHAIN_KEY), txHash, SEPOLIA_USDC]));
      const keyY = keccak256(coder.encode(["uint64", "bytes32", "address"], [BigInt(CHAIN_KEY), txHash, assetY]));
      expect(await backstop.processedQueries(keyX)).to.equal(true);
      expect(await backstop.processedQueries(keyY)).to.equal(false); // Y skipped → key NOT set → re-submittable

      // self-dealing: BOTH X borrowers (A first log, B second log) are barred
      await expect(claimSurrenderFor(depositorA, Number(before), await surrenderProof({ eventId: Number(before), owner: userB, payoutAddr: a, txIndex: 2 }))).to.be.revertedWith(
        "Backstop: no matching surrender",
      );

      // fund Y → re-submit the SAME tx → Y's event is created, X is NOT duplicated
      await fundUnderwriter(usd, backstop, uwY, 100n);
      await backstop.connect(signers[6]).underwrite(assetY, 100n);
      await backstop
        .connect(signers[0])
        .submitDeficitProof(
          CHAIN_KEY,
          proof.txHeight,
          proof.txBytes,
          proof.merkleProof.root,
          proof.merkleProof.siblings,
          proof.continuityProof.lowerEndpointDigest,
          proof.continuityProof.roots,
        );
      expect(await backstop.eventCount()).to.equal(BigInt(before) + 2n); // exactly ONE more (Y)
      const evY = await backstop.coverageEvent(before + 1n);
      expect(evY.debtAsset).to.equal(assetY);
      expect(evY.amountCreated).to.equal(60n);
      expect(evY.coveredAmount).to.equal(60n); // full Y deficit once funded
      expect(await backstop.processedQueries(keyY)).to.equal(true); // now consumed
      const evXafter = await backstop.coverageEvent(before);
      expect(evXafter.amountCreated).to.equal(140n);
      expect(evXafter.coveredAmount).to.equal(100n); // X untouched by the re-submit
    });
  });

  describe("hardening: §F3 epoch-roll guard (#4)", () => {
    it("#4: deregisterMarket reverts with open coverage or capacity; passes when fully settled", async () => {
      const uw = await underwriter.getAddress();
      await fundUnderwriter(usd, backstop, uw, 100_000n * ONE);
      await backstop.connect(underwriter).underwrite(SEPOLIA_USDC, 100_000n * ONE);

      // capacity present, no open coverage → block (withdraw underwriting first)
      await expect(backstop.connect(owner).deregisterMarket(SEPOLIA_USDC)).to.be.revertedWith(
        "Backstop: capacity present; withdraw underwriting first",
      );

      // open coverage (committed/reserve > 0) → block even while capacity exists
      const eventId = await setupEvent(1_000n);
      const ev = await backstop.coverageEvent(eventId);
      expect(ev.coveredAmount).to.equal(1_000n);
      await expect(backstop.connect(owner).deregisterMarket(SEPOLIA_USDC)).to.be.revertedWith(
        "Backstop: open coverage; finalize first",
      );

      // settle: finalize (no surrenders → full release), withdraw ALL capacity
      await mineBlocks(Number(ev.expiryBlock) + 1 - (await ethers.provider.getBlockNumber()));
      await backstop.finalizeEvent(eventId);
      await backstop.connect(underwriter).withdrawUnderwriting(SEPOLIA_USDC, 100_000n * ONE + 100_000n * ONE);

      // fully settled → deregister passes and the epoch can roll
      await expect(backstop.connect(owner).deregisterMarket(SEPOLIA_USDC))
        .to.emit(backstop, "MarketDeregistered")
        .withArgs(SEPOLIA_USDC);
      const m = await backstop.getMarket(SEPOLIA_USDC);
      expect(m.registered).to.equal(false);
      expect(m.capacity).to.equal(0n);
    });
  });

  describe("hardening: §F1 domain-separated replay key (#7)", () => {
    it("#7: replay keys are domain-separated by chainKey — the same nullifier on another chain is not poisoned", async () => {
      const eventId = await setupEvent(1_000n);
      const a = await depositorA.getAddress();
      const proof = await surrenderProof({ eventId, owner: a, principal: 500n, payoutAddr: a });
      await claimSurrenderFor(depositorA, eventId, proof); // registered under chainKey=1

      const nullifier = keccak256(toUtf8Bytes("nullifier-0"));
      const coder = AbiCoder.defaultAbiCoder();
      const sKey1 = keccak256(coder.encode(["uint64", "bytes32"], [BigInt(CHAIN_KEY), nullifier]));
      const sKey2 = keccak256(coder.encode(["uint64", "bytes32"], [BigInt(CHAIN_KEY + 1), nullifier]));
      expect(sKey1).to.not.equal(sKey2); // the stored keys differ per chain
      expect(await backstop.processedSurrenders(sKey1)).to.equal(true); // this chain consumed it
      expect(await backstop.processedSurrenders(sKey2)).to.equal(false); // a different chain may still use it
    });
  });
});
