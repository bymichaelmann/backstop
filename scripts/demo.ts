/**
 * Live end-to-end demo: a real `DeficitCreated` on the demo Aave v3 market (Sepolia) → proof →
 * submitDeficitProof → coverage committed on CC3 → depositor claim → pro-rata distribution.
 *
 * GATED: ENABLE_LIVE=1 + funded PRIVATE_KEY + the aave scenario must have created the deficit
 * (see docs/testnet-deployment.md). Runs ~15s after attestation (poll default).
 *
 *   DEFICIT_TX_HASH=0x… ENABLE_LIVE=1 npx hardhat run scripts/demo.ts
 *   # or omit DEFICIT_TX_HASH to watch the pool for the next DeficitCreated event
 */
import { BackstopClient } from "../src/client";
import { loadConfig } from "../src/config";
import { decodeDeficitCreated, DEFICIT_CREATED_SIG } from "../src/evm-v1";

async function main() {
  const cfg = loadConfig();
  if (!cfg.enableLive || !cfg.privateKey) {
    console.error("❌ ENABLE_LIVE=1 and a funded PRIVATE_KEY are required for the live demo.");
    console.error("   See docs/testnet-deployment.md (faucets, aave scenario, .env).");
    process.exit(1);
  }
  if (!cfg.backstopAddress) {
    console.error("❌ BACKSTOP_ADDRESS not set — run `npm run deploy` first.");
    process.exit(1);
  }

  const client = new BackstopClient(cfg);
  const sepolia = client.sepolia;

  console.log("═".repeat(72));
  console.log("  Backstop — live demo (CC3 testnet × Aave v3.1 on Sepolia)");
  console.log("═".repeat(72));
  console.log(`  source pool:  ${cfg.sourcePool}`);
  console.log(`  debt asset:   ${cfg.debtAsset}`);
  console.log(`  backstop:     ${cfg.backstopAddress}`);
  console.log(`  chainKey:     ${cfg.chainKey}`);

  // ------------------------------------------------------------------ 1. find the deficit tx
  let deficitTxHash = process.env.DEFICIT_TX_HASH;
  let deficitBlock: number;
  let deficit: ReturnType<typeof decodeDeficitCreated>;

  if (deficitTxHash) {
    const rc = await sepolia.getTransactionReceipt(deficitTxHash);
    if (!rc) {
      console.error(`❌ No receipt for ${deficitTxHash} on Sepolia.`);
      process.exit(1);
    }
    deficitBlock = rc.blockNumber;
    const log = rc.logs.find(
      (l) =>
        l.address.toLowerCase() === cfg.sourcePool.toLowerCase() &&
        l.topics[0] === DEFICIT_CREATED_SIG,
    );
    if (!log) {
      console.error("❌ No DeficitCreated event from the source pool in that tx.");
      process.exit(1);
    }
    deficit = decodeDeficitCreated({ address: log.address, topics: [...log.topics], data: log.data });
  } else {
    console.log("\n[1] Watching the source pool for DeficitCreated…");
    let fromBlock = await sepolia.getBlockNumber();
    for (;;) {
      await new Promise((r) => setTimeout(r, 12_000));
      const now = await sepolia.getBlockNumber();
      const events = await client.queryDeficitCreated(fromBlock, now);
      if (events.length > 0) {
        const ev = events[0];
        deficitTxHash = ev.txHash;
        deficitBlock = ev.blockNumber;
        deficit = { user: ev.user, debtAsset: ev.debtAsset, amountCreated: ev.amountCreated };
        break;
      }
      fromBlock = now + 1;
    }
  }

  console.log(`\n[1] DeficitCreated found`);
  console.log(`    tx:          ${deficitTxHash}`);
  console.log(`    block:       ${deficitBlock}`);
  console.log(`    user:        ${deficit!.user} (the borrower — structurally barred from claiming)`);
  console.log(`    debtAsset:   ${deficit!.debtAsset}`);
  console.log(`    amount:      ${deficit!.amountCreated}`);

  // ------------------------------------------------------------------ 2. wait for attestation + proof
  console.log(`\n[2] Waiting for attestation of block ${deficitBlock} (≈15s after finality)…`);
  await client.waitUntilHeightAttested(deficitBlock, 15_000, 15 * 60_000);

  const proof = await client.getProof(deficitTxHash!);
  console.log(`    proof served: header ${proof.headerNumber}, txIndex ${proof.txIndex}, cached=${proof.cached}`);
  console.log(`    txBytes: ${(proof.txBytes.length - 2) / 2} bytes`);

  // ------------------------------------------------------------------ 3. submit to Backstop
  console.log("\n[3] submitDeficitProof → the blockchain testifies, the contract pays.");
  const subTx = await client.submitDeficitProof(proof);
  const subRc = await client.cc3.waitForTransaction(subTx);
  console.log(`    tx ${subTx} status ${subRc?.status}`);

  const count = await client.eventCount();
  const eventId = count - 1;
  const ev = await client.coverageEvent(eventId);
  console.log(`    event #${eventId}: coveredAmount=${ev.coveredAmount} (deficit ${ev.amountCreated})`);
  const market = await client.market();
  console.log(`    market: capacity=${market.capacity} committed=${market.committed} reserve=${market.reserve}`);

  // ------------------------------------------------------------------ 4. depositor claim (optional)
  const supplyTxHash = process.env.SUPPLY_TX_HASH;
  if (supplyTxHash) {
    console.log("\n[4] Claim-by-proof for the depositor (Supply tx before the deficit block)…");
    const supplyRc = await sepolia.getTransactionReceipt(supplyTxHash);
    if (!supplyRc || supplyRc.blockNumber >= deficitBlock) {
      console.error("    ❌ Supply tx missing or not before the deficit block.");
      process.exit(1);
    }
    await client.waitUntilHeightAttested(supplyRc.blockNumber, 15_000, 15 * 60_000);
    const supplyProof = await client.getProof(supplyTxHash);
    const claimTx = await client.claim(eventId, supplyProof);
    const claimRc = await client.cc3.waitForTransaction(claimTx);
    console.log(`    claim tx ${claimTx} status ${claimRc?.status}`);
    console.log(`    proven supply: ${await client.claimableSupply(eventId, (await client.signer!.getAddress()))}`);
  } else {
    console.log("\n[4] Claim step skipped (set SUPPLY_TX_HASH to a pre-deficit Supply tx).");
  }

  console.log("\n✅ Demo complete. Watch the coverage event on the frontend.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
