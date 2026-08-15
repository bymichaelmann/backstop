/**
 * Live end-to-end demo of the Attested Surrender Receipts claim path: a real Sepolia
 * `DeficitCreated` tx + a real vault-surrendered receipt → two Attestcoin proofs →
 * submitDeficitProof → claimSurrender → finalizeEvent (payout on CC3).
 *
 * Prereqs (see RUN-LOG.md / docs/testnet-deployment.md): the vault is deployed, a depositor
 * deposited through it BEFORE the deficit block (VAULT_RECEIPT_ID), and DEFICIT_TX_HASH names
 * the liquidation tx that emitted DeficitCreated.
 *
 * GATED: ENABLE_LIVE=1 + funded keys (PRIVATE_KEY = CC3, SEPOLIA_PRIVATE_KEY = Sepolia; both
 * default to the shared funded test wallet at /run/secrets/crypto-wallet/test_wallet_key).
 *
 *   DEFICIT_TX_HASH=0x… VAULT_RECEIPT_ID=0 ENABLE_LIVE=1 npx hardhat run scripts/demo.ts
 */
import { JsonRpcProvider } from "ethers";
import * as fs from "fs";
import { BackstopClient, VaultClient } from "../src/client";
import { loadConfig } from "../src/config";
import { DEFICIT_CREATED_SIG, decodeDeficitCreated } from "../src/evm-v1";

const CLAIM_WINDOW_BLOCKS = 90;

function sharedKey(): string {
  try {
    return fs.readFileSync("/run/secrets/crypto-wallet/test_wallet_key", "utf8").trim();
  } catch {
    return "";
  }
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.enableLive) throw new Error("ENABLE_LIVE=1 and funded keys required");
  if (!cfg.backstopAddress || !cfg.poolToken) throw new Error("BACKSTOP_ADDRESS + POOL_TOKEN required (deploy first)");
  if (!cfg.vaultAddress) throw new Error("VAULT_ADDRESS required (run scripts/deploy-vault.ts first)");

  const cc3Key = cfg.privateKey ?? sharedKey();
  const sepoliaKey = process.env.SEPOLIA_PRIVATE_KEY ?? sharedKey();
  const deficitTxHash = process.env.DEFICIT_TX_HASH;
  const receiptId = Number(process.env.VAULT_RECEIPT_ID ?? 0);
  if (!deficitTxHash) throw new Error("DEFICIT_TX_HASH required");
  if (!cc3Key || !sepoliaKey) throw new Error("keys missing");

  const client = new BackstopClient(cfg);
  const vaultClient = new VaultClient(new JsonRpcProvider(cfg.sepoliaRpc), cfg.vaultAddress, sepoliaKey);
  const me = await client.signer!.getAddress();
  const backstop = client.backstop();
  const usd = client.poolToken();

  console.log("═".repeat(72));
  console.log("  Backstop — live demo (Approach I: Attested Surrender Receipts)");
  console.log("═".repeat(72));

  // ------------------------------------------------------------------ 1. resolve the deficit
  const rc = await client.sepolia.getTransactionReceipt(deficitTxHash);
  if (!rc) throw new Error(`no receipt for ${deficitTxHash}`);
  const deficitBlock = rc.blockNumber;
  const deficitTxIndex = rc.index;
  const log = rc.logs.find(
    (l) => l.address.toLowerCase() === cfg.sourcePool.toLowerCase() && l.topics[0] === DEFICIT_CREATED_SIG,
  );
  if (!log) throw new Error("no DeficitCreated from the source pool in that tx");
  const deficit = decodeDeficitCreated({ address: log.address, topics: [...log.topics], data: log.data });
  console.log(`\n[1] deficit: tx=${deficitTxHash} block=${deficitBlock} txIndex=${deficitTxIndex}`);
  console.log(`    user=${deficit.user} debtAsset=${deficit.debtAsset} amount=${deficit.amountCreated}`);

  // ------------------------------------------------------------------ 2. check the receipt predates the deficit
  const receipt = await vaultClient.receipt(receiptId);
  const eligibleBlock = Number(receipt.depositBlock);
  if (eligibleBlock >= deficitBlock) {
    throw new Error(`receipt ${receiptId} opened at block ${eligibleBlock} — NOT before the deficit block ${deficitBlock}; ineligible`);
  }
  console.log(`\n[2] vault receipt #${receiptId}: owner=${receipt.owner} principal=${receipt.principal} depositBlock=${eligibleBlock} (< deficit block ✓)`);

  // ------------------------------------------------------------------ 3. underwrite (idempotent-ish: skip if already covered)
  const mkt = await client.market();
  if (mkt.capacity === 0n) {
    await (await backstop.setClaimWindowBlocks(CLAIM_WINDOW_BLOCKS)).wait();
    const MINT = 10_000_000_000n;
    const COVERAGE = 5_000_000_000n;
    if ((await usd.balanceOf(me)) < MINT) await (await usd.mint(me, MINT)).wait();
    await (await usd.approve(cfg.backstopAddress, MINT)).wait();
    await (await backstop.underwrite(cfg.debtAsset, COVERAGE)).wait();
    console.log(`\n[3] underwrote ${COVERAGE} bUSD`);
  } else {
    console.log(`\n[3] coverage already funded (capacity=${mkt.capacity})`);
  }

  // ------------------------------------------------------------------ 4. deficit proof → submit
  console.log(`\n[4] wait attestation of block ${deficitBlock} + submitDeficitProof`);
  await client.waitUntilHeightAttested(deficitBlock, 15_000, 45 * 60_000);
  const dProof = await client.getProof(deficitTxHash);
  const subTx = await client.submitDeficitProof(dProof);
  await client.cc3.waitForTransaction(subTx);
  const eventId = (await client.eventCount()) - 1;
  const ev = await client.coverageEvent(eventId);
  console.log(`    submitDeficitProof ${subTx} → event #${eventId} coveredAmount=${ev.coveredAmount}`);

  // ------------------------------------------------------------------ 5. surrender (Sepolia) → 6. claim (CC3)
  console.log("\n[5] vault.surrender (burns the receipt, emits PositionSurrendered)");
  // §F4 (MINOR-1): use the coords the contract compares against (ev.height == dProof.headerNumber
  // and ev.txIndex from calculateTxIndex), never the native Sepolia receipt — a mismatch would
  // burn the receipt against values the contract rejects (irreversible).
  const surrenderTx = await vaultClient.surrender(receiptId, Number(ev.height), Number(ev.txIndex), me);
  const sRc = await client.sepolia.getTransactionReceipt(surrenderTx);
  console.log(`    surrender ${surrenderTx} (block ${sRc?.blockNumber})`);

  console.log(`\n[6] wait attestation of surrender block + claimSurrender`);
  await client.waitUntilHeightAttested(sRc!.blockNumber, 15_000, 45 * 60_000);
  const sProof = await client.getProof(surrenderTx);
  const balBefore = await usd.balanceOf(me);
  const claimTx = await client.claimSurrender(eventId, sProof);
  await client.cc3.waitForTransaction(claimTx);
  console.log(`    claimSurrender ${claimTx} → totalSurrendered=${(await client.coverageEvent(eventId)).totalSurrendered}`);

  // ------------------------------------------------------------------ 7. finalize → payout
  console.log("\n[7] wait past the claim window, finalizeEvent (payout)");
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
  console.log("\n" + "═".repeat(72));
  console.log("  RESULT — live demo (all real on-chain):");
  console.log("═".repeat(72));
  console.log(`  submitDeficitProof: ${subTx}`);
  console.log(`  vault.surrender:    ${surrenderTx}`);
  console.log(`  claimSurrender:     ${claimTx}`);
  console.log(`  finalizeEvent:      ${finTx}`);
  console.log(`  coveredAmount:      ${evFinal.coveredAmount}`);
  console.log(`  claimedAmount:      ${evFinal.claimedAmount}`);
  console.log(`  finalized:          ${evFinal.finalized}`);
  console.log(`  payout:             ${balBefore} → ${balAfter}  (+${balAfter - balBefore} bUSD)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
