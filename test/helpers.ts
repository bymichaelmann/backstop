/**
 * Shared test setup: deploys the stack on the local Hardhat network and injects the
 * MockVerifier at the real precompile address (0x…0FD2) via `hardhat_setCode`, so every
 * contract call to the verifier goes through the exact address it would use on CC3.
 *
 * The canonical EvmV1Decoder library is deployed and LINKED into Backstop (DELEGATECALL),
 * mirroring how CC3's pre-deployed decoder at 0x731c…F9f is used in production.
 */
import { ethers, network } from "hardhat";
import { getAddress } from "ethers";

import {
  Backstop__factory,
  MockUSD__factory,
  MockUSD,
  Backstop,
  MockVerifier,
  MockVerifier__factory,
} from "../typechain-types";

export const VERIFIER_ADDRESS = "0x0000000000000000000000000000000000000FD2";
export const CHAIN_KEY = 1;
/** The real Aave V3 Sepolia pool (from the spike fixture) — reused as the demo source pool. */
export const AAVE_SEPOLIA_POOL = getAddress("0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951");
/** Real Sepolia USDC (the debt asset in the spike liquidation fixture). */
export const SEPOLIA_USDC = getAddress("0x94a9d9ac8a22534e3faca9f4e7f2e2cf85d5e4c8");

export interface DeployedStack {
  mockVerifier: MockVerifier;
  usd: MockUSD;
  backstop: Backstop;
  owner: string;
  deployer: string;
}

/**
 * Deploy MockUSD + EvmV1Decoder, inject MockVerifier at 0xFD2, deploy Backstop (with the
 * decoder linked) wired to the precompile address, and register the demo market (USDC on
 * chain key 1, Aave Sepolia pool).
 */
export async function deployStack(registerMarket = true): Promise<DeployedStack> {
  const [deployer] = await ethers.getSigners();

  // 1. MockVerifier injected at the precompile address — Backstop talks to 0xFD2 for real.
  const mockVerifierDeployed = await new MockVerifier__factory(deployer).deploy();
  await mockVerifierDeployed.waitForDeployment();
  await network.provider.send("hardhat_setCode", [
    VERIFIER_ADDRESS,
    await ethers.provider.getCode(await mockVerifierDeployed.getAddress()),
  ]);
  // The 0xFD2 copy is what tests drive directly (storage is empty after setCode).
  const mockVerifierAtPrecompile = MockVerifier__factory.connect(VERIFIER_ADDRESS, deployer);
  await mockVerifierAtPrecompile.setOwner(deployer.address);

  // 2. EvmV1Decoder library (canonical, from @gluwa/usc-contracts).
  const decoderFactory = await ethers.getContractFactory(
    "@gluwa/usc-contracts/contracts/decoding/EvmV1Decoder.sol:EvmV1Decoder",
  );
  const decoder = await decoderFactory.deploy();
  await decoder.waitForDeployment();

  // 3. Pool token + Backstop (library linked).
  const usd = await new MockUSD__factory(deployer).deploy();
  await usd.waitForDeployment();

  const backstop = await new Backstop__factory(
    { "@gluwa/usc-contracts/contracts/decoding/EvmV1Decoder.sol:EvmV1Decoder": await decoder.getAddress() },
    deployer,
  ).deploy(await usd.getAddress());
  await backstop.waitForDeployment();

  if (registerMarket) {
    await backstop.setSourcePool(CHAIN_KEY, AAVE_SEPOLIA_POOL);
    await backstop.registerMarket(SEPOLIA_USDC, CHAIN_KEY, AAVE_SEPOLIA_POOL);
  }

  return {
    mockVerifier: mockVerifierAtPrecompile,
    usd,
    backstop,
    owner: deployer.address,
    deployer: deployer.address,
  };
}

/** Mint + approve pool token so an address can underwrite. */
export async function fundUnderwriter(
  usd: MockUSD,
  backstop: Backstop,
  who: string,
  amount: bigint,
): Promise<void> {
  const signer = await ethers.getSigner(who);
  await usd.mint(who, amount);
  await usd.connect(signer).approve(await backstop.getAddress(), amount);
}

/** Mine `n` blocks on the local chain (deterministic premium accrual tests). */
export async function mineBlocks(n: number): Promise<void> {
  if (n <= 0) return;
  await network.provider.send("hardhat_mine", ["0x" + n.toString(16)]);
}
