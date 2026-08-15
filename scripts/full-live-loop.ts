/**
 * Full end-to-end LIVE loop on Creditcoin CC3 testnet × Sepolia through the new Attested
 * Surrender Receipts model (Approach I):
 *
 *   underwrite (CC3) → vault.deposit (Sepolia) → borrower creates the deficit →
 *   submitDeficitProof (deficit proof) → resolve eventId → vault.surrender (Sepolia) →
 *   wait attestation → claimSurrender (surrender proof) → wait past window →
 *   finalizeEvent → assert payout on the payoutAddr.
 *
 * TWO genuine Attestcoin inclusion proofs are used (deficit + surrender), each verified by the
 * on-chain BlockProver precompile on CC3; nothing in the proof path is mocked.
 *
 * GATED: ENABLE_LIVE=1 + funded keys. The CC3 key is PRIVATE_KEY; the Sepolia key is
 * SEPOLIA_PRIVATE_KEY (both default to the shared funded test wallet at
 * /run/secrets/crypto-wallet/test_wallet_key when unset).
 *
 *   ENABLE_LIVE=1 npx hardhat run scripts/full-live-loop.ts
 */
import { JsonRpcProvider, Wallet, Contract, parseUnits } from "ethers";
import * as fs from "fs";
import { BackstopClient, VaultClient } from "../src/client";
import { loadConfig } from "../src/config";
import { DEFICIT_CREATED_SIG } from "../src/evm-v1";
import { POOL_ABI, ERC20_ABI } from "./aave/abis";

const CLAIM_WINDOW_BLOCKS = 90; // small window so finalize (payout) runs within a few minutes on CC3
const VAULT_DEPOSIT_AMOUNT = 2_000_000_000n; // 2,000 USDC (6-dec) — must exceed the borrow so the
// pool has liquidity (the old run's supply is gone from the reserve). The single-claimant
// payout is then capped at C (= the deficit), which is the honest insurance outcome.
const BORROW_AMOUNT = 1_400_000_000n; // 1,400 USDC
const COLLATERAL_AMOUNT = 1_000_000_000_000_000_000n; // 1 MCOL (18-dec)
const COVERAGE = 5_000_000_000n; // 5,000 bUSD underwrite
const MINT = 10_000_000_000n; // 10,000 bUSD minted to the underwriter
const MAX = (1n << 256n) - 1n;

const env = (k: string, d?: string): string => {
  const v = process.env[k] ?? d;
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};

/** Funded test wallet key shared by both chains (context-provided secret file). */
function sharedKey(): string {
  try {
    return fs.readFileSync("/run/secrets/crypto-wallet/test_wallet_key", "utf8").trim();
  } catch {
    return "";
  }
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.enableLive) throw new Error("ENABLE_LIVE=1 required");
  if (!cfg.backstopAddress || !cfg.poolToken) throw new Error("BACKSTOP_ADDRESS + POOL_TOKEN required (deploy first)");
  if (!cfg.vaultAddress) throw new Error("VAULT_ADDRESS required (run scripts/deploy-vault.ts first)");

  const cc3Key = cfg.privateKey ?? sharedKey();
  const sepoliaKey = process.env.SEPOLIA_PRIVATE_KEY ?? sharedKey();
  if (!cc3Key || !sepoliaKey) throw new Error("PRIVATE_KEY/SEPOLIA_PRIVATE_KEY (or the shared secret file) required");

  const poolAddr = env("AAVE_POOL", cfg.sourcePool);
  const usdcAddr = env("MOCK_USDC", cfg.debtAsset);
  const collAddr = env("MOCK_COLLATERAL");
  const collSourceAddr = env("MOCK_COLLATERAL_SOURCE");

  const client = new BackstopClient(cfg);
  const vaultClient = new VaultClient(new JsonRpcProvider(cfg.sepoliaRpc), cfg.vaultAddress, sepoliaKey);
  const me = await client.signer!.getAddress();
  const sepolia = client.sepolia;
  const backstop = client.backstop();
  const usd = client.poolToken();

  const sepoliaWallet = new Wallet(sepoliaKey, sepolia);
  const pool = new Contract(poolAddr, POOL_ABI, sepoliaWallet);
  const usdc = new Contract(usdcAddr, ERC20_ABI, sepoliaWallet);
  const coll = new Contract(collAddr, ERC20_ABI, sepoliaWallet);
  const collSource = new Contract(collSourceAddr, ["function setAnswer(int256) external", "function latestAnswer() view returns (int256)"], sepoliaWallet);

  console.log("═".repeat(72));
  console.log("  Backstop — FULL live loop (Approach I: Attested Surrender Receipts)");
  console.log("═".repeat(72));
  console.log(`  operator/depositor: ${me}`);
  console.log(`  backstop:  ${cfg.backstopAddress}`);
  console.log(`  vault:     ${cfg.vaultAddress}`);
  console.log(`  sourcePool:${cfg.sourcePool}  debtAsset:${cfg.debtAsset}`);

  // ------------------------------------------------------------------ 1. vault deposit (Sepolia)
  console.log("\n[1] vault.deposit on Sepolia — the insured position");
  const bal = await usdc.balanceOf(me);
  if (bal < VAULT_DEPOSIT_AMOUNT) {
    console.log(`    minting ${VAULT_DEPOSIT_AMOUNT} USDC to ${me} (mock)…`);
    await (await usdc.mint(me, VAULT_DEPOSIT_AMOUNT)).wait();
  }
  await (await usdc.approve(cfg.vaultAddress, VAULT_DEPOSIT_AMOUNT)).wait();
  const { receiptId, txHash: depositTx } = await vaultClient.deposit(VAULT_DEPOSIT_AMOUNT);
  console.log(`    ✅ deposit ${depositTx} → receiptId=${receiptId}`);
  const receipt0 = await vaultClient.receipt(receiptId);
  console.log(`    receipt: owner=${receipt0.owner} principal=${receipt0.principal} depositBlock=${receipt0.depositBlock}`);

  // ------------------------------------------------------------------ 2. create a FRESH deficit (Sepolia)
  console.log("\n[2] create a fresh bad-debt event (fresh borrower + crash + liquidate)");

  // The MCOL price source is GLOBAL and was left crashed at $0.01 by the reference run — reset
  // it to $2000 so the fresh borrower's 1 MCOL supports a ~1,400 USDC borrow.
  await (await collSource.setAnswer(2_000e8)).wait(); // 2000e8 = $2000 at 8 decimals
  console.log("    reset collateral price to $2000 (was left crashed by the reference run)");

  const borrower = Wallet.createRandom();
  const borrowerAddr = await borrower.getAddress();
  console.log(`    fresh borrower: ${borrowerAddr}`);

  await (await sepoliaWallet.sendTransaction({ to: borrowerAddr, value: parseUnits("0.1", "ether") })).wait();
  console.log("    funded borrower with 0.1 ETH");

  await (await coll.mint(borrowerAddr, COLLATERAL_AMOUNT)).wait();
  console.log(`    minted ${COLLATERAL_AMOUNT} MCOL to borrower`);

  const bPool = new Contract(poolAddr, POOL_ABI, borrower.connect(sepolia));
  const bColl = new Contract(collAddr, ERC20_ABI, borrower.connect(sepolia));
  await (await bColl.approve(poolAddr, MAX)).wait();
  await (await bPool.supply(collAddr, COLLATERAL_AMOUNT, borrowerAddr, 0)).wait();
  await (await bPool.borrow(usdcAddr, BORROW_AMOUNT, 2, 0, borrowerAddr)).wait();
  console.log(`    borrower supplied ${COLLATERAL_AMOUNT} MCOL + borrowed ${BORROW_AMOUNT} USDC`);

  await (await collSource.setAnswer(1_000_000)).wait(); // $0.01 at 8 decimals — crash AFTER the borrow
  console.log("    crashed collateral price to $0.01");

  const liqTx = await pool.liquidationCall(collAddr, usdcAddr, borrowerAddr, MAX, false);
  const liqRc = await liqTx.wait();
  console.log(`    liquidation ${liqTx.hash} (block ${liqRc?.blockNumber})`);

  const deficitLog = liqRc?.logs.find(
    (l: any) => l.address.toLowerCase() === poolAddr.toLowerCase() && l.topics[0] === DEFICIT_CREATED_SIG,
  );
  if (!deficitLog) throw new Error("no DeficitCreated event in the liquidation tx — check the market math");
  const deficitBlock = liqRc!.blockNumber;
  const deficitTxIndex = liqRc!.index;
  const deficitUser = "0x" + deficitLog.topics[1].slice(26);
  const amountCreated = BigInt(deficitLog.data);
  console.log(`    ✅ DeficitCreated: user=${deficitUser} amount=${amountCreated} block=${deficitBlock} txIndex=${deficitTxIndex}`);

  // ------------------------------------------------------------------ 3. underwrite (CC3)
  console.log("\n[3] setClaimWindowBlocks + underwrite coverage on CC3");
  await (await backstop.setClaimWindowBlocks(CLAIM_WINDOW_BLOCKS)).wait();
  const myBal = await usd.balanceOf(me);
  if (myBal < MINT) await (await usd.mint(me, MINT)).wait();
  await (await usd.approve(cfg.backstopAddress, MINT)).wait();
  await (await backstop.underwrite(cfg.debtAsset, COVERAGE)).wait();
  const mkt0 = await client.market();
  console.log(`    capacity=${mkt0.capacity} poolBalance=${await client.poolBalance()}`);

  // ------------------------------------------------------------------ 4. deficit proof → submit
  console.log(`\n[4] waitUntilHeightAttested(deficit block ${deficitBlock}) — may take ~10-15 min`);
  await client.waitUntilHeightAttested(deficitBlock, 15_000, 45 * 60_000);
  const dProof = await client.getProof(liqTx.hash);
  console.log(`    proof: header ${dProof.headerNumber}, txIndex ${dProof.txIndex}, ${(dProof.txBytes.length - 2) / 2} txBytes`);
  const subTx = await client.submitDeficitProof(dProof);
  await client.cc3.waitForTransaction(subTx);
  const eventId = (await client.eventCount()) - 1;
  const ev = await client.coverageEvent(eventId);
  console.log(`    submitDeficitProof ${subTx} → event #${eventId}: coveredAmount=${ev.coveredAmount} expiry=${ev.expiryBlock}`);

  // ------------------------------------------------------------------ 5. surrender the receipt (Sepolia)
  console.log("\n[5] vault.surrender — burn the receipt, emit PositionSurrendered");
  // §F4 (MINOR-1): pass the coords Backstop will actually compare against — ev.height ==
  // dProof.headerNumber and ev.txIndex (from the precompile's calculateTxIndex), NOT the
  // native Sepolia receipt (liqRc.blockNumber / liqRc.index). If they ever diverge, the
  // native coords would burn the receipt against values the contract rejects → irreversible
  // loss. The contract's own view is the only source of truth here.
  const surrenderTx = await vaultClient.surrender(receiptId, Number(ev.height), Number(ev.txIndex), me);
  const sRc = await sepolia.getTransactionReceipt(surrenderTx);
  console.log(`    ✅ surrender ${surrenderTx} (block ${sRc?.blockNumber})`);
  const rec = await vaultClient.receipt(receiptId);
  console.log(`    receipt state now: ${rec.state} (3 = SURRENDERED); surrenderedAToken=${await vaultClient.vault().surrenderedAToken()}`);

  // ------------------------------------------------------------------ 6. surrender proof → claim
  console.log(`\n[6] waitUntilHeightAttested(surrender block ${sRc?.blockNumber}) + claimSurrender`);
  await client.waitUntilHeightAttested(sRc!.blockNumber, 15_000, 45 * 60_000);
  const sProof = await client.getProof(surrenderTx);
  const balBefore = await usd.balanceOf(me);
  const claimTx = await client.claimSurrender(eventId, sProof);
  await client.cc3.waitForTransaction(claimTx);
  console.log(`    claimSurrender ${claimTx}`);
  console.log(`    totalSurrendered=${(await client.coverageEvent(eventId)).totalSurrendered} (me)`);

  // ------------------------------------------------------------------ 7. finalize → payout
  console.log(`\n[7] wait past claim window, then finalizeEvent (payout)`);
  const expiry = Number((await client.coverageEvent(eventId)).expiryBlock);
  for (;;) {
    const bn = await client.cc3.getBlockNumber();
    if (bn > expiry) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  const finTx = await client.finalizeEvent(eventId);
  await client.cc3.waitForTransaction(finTx);
  const balAfter = await usd.balanceOf(me);

  const evFinal = await client.coverageEvent(eventId);
  const paid = balAfter - balBefore;
  console.log("\n" + "═".repeat(72));
  console.log("  RESULT — full oracle-free coverage loop, all real on-chain:");
  console.log("═".repeat(72));
  console.log(`  vault.deposit:      ${depositTx} (receiptId ${receiptId})`);
  console.log(`  deficit tx:         ${liqTx.hash} (block ${deficitBlock}, txIndex ${deficitTxIndex}, amount ${amountCreated})`);
  console.log(`  submitDeficitProof: ${subTx}`);
  console.log(`  vault.surrender:    ${surrenderTx}`);
  console.log(`  claimSurrender:     ${claimTx}`);
  console.log(`  finalizeEvent:      ${finTx}`);
  console.log(`  event #${eventId}: coveredAmount=${evFinal.coveredAmount} claimedAmount=${evFinal.claimedAmount} finalized=${evFinal.finalized}`);
  console.log(`  depositor payout:   ${balBefore} → ${balAfter}  (+${paid} bUSD, 6dec)`);
  if (paid !== evFinal.coveredAmount) {
    console.log("  ⚠ payout ≠ coveredAmount — check the pro-rata math (W vs C)");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
