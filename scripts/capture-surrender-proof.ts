/**
 * Capture the REAL Attestcoin proof of a Sepolia `PositionSurrendered` tx into a test fixture.
 * Read-only, NO keys: asks the CC3 proof builder for the inclusion proof of the surrender tx
 * and writes it to test/fixtures/surrender-proof.json. Override via SURRENDER_TX_HASH.
 *
 *   SURRENDER_TX_HASH=0x… npx hardhat run scripts/capture-surrender-proof.ts
 */
import fs from "fs";
import path from "path";
import { BackstopClient } from "../src/client";
import { loadConfig } from "../src/config";

const SURRENDER_TX =
  process.env.SURRENDER_TX_HASH ??
  "0xb2b5c911050548c25356a66912699457ce9ea3ee4707ccd7de550bdda2c5a564"; // the live-run surrender
const OUT = path.join(__dirname, "..", "test", "fixtures", "surrender-proof.json");

async function main() {
  const cfg = loadConfig();
  const client = new BackstopClient(cfg);
  console.log(`Fetching proof for ${SURRENDER_TX} from ${cfg.proverUrl} (chainKey ${cfg.chainKey})`);
  const proof = await client.getProof(SURRENDER_TX);
  const decoded = client.findPositionSurrendered(proof);
  console.log(`  nullifier=${decoded?.nullifier} policyId=${decoded?.policyId}`);
  console.log(`  deficitBlock=${decoded?.deficitBlock} deficitTxIndex=${decoded?.deficitTxIndex} principal=${decoded?.principal}`);
  fs.writeFileSync(OUT, JSON.stringify(proof, null, 2) + "\n");
  console.log(`Wrote ${OUT} (header ${proof.headerNumber}, txIndex ${proof.txIndex})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
