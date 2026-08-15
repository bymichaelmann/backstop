/**
 * Deploy the InsuredVault on the SOURCE chain (Ethereum Sepolia).
 *
 * The vault is the custody + receipt layer of the Attested Surrender Receipts model: it
 * supplies the insured asset to Aave (custodying the aTokens) and mints non-transferable
 * receipts. It MUST be deployed BEFORE the Backstop on CC3 (registerMarket needs the vault
 * address). The policyId is computed as keccak256(abi.encode(chainKey, sourcePool, debtAsset))
 * — NO vault address inside, so both sides can agree without a circular dependency.
 *
 * The aToken for the insured asset is fetched on-chain via the ProtocolDataProvider
 * getReserveTokensAddresses(asset) (first return value).
 *
 * GATED: ENABLE_LIVE=1 + a funded Sepolia key (SEPOLIA_PRIVATE_KEY, or the shared test-wallet
 * secret file).
 *
 *   ENABLE_LIVE=1 npx hardhat run scripts/deploy-vault.ts --network sepolia
 */
import hre from "hardhat";
import { Contract } from "ethers";
import * as fs from "fs";
import { loadConfig, computePolicyId, PROTOCOL_DATA_PROVIDER } from "../src/config";

const PROVIDER_ABI = [
  "function getReserveTokensAddresses(address asset) view returns (address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress)",
] as const;

function sharedKey(): string {
  try {
    return fs.readFileSync("/run/secrets/crypto-wallet/test_wallet_key", "utf8").trim();
  } catch {
    return "";
  }
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.enableLive) {
    console.error("❌ ENABLE_LIVE=1 and a funded Sepolia key are required to deploy the vault.");
    process.exit(1);
  }
  const sepoliaKey = process.env.SEPOLIA_PRIVATE_KEY ?? sharedKey();
  if (!sepoliaKey) {
    console.error("❌ SEPOLIA_PRIVATE_KEY (or the shared secret file) is not set.");
    process.exit(1);
  }

  const [deployer] = await hre.ethers.getSigners();
  const network = await hre.ethers.provider.getNetwork();
  const policyId = computePolicyId(cfg.chainKey, cfg.sourcePool, cfg.debtAsset);
  console.log(`\n🔑 Vault deployer: ${deployer.address}`);
  console.log(`   Network:         ${network.name} (chainId ${network.chainId})`);
  console.log(`   Pool:            ${cfg.sourcePool}`);
  console.log(`   Asset:           ${cfg.debtAsset}`);
  console.log(`   ProtocolDataProvider: ${PROTOCOL_DATA_PROVIDER}`);
  console.log(`   PolicyId:        ${policyId}`);

  // --- fetch the aToken for the insured asset (first return value) ---
  const provider = new Contract(PROTOCOL_DATA_PROVIDER, PROVIDER_ABI, deployer);
  const [aToken] = await provider.getReserveTokensAddresses(cfg.debtAsset);
  console.log(`   aToken:          ${aToken}`);
  if (!aToken || aToken === "0x0000000000000000000000000000000000000000") {
    console.error("❌ No aToken for the insured asset — is the reserve listed on this pool?");
    process.exit(1);
  }

  // --- deploy the vault (immutable; eligibilityDelayBlocks = 0 for the demo) ---
  const delay = Number(process.env.ELIGIBILITY_DELAY_BLOCKS ?? 0);
  const InsuredVault = await hre.ethers.getContractFactory("InsuredVault");
  const vault = await InsuredVault.deploy(cfg.sourcePool, cfg.debtAsset, aToken, policyId, delay);
  await vault.waitForDeployment();
  const vaultAddress = await vault.getAddress();
  console.log(`✅ Deployed InsuredVault: ${vaultAddress}`);
  console.log(`   pool=${cfg.sourcePool} asset=${cfg.debtAsset} aToken=${aToken}`);
  console.log(`   policyId=${policyId} eligibilityDelayBlocks=${delay}`);

  console.log(`\n📋 Set VAULT_ADDRESS=${vaultAddress} in .env, then deploy the Backstop on CC3:`);
  console.log(`   ENABLE_LIVE=1 npx hardhat run scripts/deploy.ts --network cc3\n`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
