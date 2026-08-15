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
  sourcePool: import.meta.env.VITE_SOURCE_POOL ?? "0x5AD28d41589Eb7843D738Ef3b1c52A701F7A63C0",
  debtAsset: import.meta.env.VITE_DEBT_ASSET ?? "0x98Fcde5E98980Fdf3877E699a12925e7f14B9032",
  // When 1, the UI enables the wallet-driven live flow (submit proof / claim).
  enableLive: import.meta.env.VITE_ENABLE_LIVE === "1",
};
