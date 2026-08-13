/**
 * Crash the mock oracle and liquidate the underwater position, producing the real
 * `DeficitCreated` event that Backstop proves.
 *
 * Mechanics: the collateral price is crashed so the position's collateral value drops below
 * its debt. A liquidator (anyone) calls `liquidationCall`; the liquidation sells all remaining
 * collateral but still cannot cover the full debt → the pool registers BAD DEBT and emits
 * `DeficitCreated(user, debtAsset, amountCreated)` (Aave v3.1+).
 *
 * GATED: ENABLE_LIVE=1 + funded Sepolia keys.
 *
 *   ENABLE_LIVE=1 npx ts-node scripts/aave/crash-and-liquidate.ts
 */
import { JsonRpcProvider, Wallet, Contract } from "ethers";
import * as dotenv from "dotenv";
import { loadConfig } from "../../src/config";
import { DEFICIT_CREATED_SIG } from "../../src/evm-v1";
import { POOL_ABI, MOCK_PRICE_SOURCE_ABI } from "./abis";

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
  const me = await wallet.getAddress();

  const poolAddr = env("AAVE_POOL");
  const usdc = env("MOCK_USDC");
  const collateral = env("MOCK_COLLATERAL");
  const collSourceAddr = env("MOCK_COLLATERAL_SOURCE");

  const pool = new Contract(poolAddr, POOL_ABI, wallet);
  const collSource = new Contract(collSourceAddr, MOCK_PRICE_SOURCE_ABI, wallet);

  console.log(`\n═══ Crash oracle + liquidate (creates DeficitCreated) ═══`);
  console.log(`pool=${poolAddr} collateralSource=${collSourceAddr}`);

  // ---------------------------------------------------------------- crash the oracle
  console.log("\n[1] Crash the collateral price…");
  const before = await pool.getUserAccountData(me);
  console.log(`    health factor before: ${before.healthFactor}`);
  await (await collSource.setPrice(1)).wait(); // 1 wei — collateral is worth nothing
  console.log("    collateral price set to 1 wei.");

  // ---------------------------------------------------------------- liquidate
  console.log("\n[2] Liquidate the position…");
  // debtToCover = max uint → liquidator covers as much as possible (all collateral is sold)
  const debtToCover = (1n << 256n) - 1n;
  const liqTx = await pool.liquidationCall(collateral, usdc, me, debtToCover, false);
  const rc = await liqTx.wait();
  console.log(`    liquidation tx: ${liqTx.hash} (block ${rc?.blockNumber})`);

  // ---------------------------------------------------------------- find DeficitCreated
  console.log("\n[3] Find the DeficitCreated event in the receipt…");
  const deficitLog = rc?.logs.find(
    (l: any) => l.address.toLowerCase() === poolAddr.toLowerCase() && l.topics[0] === DEFICIT_CREATED_SIG,
  );
  if (!deficitLog) {
    console.error(
      "    ❌ no DeficitCreated event. The liquidation did not produce bad debt — check the market math (docs/testnet-deployment.md).",
    );
    process.exit(1);
  }
  const user = "0x" + deficitLog.topics[1].slice(26);
  const debtAsset = "0x" + deficitLog.topics[2].slice(26);
  const amountCreated = BigInt(deficitLog.data);

  console.log(`    ✅ DeficitCreated emitted in ${liqTx.hash}`);
  console.log(`       user:         ${user}`);
  console.log(`       debtAsset:    ${debtAsset}`);
  console.log(`       amountCreated: ${amountCreated}`);
  console.log(`\n   → set DEFICIT_TX_HASH=${liqTx.hash} in .env, then run the demo:`);
  console.log(`     ENABLE_LIVE=1 npx hardhat run scripts/demo.ts`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
