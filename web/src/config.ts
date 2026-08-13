/**
 * Frontend config (Vite env vars). Everything shown in the UI is REAL on-chain data;
 * these vars only point at which chains/contracts to read.
 */
export const cfg = {
  // CC3 testnet (Backstop side)
  cc3Rpc: import.meta.env.VITE_CC3_RPC ?? "https://rpc.cc3-testnet.creditcoin.network",
  backstopAddress: import.meta.env.VITE_BACKSTOP_ADDRESS ?? "",
  poolToken: import.meta.env.VITE_POOL_TOKEN ?? "",
  // Ethereum Sepolia (Aave market side)
  sepoliaRpc: import.meta.env.VITE_SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com",
  sourcePool: import.meta.env.VITE_SOURCE_POOL ?? "0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951",
  debtAsset: import.meta.env.VITE_DEBT_ASSET ?? "0x94a9d9ac8a22534e3faca9f4e7f2e2cf85d5e4c8",
  // When 1, the UI enables the wallet-driven live flow (submit proof / claim).
  enableLive: import.meta.env.VITE_ENABLE_LIVE === "1",
};
