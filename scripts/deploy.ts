/**
 * Deploy the Backstop stack on Creditcoin CC3 testnet.
 *
 * GATED: requires ENABLE_LIVE=1 and a funded PRIVATE_KEY in `.env` (see
 * docs/testnet-deployment.md). Uses the pre-deployed EvmV1Decoder at 0x731c…F9f as the
 * linked library by default; set DEPLOY_DECODER=1 to deploy a fresh one.
 *
 * DEPLOY ORDER: the InsuredVault is deployed FIRST on Sepolia (scripts/deploy-vault.ts) —
 * the market needs the vault address at registration. The policyId (keccak256 of
 * chainKey/sourcePool/debtAsset) is computed here identically to the vault's constructor,
 * so no address-dependent circularity exists (see Backstop.registerMarket).
 *
 *   ENABLE_LIVE=1 npx hardhat run scripts/deploy.ts --network cc3
 */
import hre from "hardhat";
import { loadConfig, computePolicyId, DECODER_ADDRESS, VERIFIER_ADDRESS } from "../src/config";

async function main() {
  const cfg = loadConfig();
  if (!cfg.enableLive) {
    console.error("❌ ENABLE_LIVE=1 and a funded PRIVATE_KEY are required to deploy.");
    console.error("   See docs/testnet-deployment.md for the full live runbook.");
    process.exit(1);
  }
  if (!cfg.privateKey) {
    console.error("❌ PRIVATE_KEY is not set. Refusing to deploy without a funded key.");
    process.exit(1);
  }
  if (!cfg.vaultAddress) {
    console.error("❌ VAULT_ADDRESS is not set — deploy the InsuredVault on Sepolia first:");
    console.error("   ENABLE_LIVE=1 npx hardhat run scripts/deploy-vault.ts --network sepolia");
    process.exit(1);
  }

  const policyId = computePolicyId(cfg.chainKey, cfg.sourcePool, cfg.debtAsset);

  const [deployer] = await hre.ethers.getSigners();
  const network = await hre.ethers.provider.getNetwork();
  console.log(`\n🔑 Deployer:   ${deployer.address}`);
  console.log(`   Network:    ${network.name} (chainId ${network.chainId})`);
  console.log(`   Source:     chainKey=${cfg.chainKey} pool=${cfg.sourcePool}`);
  console.log(`   Market:     debtAsset=${cfg.debtAsset} vault=${cfg.vaultAddress}`);
  console.log(`   PolicyId:   ${policyId}`);
  console.log(`   Verifier:   ${VERIFIER_ADDRESS}`);

  // --- EvmV1Decoder (link target) ---
  let decoderAddress: string;
  if (process.env.DEPLOY_DECODER === "1") {
    const Decoder = await hre.ethers.getContractFactory(
      "@gluwa/usc-contracts/contracts/decoding/EvmV1Decoder.sol:EvmV1Decoder",
    );
    const decoder = await Decoder.deploy();
    await decoder.waitForDeployment();
    decoderAddress = await decoder.getAddress();
    console.log(`✅ Deployed EvmV1Decoder: ${decoderAddress}`);
  } else {
    decoderAddress = DECODER_ADDRESS;
    console.log(`♻️  Reusing pre-deployed EvmV1Decoder: ${decoderAddress}`);
  }

  // --- Pool token (MockUSD; swap for a real stablecoin on mainnet) ---
  const MockUSD = await hre.ethers.getContractFactory("MockUSD");
  const usd = await MockUSD.deploy();
  await usd.waitForDeployment();
  const usdAddress = await usd.getAddress();
  console.log(`✅ Deployed MockUSD: ${usdAddress}`);

  // --- Backstop (library linked) ---
  const Backstop = await hre.ethers.getContractFactory("Backstop", {
    libraries: {
      "@gluwa/usc-contracts/contracts/decoding/EvmV1Decoder.sol:EvmV1Decoder": decoderAddress,
    },
  });
  const backstop = await Backstop.deploy(usdAddress);
  await backstop.waitForDeployment();
  const backstopAddress = await backstop.getAddress();
  console.log(`✅ Deployed Backstop: ${backstopAddress}`);

  // --- configure ---
  await backstop.setSourcePool(cfg.chainKey, cfg.sourcePool);
  await backstop.registerMarket(cfg.debtAsset, cfg.chainKey, cfg.sourcePool, cfg.vaultAddress, policyId);
  console.log(`✅ Registered market ${cfg.debtAsset} on chainKey ${cfg.chainKey} (pool ${cfg.sourcePool}, vault ${cfg.vaultAddress}, policyId ${policyId})`);

  console.log(`\n📋 Copy this block into .env:\n`);
  console.log(`BACKSTOP_ADDRESS=${backstopAddress}`);
  console.log(`POOL_TOKEN=${usdAddress}`);
  console.log(`DECODER_ADDRESS=${decoderAddress}`);
  console.log(`SOURCE_POOL=${cfg.sourcePool}`);
  console.log(`DEBT_ASSET=${cfg.debtAsset}`);
  console.log(`VAULT_ADDRESS=${cfg.vaultAddress}`);
  console.log(`POLICY_ID=${policyId}`);
  console.log(`CHAIN_KEY=${cfg.chainKey}\n`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
