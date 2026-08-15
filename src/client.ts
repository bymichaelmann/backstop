/**
 * BackstopClient — the typed client for the Backstop insurance product.
 *
 * Wraps the official Gluwa USC SDK (proof builder + ChainInfo precompile provider), the
 * deployed Backstop contract (TypeChain), and the offline EvmV1 decode mirror. All reads are
 * real on-chain data; state-changing calls require a funded signer.
 */
import { JsonRpcProvider, Wallet, getAddress, getBytes, hexlify } from "ethers";
import {
  proofProvider,
  chainInfo as chainInfoModule,
} from "@gluwa/usc-sdk";

import {
  Backstop,
  Backstop__factory,
  InsuredVault,
  InsuredVault__factory,
  MockUSD,
  MockUSD__factory,
} from "../typechain-types";

import { BackstopConfig, VERIFIER_ADDRESS, CHAIN_INFO_ADDRESS, DECODER_ADDRESS, loadConfig } from "./config";
import { AttestcoinProof, CoverageEventView, DeficitCreatedEvent, LiquidationCallEvent, MarketView, SupplyEvent } from "./types";
import {
  decodeDeficitCreated,
  decodeEvmTransaction,
  decodeLiquidationCall,
  decodePositionSurrendered,
  decodeSupply,
  getLogsByEventSignature,
  DEFICIT_CREATED_SIG,
  LIQUIDATION_CALL_SIG,
  POSITION_SURRENDERED_SIG,
  SUPPLY_SIG,
  DecodedEvmTransaction,
} from "./evm-v1";

const { ProofBuilder } = proofProvider.service;
const { PrecompileChainInfoProvider } = chainInfoModule;

export interface ClientDeps {
  sepolia?: JsonRpcProvider;
  cc3?: JsonRpcProvider;
  proofBuilder?: InstanceType<typeof ProofBuilder>;
  chainInfo?: InstanceType<typeof PrecompileChainInfoProvider>;
}

export class BackstopClient {
  readonly config: BackstopConfig;
  readonly sepolia: JsonRpcProvider;
  readonly cc3: JsonRpcProvider;
  readonly proofBuilder: InstanceType<typeof ProofBuilder>;
  readonly chainInfo: InstanceType<typeof PrecompileChainInfoProvider>;
  readonly signer?: Wallet;

  constructor(cfg?: BackstopConfig, deps: ClientDeps = {}) {
    this.config = cfg ?? loadConfig();
    this.sepolia = deps.sepolia ?? new JsonRpcProvider(this.config.sepoliaRpc);
    this.cc3 = deps.cc3 ?? new JsonRpcProvider(this.config.cc3Rpc);
    this.proofBuilder = deps.proofBuilder ?? new ProofBuilder(this.config.chainKey, this.config.proverUrl);
    this.chainInfo = deps.chainInfo ?? new PrecompileChainInfoProvider(this.cc3, CHAIN_INFO_ADDRESS);
    if (this.config.privateKey) {
      this.signer = new Wallet(this.config.privateKey, this.cc3);
    }
  }

  // ====================================================================== source chain (Sepolia)

  async latestSepoliaBlock(): Promise<number> {
    return this.sepolia.getBlockNumber();
  }

  /** Fetch and decode DeficitCreated events from the source pool. */
  async queryDeficitCreated(fromBlock: number, toBlock: number): Promise<DeficitCreatedEvent[]> {
    const logs = await this.sepolia.getLogs({
      address: this.config.sourcePool,
      topics: [DEFICIT_CREATED_SIG],
      fromBlock,
      toBlock,
    });
    return logs.map((l) => {
      const log = { address: l.address, topics: [...l.topics], data: l.data };
      const d = decodeDeficitCreated(log);
      return { txHash: l.transactionHash, blockNumber: l.blockNumber, log, ...d };
    });
  }

  /** Fetch and decode LiquidationCall events from the source pool (read-only monitoring). */
  async queryLiquidationCalls(fromBlock: number, toBlock: number): Promise<LiquidationCallEvent[]> {
    const logs = await this.sepolia.getLogs({
      address: this.config.sourcePool,
      topics: [LIQUIDATION_CALL_SIG],
      fromBlock,
      toBlock,
    });
    return logs.map((l) => {
      const log = { address: l.address, topics: [...l.topics], data: l.data };
      return { txHash: l.transactionHash, blockNumber: l.blockNumber, log, ...decodeLiquidationCall(log) };
    });
  }

  /** Fetch and decode Supply events from the source pool. */
  async querySupply(fromBlock: number, toBlock: number): Promise<SupplyEvent[]> {
    const logs = await this.sepolia.getLogs({
      address: this.config.sourcePool,
      topics: [SUPPLY_SIG],
      fromBlock,
      toBlock,
    });
    return logs.map((l) => {
      const log = { address: l.address, topics: [...l.topics], data: l.data };
      return { txHash: l.transactionHash, blockNumber: l.blockNumber, log, ...decodeSupply(log) };
    });
  }

  // ====================================================================== proofs

  /** Wait until the source chain block is attested and served by the proof builder. */
  async waitUntilHeightAttested(height: number, pollIntervalMs = 15_000, timeoutMs = 900_000): Promise<void> {
    await this.proofBuilder.waitUntilHeightAttested(this.config.chainKey, height, pollIntervalMs, timeoutMs);
  }

  /** Fetch the Attestcoin proof for a source-chain transaction. */
  async getProof(txHash: string): Promise<AttestcoinProof> {
    const res = await this.proofBuilder.getProof(txHash);
    if (!res.success || !res.data) {
      throw new Error(`Proof builder failed for ${txHash}: ${res.error}`);
    }
    return res.data as unknown as AttestcoinProof;
  }

  /** Offline EvmV1 decode of the proof's encoded transaction. */
  decodeTx(txBytes: string): DecodedEvmTransaction {
    return decodeEvmTransaction(txBytes);
  }

  /** Extract the DeficitCreated event from a proof (if present). */
  findDeficitCreated(proof: AttestcoinProof): ReturnType<typeof decodeDeficitCreated> | undefined {
    const decoded = decodeEvmTransaction(proof.txBytes);
    if (decoded.receipt.receiptStatus !== 1) return undefined;
    const logs = getLogsByEventSignature(decoded.receipt, DEFICIT_CREATED_SIG);
    for (const log of logs) {
      if (getAddress(log.address) === getAddress(this.config.sourcePool)) {
        return decodeDeficitCreated(log);
      }
    }
    return undefined;
  }

  /** Decode the LiquidationCall in a proof (used by the replay script / frontend). */
  findLiquidationCall(proof: AttestcoinProof): ReturnType<typeof decodeLiquidationCall> | undefined {
    const decoded = decodeEvmTransaction(proof.txBytes);
    const logs = getLogsByEventSignature(decoded.receipt, LIQUIDATION_CALL_SIG);
    if (logs.length === 0) return undefined;
    return decodeLiquidationCall(logs[0]);
  }

  // ====================================================================== CC3 contract

  backstop(): Backstop {
    if (!this.config.backstopAddress) {
      throw new Error("BACKSTOP_ADDRESS not configured — run `npm run deploy` first");
    }
    return Backstop__factory.connect(this.config.backstopAddress, this.signer ?? this.cc3);
  }

  poolToken(): MockUSD {
    if (!this.config.poolToken) {
      throw new Error("POOL_TOKEN not configured — run `npm run deploy` first");
    }
    return MockUSD__factory.connect(this.config.poolToken, this.signer ?? this.cc3);
  }

  async poolBalance(): Promise<bigint> {
    const token = this.poolToken();
    return token.balanceOf(this.config.backstopAddress);
  }

  async market(): Promise<MarketView> {
    const m = await this.backstop().getMarket(this.config.debtAsset);
    return {
      registered: m.registered,
      chainKey: m.chainKey,
      sourcePool: m.sourcePool,
      vault: m.vault,
      policyId: m.policyId,
      capacity: m.capacity,
      committed: m.committed,
      losses: m.losses,
      reserve: m.reserve,
    };
  }

  async coverageEvent(id: number): Promise<CoverageEventView> {
    const ev = await this.backstop().coverageEvent(id);
    return {
      chainKey: ev.chainKey,
      height: ev.height,
      txIndex: ev.txIndex,
      debtAsset: ev.debtAsset,
      deficitUser: ev.deficitUser,
      amountCreated: ev.amountCreated,
      coveredAmount: ev.coveredAmount,
      claimedAmount: ev.claimedAmount,
      totalSurrendered: ev.totalSurrendered,
      expiryBlock: ev.expiryBlock,
      finalized: ev.finalized,
    };
  }

  async eventCount(): Promise<number> {
    return Number(await this.backstop().eventCount());
  }

  // ====================================================================== state-changing (live only)

  private requireLive(): Wallet {
    if (!this.config.enableLive) {
      throw new Error("ENABLE_LIVE=1 and a funded PRIVATE_KEY are required for state-changing calls");
    }
    if (!this.signer) {
      throw new Error("PRIVATE_KEY not configured");
    }
    return this.signer;
  }

  /** Submit the proof of a DeficitCreated tx to the Backstop (anyone can do this). */
  async submitDeficitProof(proof: AttestcoinProof, gasLimit?: bigint): Promise<string> {
    const signer = this.requireLive();
    const contract = this.backstop();
    const tx = await contract
      .connect(signer)
      .submitDeficitProof(
        proof.chainKey,
        proof.headerNumber,
        proof.txBytes,
        proof.merkleProof.root,
        proof.merkleProof.siblings,
        proof.continuityProof.lowerEndpointDigest,
        proof.continuityProof.roots,
        gasLimit ? { gasLimit } : {},
      );
    return tx.hash;
  }

  /**
   * Register a surrendered receipt against a coverage event (second Attestcoin proof — the
   * proof of the `PositionSurrendered` tx on the source chain). Anyone may relay this; funds
   * always go to the owner-chosen `payoutAddr` embedded in the vault log.
   */
  async claimSurrender(eventId: number, proof: AttestcoinProof, gasLimit?: bigint): Promise<string> {
    const signer = this.requireLive();
    const contract = this.backstop();
    const tx = await contract
      .connect(signer)
      .claimSurrender(
        eventId,
        proof.chainKey,
        proof.headerNumber,
        proof.txBytes,
        proof.merkleProof.root,
        proof.merkleProof.siblings,
        proof.continuityProof.lowerEndpointDigest,
        proof.continuityProof.roots,
        gasLimit ? { gasLimit } : {},
      );
    return tx.hash;
  }

  /** Find and decode a PositionSurrendered log in a proof (if the emitter is the vault). */
  findPositionSurrendered(proof: AttestcoinProof): ReturnType<typeof decodePositionSurrendered> | undefined {
    const decoded = decodeEvmTransaction(proof.txBytes);
    if (decoded.receipt.receiptStatus !== 1) return undefined;
    const logs = getLogsByEventSignature(decoded.receipt, POSITION_SURRENDERED_SIG);
    if (logs.length === 0) return undefined;
    return decodePositionSurrendered(logs[0]);
  }

  /** Trigger the pro-rata distribution after the claim window. */
  async finalizeEvent(eventId: number): Promise<string> {
    const signer = this.requireLive();
    const tx = await this.backstop().connect(signer).finalizeEvent(eventId);
    return tx.hash;
  }

  // ====================================================================== helpers

  /** Format a proof for display (JSON-safe). */
  static formatProof(proof: AttestcoinProof): string {
    return JSON.stringify(
      {
        chainKey: proof.chainKey,
        headerNumber: proof.headerNumber,
        txIndex: proof.txIndex,
        txHash: proof.txHash,
        txBytesLength: (getBytes(proof.txBytes).length),
        merkleProof: { root: proof.merkleProof.root, siblings: proof.merkleProof.siblings.length },
        continuityProof: {
          lowerEndpointDigest: proof.continuityProof.lowerEndpointDigest,
          roots: proof.continuityProof.roots.length,
        },
      },
      null,
      2,
    );
  }
}

/**
 * VaultClient — thin typed client for the InsuredVault on the SOURCE chain (Sepolia).
 * deposit/withdraw/surrender are real state-changing calls and need a funded Sepolia signer
 * (the funded test wallet is funded on both chains; see .env.example).
 */
export class VaultClient {
  readonly provider: JsonRpcProvider;
  readonly vaultAddress: string;
  readonly signer?: Wallet;

  constructor(provider: JsonRpcProvider, vaultAddress: string, privateKey?: string) {
    this.provider = provider;
    this.vaultAddress = vaultAddress;
    if (privateKey) this.signer = new Wallet(privateKey, provider);
  }

  vault(): InsuredVault {
    return InsuredVault__factory.connect(this.vaultAddress, this.signer ?? this.provider);
  }

  /** Deposit `amount` (6-dec asset units) through the vault → minted receipt id. */
  async deposit(amount: bigint): Promise<{ receiptId: number; txHash: string }> {
    if (!this.signer) throw new Error("VaultClient: no Sepolia signer");
    const tx = await this.vault().connect(this.signer).deposit(amount);
    const rc = await tx.wait();
    if (!rc) throw new Error("VaultClient: deposit failed");
    const ev = rc.logs.find((l: any) => l.fragment?.name === "PositionOpened") as any;
    const receiptId = ev ? Number(ev.args[0]) : Number(await this.vault().nextReceiptId()) - 1;
    return { receiptId, txHash: tx.hash };
  }

  /** Withdraw the principal of a live receipt (consumes it; the position is no longer claimable). */
  async withdraw(receiptId: number): Promise<string> {
    if (!this.signer) throw new Error("VaultClient: no Sepolia signer");
    const tx = await this.vault().connect(this.signer).withdraw(receiptId);
    await tx.wait();
    return tx.hash;
  }

  /**
   * BURN a live receipt and emit PositionSurrendered — the claim capability Backstop pays
   * against. `deficitBlock`/`deficitTxIndex` must name the exact deficit (the client resolves
   * them from the verified DeficitCreated event). `payoutAddr` is the CC3 address that will
   * receive the payout and is fixed at surrender (anti-front-run).
   */
  async surrender(
    receiptId: number,
    deficitBlock: number,
    deficitTxIndex: number,
    payoutAddr: string,
  ): Promise<string> {
    if (!this.signer) throw new Error("VaultClient: no Sepolia signer");
    const tx = await this.vault()
      .connect(this.signer)
      .surrender(receiptId, deficitBlock, deficitTxIndex, payoutAddr);
    await tx.wait();
    return tx.hash;
  }

  async receipt(receiptId: number) {
    return this.vault().receipts(receiptId);
  }
}

export { VERIFIER_ADDRESS, CHAIN_INFO_ADDRESS, DECODER_ADDRESS };
export { hexlify };

export type { InsuredVault };
