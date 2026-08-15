/**
 * Shared decoding for the UI. Everything displayed is decoded from REAL on-chain data or the
 * REAL proof fixture — nothing is fabricated.
 */
import { JsonRpcProvider, Contract, getAddress } from "ethers";
import {
  DEFICIT_CREATED_SIG,
  LIQUIDATION_CALL_SIG,
  SUPPLY_SIG, // MONITORING-ONLY — NOT an eligibility path. Claims are by surrender (Approach I).
  decodeLiquidationCall,
  decodeDeficitCreated,
  decodeSupply, // MONITORING-ONLY — NOT an eligibility path. Claims are by surrender (Approach I).
  decodeEvmTransaction,
  getLogsByEventSignature,
  computeRootFromProof,
  computeTxIndexFromProof,
} from "../../src/evm-v1";
import { cfg } from "./config";

export type RealProof = {
  chainKey: number;
  headerNumber: number;
  txIndex: number;
  txHash: string;
  txBytes: string;
  merkleProof: { root: string; siblings: { hash: string; isLeft: boolean }[] };
  continuityProof: { lowerEndpointDigest: string; roots: string[] };
};

const POOL_ABI = [
  "function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)",
  "function getReserveData(address) view returns (tuple(uint256,uint128,uint128,uint128,uint128,uint128,uint40,uint16,address,address,address,address,uint128))",
];
const BACKSTOP_ABI = [
  "function getMarket(address) view returns (tuple(bool,uint64,address,address,bytes32,uint256,uint256,uint256,uint256))",
  "function coverageEvent(uint256) view returns (tuple(uint64,uint64,uint64,address,address,uint256,uint256,uint256,uint256,uint256,bool))",
  "function eventCount() view returns (uint256)",
  "function DEFICIT_CREATED_SIG() view returns (bytes32)",
];
const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];

export interface SepoliaSnapshot {
  ok: boolean;
  chainId?: number;
  block?: number;
  pool?: string;
  liquidations: { tx: string; block: number; decoded: ReturnType<typeof decodeLiquidationCall> }[];
  deficits: { tx: string; block: number; decoded: ReturnType<typeof decodeDeficitCreated> }[];
  supplies: { tx: string; block: number; decoded: ReturnType<typeof decodeSupply> }[];
  error?: string;
}

export interface BackstopSnapshot {
  ok: boolean;
  chainId?: number;
  block?: number;
  backstop?: string;
  poolBalance?: bigint;
  capacity?: bigint;
  committed?: bigint;
  losses?: bigint;
  reserve?: bigint;
  events: { id: number; covered: bigint; claimed: bigint; totalSurrendered: bigint; height: bigint; finalized: boolean }[];
  error?: string;
}

/** Read-only snapshot of the Aave market on Sepolia. */
export async function sepoliaSnapshot(): Promise<SepoliaSnapshot> {
  try {
    const provider = new JsonRpcProvider(cfg.sepoliaRpc);
    const net = await provider.getNetwork();
    const block = await provider.getBlockNumber();
    const pool = new Contract(cfg.sourcePool, POOL_ABI, provider);
    const to = block;
    const from = Math.max(0, block - 2000);
    const [liqLogs, defLogs, supLogs] = await Promise.all([
      provider.getLogs({ address: cfg.sourcePool, topics: [LIQUIDATION_CALL_SIG], fromBlock: from, toBlock: to }),
      provider.getLogs({ address: cfg.sourcePool, topics: [DEFICIT_CREATED_SIG], fromBlock: from, toBlock: to }),
      provider.getLogs({ address: cfg.sourcePool, topics: [SUPPLY_SIG], fromBlock: from, toBlock: to }),
    ]);
    void pool;
    return {
      ok: true,
      chainId: Number(net.chainId),
      block,
      pool: getAddress(cfg.sourcePool),
      liquidations: liqLogs.slice(-5).map((l) => ({
        tx: l.transactionHash,
        block: l.blockNumber,
        decoded: decodeLiquidationCall({ address: l.address, topics: [...l.topics], data: l.data }),
      })),
      deficits: defLogs.slice(-5).map((l) => ({
        tx: l.transactionHash,
        block: l.blockNumber,
        decoded: decodeDeficitCreated({ address: l.address, topics: [...l.topics], data: l.data }),
      })),
      supplies: supLogs.slice(-3).map((l) => ({
        tx: l.transactionHash,
        block: l.blockNumber,
        decoded: decodeSupply({ address: l.address, topics: [...l.topics], data: l.data }),
      })),
    };
  } catch (e) {
    return { ok: false, liquidations: [], deficits: [], supplies: [], error: (e as Error).message };
  }
}

/** Read-only snapshot of the Backstop policy on CC3. */
export async function backstopSnapshot(): Promise<BackstopSnapshot> {
  if (!cfg.backstopAddress) {
    return {
      ok: false,
      events: [],
      error: "BACKSTOP_ADDRESS not set — deploy first (npm run deploy) and set VITE_BACKSTOP_ADDRESS.",
    };
  }
  try {
    const provider = new JsonRpcProvider(cfg.cc3Rpc);
    const net = await provider.getNetwork();
    const block = await provider.getBlockNumber();
    const bs = new Contract(cfg.backstopAddress, BACKSTOP_ABI, provider);
    const debtAsset = getAddress(cfg.debtAsset);
    const [m, count] = await Promise.all([bs.getMarket(debtAsset), bs.eventCount()]);
    const events = [];
    for (let i = 0; i < Number(count); i++) {
      const ev = await bs.coverageEvent(i);
      events.push({
        id: i,
        covered: ev[6],
        claimed: ev[7],
        totalSurrendered: ev[8],
        height: ev[1],
        finalized: ev[10],
      });
    }
    let poolBalance = 0n;
    if (cfg.poolToken) {
      const token = new Contract(cfg.poolToken, ERC20_ABI, provider);
      poolBalance = await token.balanceOf(cfg.backstopAddress);
    }
    return {
      ok: true,
      chainId: Number(net.chainId),
      block,
      backstop: getAddress(cfg.backstopAddress),
      poolBalance,
      capacity: m[5],
      committed: m[6],
      losses: m[7],
      reserve: m[8],
      events,
    };
  } catch (e) {
    return {
      ok: false,
      events: [],
      error: (e as Error).message,
    };
  }
}

/** Decode the REAL proof fixture (shown when the live flow is off). */
export function decodeRealProof(p: RealProof) {
  const decoded = decodeEvmTransaction(p.txBytes);
  const liqLogs = getLogsByEventSignature(decoded.receipt, LIQUIDATION_CALL_SIG);
  const liq = liqLogs.length > 0 ? decodeLiquidationCall(liqLogs[0]) : undefined;
  return {
    txType: decoded.txType,
    receiptStatus: decoded.receipt.receiptStatus,
    logCount: decoded.receipt.receiptLogs.length,
    computedRoot: computeRootFromProof(p.txBytes, p.merkleProof.siblings),
    rootOk: computeRootFromProof(p.txBytes, p.merkleProof.siblings) === p.merkleProof.root,
    txIndex: computeTxIndexFromProof(p.merkleProof.siblings),
    liq,
  };
}
