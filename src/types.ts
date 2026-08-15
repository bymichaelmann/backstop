/**
 * Shared types for the Backstop client and scripts.
 */
import type { LogFixture } from "./evm-v1";

/** The normalized shape of an Attestcoin proof (as served by the CC3 proof builder). */
export interface AttestcoinProof {
  chainKey: number;
  headerNumber: number;
  txIndex: number;
  txHash: string;
  txBytes: string;
  merkleProof: {
    root: string;
    siblings: { hash: string; isLeft: boolean }[];
  };
  continuityProof: {
    lowerEndpointDigest: string;
    roots: string[];
  };
  cached: boolean;
  generatedAt: Date;
}

/** A decoded Aave `DeficitCreated` event (from a proven receipt log). */
export interface DeficitCreatedEvent {
  txHash: string;
  blockNumber: number;
  log: LogFixture;
  user: string;
  debtAsset: string;
  amountCreated: bigint;
}

/** A decoded Aave `Supply` event. */
export interface SupplyEvent {
  txHash: string;
  blockNumber: number;
  log: LogFixture;
  reserve: string;
  user: string;
  onBehalfOf: string;
  referralCode: number;
  amount: bigint;
}

/** A decoded Aave `LiquidationCall` event. */
export interface LiquidationCallEvent {
  txHash: string;
  blockNumber: number;
  log: LogFixture;
  collateralAsset: string;
  debtAsset: string;
  user: string;
  debtToCover: bigint;
  liquidatedCollateralAmount: bigint;
  liquidator: string;
  receiveAToken: boolean;
}

/** A decoded InsuredVault `PositionSurrendered` event (the claim capability). */
export interface PositionSurrenderedEvent {
  txHash: string;
  blockNumber: number;
  log: LogFixture;
  nullifier: string;
  policyId: string;
  deficitBlock: bigint;
  deficitTxIndex: bigint;
  owner: string;
  principal: bigint;
  eligibleBlock: bigint;
  payoutAddr: string;
}

/** On-chain market view (mirrors Backstop.getMarket). */
export interface MarketView {
  registered: boolean;
  chainKey: bigint;
  sourcePool: string;
  vault: string;
  policyId: string;
  capacity: bigint;
  committed: bigint;
  losses: bigint;
  reserve: bigint;
}

/** On-chain coverage event view (mirrors Backstop.coverageEvent). */
export interface CoverageEventView {
  chainKey: bigint;
  height: bigint;
  txIndex: bigint;
  debtAsset: string;
  deficitUser: string;
  amountCreated: bigint;
  coveredAmount: bigint;
  claimedAmount: bigint;
  totalSurrendered: bigint;
  expiryBlock: bigint;
  finalized: boolean;
}

/** On-chain underwriter view (mirrors Backstop.getUnderwriter). */
export interface UnderwriterView {
  principal: bigint;
}
