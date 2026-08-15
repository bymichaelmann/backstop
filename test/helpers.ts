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
  MockAavePool__factory,
  MockAToken__factory,
  MockAavePool,
  MockAToken,
  InsuredVault__factory,
  InsuredVault,
} from "../typechain-types";
import { AbiCoder, keccak256 } from "ethers";

const coder = AbiCoder.defaultAbiCoder();

export const VERIFIER_ADDRESS = "0x0000000000000000000000000000000000000FD2";
export const CHAIN_KEY = 1;
/** The PROJECT-DEPLOYED Aave V3 Sepolia pool (from the live run) — reused as the demo source pool. */
export const AAVE_SEPOLIA_POOL = getAddress("0x5AD28d41589Eb7843D738Ef3b1c52A701F7A63C0");
/** Mock USDC (6 dec) — the debt asset of the project market. */
export const SEPOLIA_USDC = getAddress("0x98Fcde5E98980Fdf3877E699a12925e7f14B9032");

/** The canonical policyId binding a vault to its market (mirror of src/config.ts). */
export function policyIdOf(chainKey: number, sourcePool: string, debtAsset: string): string {
  return keccak256(coder.encode(["uint64", "address", "address"], [BigInt(chainKey), sourcePool, debtAsset]));
}

export const POLICY_ID = policyIdOf(CHAIN_KEY, AAVE_SEPOLIA_POOL, SEPOLIA_USDC);

export interface DeployedStack {
  mockVerifier: MockVerifier;
  usd: MockUSD;
  backstop: Backstop;
  aavePool: MockAavePool;
  aToken: MockAToken;
  vault: InsuredVault;
  owner: string;
  deployer: string;
}

/**
 * Deploy MockUSD + EvmV1Decoder + MockAavePool/MockAToken + InsuredVault, inject MockVerifier
 * at 0xFD2, deploy Backstop (with the decoder linked) wired to the precompile address, and
 * register the demo market (USDC on chain key 1, Aave Sepolia pool, vault, policyId).
 */
export async function deployStack(registerMarket = true, poolTokenAddress?: string): Promise<DeployedStack> {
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

  // 3. Pool token + mock Aave market + InsuredVault. `poolTokenAddress` overrides the pool
  // token with a pre-deployed contract (e.g. the reentrancy mock) while keeping the same ABI.
  const usd = poolTokenAddress
    ? MockUSD__factory.connect(poolTokenAddress, deployer)
    : await new MockUSD__factory(deployer).deploy();
  if (!poolTokenAddress) await usd.waitForDeployment();

  const aavePool = await new MockAavePool__factory(deployer).deploy(await usd.getAddress());
  await aavePool.waitForDeployment();
  const aToken = MockAToken__factory.connect(await aavePool.aToken(), deployer);

  const vault = await new InsuredVault__factory(deployer).deploy(
    await aavePool.getAddress(),
    await usd.getAddress(),
    await aToken.getAddress(),
    POLICY_ID,
    0, // eligibilityDelayBlocks — demo value
  );
  await vault.waitForDeployment();
  await aavePool.setVault(await vault.getAddress());

  // 4. Backstop (library linked).
  const backstop = await new Backstop__factory(
    { "@gluwa/usc-contracts/contracts/decoding/EvmV1Decoder.sol:EvmV1Decoder": await decoder.getAddress() },
    deployer,
  ).deploy(await usd.getAddress());
  await backstop.waitForDeployment();

  if (registerMarket) {
    await backstop.setSourcePool(CHAIN_KEY, AAVE_SEPOLIA_POOL);
    await backstop.registerMarket(SEPOLIA_USDC, CHAIN_KEY, AAVE_SEPOLIA_POOL, await vault.getAddress(), POLICY_ID);
  }

  return {
    mockVerifier: mockVerifierAtPrecompile,
    usd,
    backstop,
    aavePool,
    aToken,
    vault,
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

/** Mint + approve the vault's insured asset so an address can deposit through the vault. */
export async function fundVaultDepositor(
  usd: MockUSD,
  vault: InsuredVault,
  who: string,
  amount: bigint,
): Promise<void> {
  const signer = await ethers.getSigner(who);
  await usd.mint(who, amount);
  await usd.connect(signer).approve(await vault.getAddress(), amount);
}

/** Mine `n` blocks on the local chain (deterministic premium accrual tests). */
export async function mineBlocks(n: number): Promise<void> {
  if (n <= 0) return;
  await network.provider.send("hardhat_mine", ["0x" + n.toString(16)]);
}
