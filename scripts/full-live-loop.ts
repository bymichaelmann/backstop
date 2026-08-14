/**
 * Full end-to-end LIVE loop on Creditcoin CC3 testnet against the REAL Sepolia Aave v3.3 deficit:
 *   underwrite → submitDeficitProof (coverage committed) → claim (proof-of-supply) → finalizeEvent (payout).
 *
 * Every proof is a genuine Attestcoin inclusion proof served by the CC3 prover and verified by the
 * on-chain precompile; nothing in the proof path is mocked. GATED: ENABLE_LIVE=1 + funded CC3
 * PRIVATE_KEY. Reads DEFICIT_TX_HASH + SUPPLY_TX_HASH (real Sepolia txs) from env.
 *
 *   export PRIVATE_KEY=0x...
 *   ENABLE_LIVE=1 npx hardhat run scripts/full-live-loop.ts --network cc3
 */
import { BackstopClient } from "../src/client";
import { loadConfig } from "../src/config";

const CLAIM_WINDOW_BLOCKS = 30; // small window so finalize (payout) runs in ~1-2 min on CC3
const COVERAGE = 5_000_000_000n; // 5,000 bUSD (6-dec) — comfortably covers the ~1,399.99 deficit
const MINT = 10_000_000_000n; // 10,000 bUSD minted to the underwriter

async function main() {
  const cfg = loadConfig();
  if (!cfg.enableLive || !cfg.privateKey) throw new Error("ENABLE_LIVE=1 + PRIVATE_KEY required");
  if (!cfg.backstopAddress || !cfg.poolToken) throw new Error("BACKSTOP_ADDRESS + POOL_TOKEN required (deploy first)");
  const deficitTx = process.env.DEFICIT_TX_HASH;
  const supplyTx = process.env.SUPPLY_TX_HASH;
  if (!deficitTx || !supplyTx) throw new Error("DEFICIT_TX_HASH + SUPPLY_TX_HASH required");

  const client = new BackstopClient(cfg);
  const me = await client.signer!.getAddress();
  const backstop = client.backstop();
  const usd = client.poolToken();

  console.log("═".repeat(72));
  console.log("  Backstop — FULL live loop (CC3 testnet × real Aave v3.3 deficit on Sepolia)");
  console.log("═".repeat(72));
  console.log(`  operator/depositor: ${me}`);
  console.log(`  backstop:  ${cfg.backstopAddress}`);
  console.log(`  poolToken: ${cfg.poolToken}`);
  console.log(`  sourcePool:${cfg.sourcePool}  debtAsset:${cfg.debtAsset}`);

  // ------------------------------------------------------------------ 1. fund coverage + small window
  console.log("\n[1] setClaimWindowBlocks + underwrite coverage");
  await (await backstop.setClaimWindowBlocks(CLAIM_WINDOW_BLOCKS)).wait();
  await (await usd.mint(me, MINT)).wait();
  await (await usd.approve(cfg.backstopAddress, MINT)).wait();
  await (await backstop.underwrite(cfg.debtAsset, COVERAGE)).wait();
  const mkt0 = await client.market();
  console.log(`    capacity=${mkt0.capacity} poolBalance=${await client.poolBalance()}`);

  // ------------------------------------------------------------------ 2. attest + proof + submit
  const dRc = await client.sepolia.getTransactionReceipt(deficitTx);
  if (!dRc) throw new Error("deficit receipt missing on Sepolia");
  const deficitBlock = dRc.blockNumber;
  console.log(`\n[2] waitUntilHeightAttested(deficit block ${deficitBlock}) — may take ~10-15 min for finality`);
  await client.waitUntilHeightAttested(deficitBlock, 15_000, 30 * 60_000);
  const dProof = await client.getProof(deficitTx);
  console.log(`    proof: header ${dProof.headerNumber}, txIndex ${dProof.txIndex}, ${(dProof.txBytes.length - 2) / 2} txBytes`);
  const subTx = await client.submitDeficitProof(dProof);
  const subRc = await client.cc3.waitForTransaction(subTx);
  console.log(`    submitDeficitProof ${subTx} status ${subRc?.status}`);
  const eventId = (await client.eventCount()) - 1;
  const ev = await client.coverageEvent(eventId);
  console.log(`    event #${eventId}: deficitUser=${ev.deficitUser} amountCreated=${ev.amountCreated} coveredAmount=${ev.coveredAmount} expiry=${ev.expiryBlock}`);

  // ------------------------------------------------------------------ 3. claim (proof of supply)
  const sRc = await client.sepolia.getTransactionReceipt(supplyTx);
  if (!sRc || sRc.blockNumber >= deficitBlock) throw new Error("supply tx missing or not before deficit block");
  console.log(`\n[3] waitUntilHeightAttested(supply block ${sRc.blockNumber}) + claim`);
  await client.waitUntilHeightAttested(sRc.blockNumber, 15_000, 30 * 60_000);
  const sProof = await client.getProof(supplyTx);
  const balBeforeClaim = await usd.balanceOf(me);
  const claimTx = await client.claim(eventId, sProof);
  const claimRc = await client.cc3.waitForTransaction(claimTx);
  console.log(`    claim ${claimTx} status ${claimRc?.status}`);
  console.log(`    provenSupply(me)=${await client.claimableSupply(eventId, me)}`);

  // ------------------------------------------------------------------ 4. finalize → payout
  console.log(`\n[4] wait past claim window, then finalizeEvent (payout)`);
  const expiry = Number((await client.coverageEvent(eventId)).expiryBlock);
  for (;;) {
    const bn = await client.cc3.getBlockNumber();
    if (bn > expiry) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  const finTx = await client.finalizeEvent(eventId);
  const finRc = await client.cc3.waitForTransaction(finTx);
  const balAfter = await usd.balanceOf(me);
  console.log(`    finalizeEvent ${finTx} status ${finRc?.status}`);

  const evFinal = await client.coverageEvent(eventId);
  console.log("\n" + "═".repeat(72));
  console.log("  RESULT — full oracle-free coverage loop, all real on-chain:");
  console.log("═".repeat(72));
  console.log(`  submitDeficitProof: ${subTx}`);
  console.log(`  claim:              ${claimTx}`);
  console.log(`  finalizeEvent:      ${finTx}`);
  console.log(`  coveredAmount:      ${evFinal.coveredAmount}`);
  console.log(`  claimedAmount:      ${evFinal.claimedAmount}`);
  console.log(`  finalized:          ${evFinal.finalized}`);
  console.log(`  depositor payout:   ${balBeforeClaim} → ${balAfter}  (+${balAfter - balBeforeClaim} bUSD, 6dec)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
