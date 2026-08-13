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
  MockUSD,
  MockUSD__factory,
} from "../typechain-types";

import { BackstopConfig, VERIFIER_ADDRESS, CHAIN_INFO_ADDRESS, DECODER_ADDRESS, loadConfig } from "./config";
import { AttestcoinProof, CoverageEventView, DeficitCreatedEvent, LiquidationCallEvent, MarketView, SupplyEvent } from "./types";
import {
  decodeDeficitCreated,
  decodeEvmTransaction,
  decodeLiquidationCall,
  decodeSupply,
  getLogsByEventSignature,
  DEFICIT_CREATED_SIG,
  LIQUIDATION_CALL_SIG,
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
      totalProvenSupply: ev.totalProvenSupply,
      expiryBlock: ev.expiryBlock,
      finalized: ev.finalized,
    };
  }

  async eventCount(): Promise<number> {
    return Number(await this.backstop().eventCount());
  }

  async claimableSupply(eventId: number, claimant: string): Promise<bigint> {
    return this.backstop().claimantSupplyOf(eventId, claimant);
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

  /** Register a claimant's proof-of-supply for a coverage event. */
  async claim(eventId: number, proof: AttestcoinProof, gasLimit?: bigint): Promise<string> {
    const signer = this.requireLive();
    const contract = this.backstop();
    const tx = await contract
      .connect(signer)
      .claim(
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

export { VERIFIER_ADDRESS, CHAIN_INFO_ADDRESS, DECODER_ADDRESS };
export { hexlify };
