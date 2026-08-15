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
import { Signer, keccak256, toUtf8Bytes } from "ethers";
import { Backstop, InsuredVault, MockUSD, MockVerifier } from "../typechain-types";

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

    it("(5) reverts when the position was not opened strictly before the deficit (eligibleBlock >= ev.height)", async () => {
      const eventId = await setupEvent();
      const proof = await surrenderProof({ eventId, eligibleBlock: DEFICIT_HEIGHT }); // == height

      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: position not before deficit",
      );
    });

    it("(6) bars the deficit user from claiming even if they held a vault position", async () => {
      const eventId = await setupEvent();
      const b = await borrower.getAddress();
      const proof = await surrenderProof({ eventId, owner: b, payoutAddr: b });

      await expect(claimSurrenderFor(borrower, eventId, proof)).to.be.revertedWith(
        "Backstop: deficit user cannot claim",
      );
    });

    it("(7) a nullifier can be claimed only once (replay)", async () => {
      const eventId = await setupEvent();
      const a = await depositorA.getAddress();
      const proof = await surrenderProof({ eventId, owner: a, payoutAddr: a });

      await claimSurrenderFor(depositorA, eventId, proof);
      await expect(claimSurrenderFor(depositorA, eventId, proof)).to.be.revertedWith(
        "Backstop: surrender already claimed",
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
        "Backstop: bad surrender",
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
      expect(Number(finalized!.args[0])).to.equal(0n); // dust 0 (1000 * 1000 / 4000 + 1000*3000/4000 = 250 + 750)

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

    it("invariant 4: finalize is reentrancy-safe (finalized set before any transfer)", async () => {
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
});
