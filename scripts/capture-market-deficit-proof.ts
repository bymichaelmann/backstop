/**
 * Capture the REAL Attestcoin proof of OUR Sepolia `DeficitCreated` tx into a test fixture.
 *
 * Read-only, NO keys: it asks the CC3 proof builder for the inclusion proof of the deficit tx
 * `0x74131331…` (block 11482784) and writes it to
 * `test/fixtures/backstop-market-deficit-proof.json`. The deterministic test
 * `test/backstop-deficit.test.ts` then re-verifies that fixture entirely offline.
 *
 *   CHAIN_KEY=1 npx hardhat run scripts/capture-market-deficit-proof.ts
 *
 * Override the tx via DEFICIT_TX_HASH, the prover via PROVER_URL, and the chain via CHAIN_KEY.
 */
import fs from "fs";
import path from "path";

import { BackstopClient } from "../src/client";
import { loadConfig } from "../src/config";

const DEFICIT_TX =
  process.env.DEFICIT_TX_HASH ??
  "0x74131331f216f32a6f5dd7ae69cc6d0677269da6c4b5a1791cc1de5dcc5d2c56";
const OUT = path.join(__dirname, "..", "test", "fixtures", "backstop-market-deficit-proof.json");

async function main() {
  const cfg = loadConfig();
  const client = new BackstopClient(cfg);
  console.log(`Fetching proof for ${DEFICIT_TX} from ${cfg.proverUrl} (chainKey ${cfg.chainKey})`);
  const proof = await client.getProof(DEFICIT_TX);
  fs.writeFileSync(OUT, JSON.stringify(proof, null, 2) + "\n");
  console.log(
    `Wrote ${OUT}\n  header ${proof.headerNumber}, txIndex ${proof.txIndex}, ` +
      `${(proof.txBytes.length - 2) / 2} txBytes, ${proof.merkleProof.siblings.length} siblings, ` +
      `${proof.continuityProof.roots.length} continuity roots`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
