/**
 * Deterministic fixture builders for Backstop tests.
 *
 * The canonical encodings live in `src/evm-v1.ts` (the offline mirror of the EvmV1 checkpoint
 * format and the Attestcoin Keccak Merkle + continuity scheme). This file re-exports them and
 * adds the test-only registration helper for the MockVerifier.
 *
 * The real-proof fixture (`real-sepolia-liquidation-proof.json`) is verified against this same
 * scheme in `test/real-proof.test.ts`.
 */
export * from "../../src/evm-v1";

import { FullProofFixture } from "../../src/evm-v1";

/** Register the anchors + chain key of a FullProofFixture on the MockVerifier. */
export async function registerProofFixture(
  mockVerifier: {
    setSupportedChainKey: (k: number, v: boolean) => Promise<unknown>;
    setAnchor: (h: number, d: string) => Promise<unknown>;
  },
  fixture: FullProofFixture,
): Promise<void> {
  await mockVerifier.setSupportedChainKey(fixture.chainKey, true);
  for (const [height, digest] of fixture.anchors) {
    await mockVerifier.setAnchor(height, digest);
  }
}
