/**
 * Environment-driven configuration for the Backstop client and scripts.
 *
 * Everything has a sensible CC3-testnet default; live operations (deploy, verifyAndEmit,
 * demo) additionally require `ENABLE_LIVE=1` and funded keys in `.env` — see
 * `docs/testnet-deployment.md`.
 */
import * as dotenv from "dotenv";
import { getAddress } from "ethers";

dotenv.config();

export const CHAIN_KEY_ETHEREUM_SEPOLIA = 1;

export const VERIFIER_ADDRESS = "0x0000000000000000000000000000000000000FD2";
export const CHAIN_INFO_ADDRESS = "0x0000000000000000000000000000000000000FD3";
export const DECODER_ADDRESS = "0x731c345d79Fb8BbDC541f9DF3b6317585F849F9f";
/** The real Aave V3 Sepolia pool (verified in the spike). */
export const AAVE_V3_SEPOLIA_POOL = getAddress("0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951");
/** Real Sepolia USDC — the debt asset of the spike liquidation fixture. */
export const SEPOLIA_USDC = getAddress("0x94a9d9ac8a22534e3faca9f4e7f2e2cf85d5e4c8");
/** The real Sepolia liquidation tx proven by the spike (fixture + docs). */
export const REAL_LIQUIDATION_TX =
  "0xf62ad3115eb3dd89e28813ac59a9d1cc850048a9c064e79b2d6ae8f83eae10cb";

export interface BackstopConfig {
  /** Creditcoin CC3 testnet RPC. */
  cc3Rpc: string;
  /** CC3 testnet chain id (queried at runtime; config default 102031). */
  cc3ChainId: number;
  /** Attestcoin proof builder service URL. */
  proverUrl: string;
  /** Ethereum Sepolia RPC (the source chain). */
  sepoliaRpc: string;
  /** Attestcoin chain key of the source chain (1 = Ethereum Sepolia). */
  chainKey: number;
  /** Source Aave pool the Backstop listens to. */
  sourcePool: string;
  /** The insured debt asset (market key). */
  debtAsset: string;
  /** Deployed Backstop address on CC3 (set after `npm run deploy`). */
  backstopAddress: string;
  /** Pool token address on CC3. */
  poolToken: string;
  /** Signer private key — never required for read-only/eth_call flows. */
  privateKey?: string;
  /** Set to "1" to allow state-changing / live flows. */
  enableLive: boolean;
  /** Blocks per year used for premium math (12s blocks). */
  blocksPerYear: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BackstopConfig {
  return {
    cc3Rpc: env.CC3_RPC ?? "https://rpc.cc3-testnet.creditcoin.network",
    cc3ChainId: Number(env.CC3_CHAIN_ID ?? 102031),
    proverUrl: env.PROVER_URL ?? "https://prover.cc3-testnet.creditcoin.network",
    sepoliaRpc: env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com",
    chainKey: Number(env.CHAIN_KEY ?? CHAIN_KEY_ETHEREUM_SEPOLIA),
    sourcePool: env.SOURCE_POOL ? getAddress(env.SOURCE_POOL) : AAVE_V3_SEPOLIA_POOL,
    debtAsset: env.DEBT_ASSET ? getAddress(env.DEBT_ASSET) : SEPOLIA_USDC,
    backstopAddress: env.BACKSTOP_ADDRESS ?? "",
    poolToken: env.POOL_TOKEN ?? "",
    privateKey: env.PRIVATE_KEY || undefined,
    enableLive: env.ENABLE_LIVE === "1",
    blocksPerYear: Number(env.BLOCKS_PER_YEAR ?? 2_102_400),
  };
}
