/**
 * Configure the demo Aave v3 market on Sepolia and run the supply/borrow leg.
 *
 * Prerequisites (see docs/testnet-deployment.md): the Aave v3.1 pool was deployed on Sepolia
 * via the repo's own Foundry procedure; env vars point at the pool, configurator, ACL manager,
 * the mock USDC, the mock collateral token and the mock price sources.
 *
 * GATED: ENABLE_LIVE=1 + funded Sepolia keys.
 *
 *   ENABLE_LIVE=1 npx ts-node scripts/aave/setup-market.ts
 */
import { JsonRpcProvider, Wallet, Contract, parseUnits } from "ethers";
import * as dotenv from "dotenv";
import { loadConfig } from "../../src/config";
import { POOL_ABI, POOL_CONFIGURATOR_ABI, ACL_MANAGER_ABI, ERC20_ABI } from "./abis";

dotenv.config();

const env = (k: string, d?: string): string => {
  const v = process.env[k] ?? d;
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};

async function main() {
  const cfg = loadConfig();
  if (!cfg.enableLive) {
    console.error("❌ ENABLE_LIVE=1 required (live Sepolia scenario).");
    process.exit(1);
  }
  const provider = new JsonRpcProvider(cfg.sepoliaRpc);
  const wallet = new Wallet(env("SEPOLIA_PRIVATE_KEY"), provider);
  const deployer = await wallet.getAddress();

  const poolAddr = env("AAVE_POOL");
  const cfgAddr = env("AAVE_POOL_CONFIGURATOR");
  const aclAddr = env("AAVE_ACL_MANAGER");
  const usdc = env("MOCK_USDC");
  const collateral = env("MOCK_COLLATERAL");
  const usdcSource = env("MOCK_USDC_SOURCE");
  const collSource = env("MOCK_COLLATERAL_SOURCE");

  const pool = new Contract(poolAddr, POOL_ABI, wallet);
  const configurator = new Contract(cfgAddr, POOL_CONFIGURATOR_ABI, wallet);
  const acl = new Contract(aclAddr, ACL_MANAGER_ABI, wallet);
  const usdcC = new Contract(usdc, ERC20_ABI, wallet);
  const collC = new Contract(collateral, ERC20_ABI, wallet);

  console.log(`\n═══ Aave v3.1 demo market setup ═══`);
  console.log(`pool=${poolAddr} configurator=${cfgAddr} acl=${aclAddr}`);
  console.log(`usdc=${usdc} collateral=${collateral}`);

  // ---------------------------------------------------------------- configure reserves
  console.log("\n[1] Configure reserves…");
  const isAdmin = await acl.isPoolAdmin(deployer);
  if (!isAdmin) {
    console.warn(`⚠️  ${deployer} is not a pool admin — reserve configuration will fail unless the key is admin.`);
  }
  await (await configurator.setReserveBorrowing(usdc, true)).wait();
  await (await configurator.setReserveBorrowing(collateral, false)).wait();
  await (
    await configurator.configureReserveAsCollateral(
      collateral,
      7500, // 75% LTV
      8000, // 80% liquidation threshold
      10500, // 5% bonus
    )
  ).wait();
  await (await configurator.setReserveFactor(usdc, 1000)).wait(); // 10% RF
  console.log("    reserves configured (USDC borrowable, collateral usable as collateral).");

  // ---------------------------------------------------------------- mint + supply/borrow
  console.log("\n[2] Mint test balances…");
  const amount = parseUnits("1000000", 6); // 1M USDC
  await (await usdcC.mint(deployer, amount)).wait();
  await (await collC.mint(deployer, parseUnits("1000", 18))).wait();
  console.log(`    minted ${amount} USDC(6) and 1000 collateral(18) to ${deployer}`);

  // The DEPOSITOR supplies USDC to the pool (this is the tx the depositor later proves).
  await (await usdcC.approve(poolAddr, amount)).wait();
  const supplyTx = await pool.supply(usdc, amount, deployer, 0);
  const supplyRc = await supplyTx.wait();
  console.log(`    depositor supply tx: ${supplyTx.hash} (block ${supplyRc?.blockNumber})`);
  console.log(`    → set SUPPLY_TX_HASH=${supplyTx.hash} for the demo claim step`);

  // The BORROWER supplies collateral and borrows USDC.
  await (await collC.approve(poolAddr, parseUnits("1000", 18))).wait();
  const collSupply = await pool.supply(collateral, parseUnits("1000", 18), deployer, 0);
  await collSupply.wait();
  const borrowTx = await pool.borrow(usdc, parseUnits("500000", 6), 2, 0, deployer); // variable mode
  const borrowRc = await borrowTx.wait();
  console.log(`    borrower borrow tx: ${borrowTx.hash} (block ${borrowRc?.blockNumber})`);

  const data = await pool.getUserAccountData(deployer);
  console.log("\n[3] Position:");
  console.log(`    collateral(base): ${data.totalCollateralBase}`);
  console.log(`    debt(base):       ${data.totalDebtBase}`);
  console.log(`    health factor:    ${data.healthFactor}`);

  console.log(`\n✅ Market funded. Next: crash the oracle + liquidate (crash-and-liquidate.ts).`);
  console.log(`   Also set SUPPLY_TX_HASH=${supplyTx.hash} in .env for demo.ts.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
