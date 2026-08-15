import { useEffect, useMemo, useState } from "react";
import { getAddress } from "ethers";
import { cfg } from "./config";
import { backstopSnapshot, decodeRealProof, sepoliaSnapshot, BackstopSnapshot, SepoliaSnapshot } from "./data";
import realProof from "./data/real-sepolia-liquidation-proof.json";

const fmt = (v: bigint | undefined, decimals = 6): string =>
  v === undefined ? "—" : (Number(v) / 10 ** decimals).toLocaleString(undefined, { maximumFractionDigits: 2 });

export default function App() {
  const [sepolia, setSepolia] = useState<SepoliaSnapshot | null>(null);
  const [backstop, setBackstop] = useState<BackstopSnapshot | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [wallet, setWallet] = useState<{ address: string; chainId: number } | null>(null);
  const [walletErr, setWalletErr] = useState<string | null>(null);

  const connect = async () => {
    setWalletErr(null);
    try {
      const w = (window as any).ethereum;
      if (!w) {
        setWalletErr("no injected wallet found (e.g. MetaMask)");
        return;
      }
      const accounts: string[] = await w.request({ method: "eth_requestAccounts" });
      const chainId: string = await w.request({ method: "eth_chainId" });
      setWallet({ address: getAddress(accounts[0]), chainId: Number(chainId) });
    } catch (e) {
      setWalletErr((e as Error).message);
    }
  };

  const real = useMemo(() => decodeRealProof(realProof as any), []);

  useEffect(() => {
    const refresh = async () => {
      setErr(null);
      const [s, b] = await Promise.allSettled([sepoliaSnapshot(), backstopSnapshot()]);
      if (s.status === "fulfilled") setSepolia(s.value);
      else setErr(s.reason?.message ?? "sepolia snapshot failed");
      if (b.status === "fulfilled") setBackstop(b.value);
      else setErr((e) => e ?? (b.reason?.message ?? "backstop snapshot failed"));
    };
    refresh();
    const t = setInterval(refresh, 20_000);
    return () => clearInterval(t);
  }, []);

  return (
    <div style={{ fontFamily: "ui-monospace, monospace", margin: 0, minHeight: "100vh", background: "#0e1116", color: "#d7dde5" }}>
      <header style={{ padding: "14px 22px", borderBottom: "1px solid #263040", display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
        <div>
          <span style={{ fontSize: 18, fontWeight: 700 }}>BACKSTOP</span>
          <span style={{ marginLeft: 12, color: "#8fa0b5" }}>
            deposit insurance for DeFi lending — the blockchain testifies, the contract pays
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div style={{ fontSize: 12, color: "#8fa0b5" }}>
            live mode: {cfg.enableLive ? "ON" : "OFF — showing the real proof fixture"}
          </div>
          {wallet ? (
            <div style={{ fontSize: 12, color: "#9fd1a5", border: "1px solid #2a4a33", borderRadius: 6, padding: "4px 10px" }}>
              {short(wallet.address)} · chain {wallet.chainId}
            </div>
          ) : (
            <button
              onClick={connect}
              style={{ fontSize: 12, padding: "4px 10px", borderRadius: 6, border: "1px solid #3d5a80", background: "#1c2532", color: "#d7dde5", cursor: "pointer" }}
            >
              Connect (CC3)
            </button>
          )}
          {walletErr && <div style={{ fontSize: 11, color: "#ff9d9d" }}>{walletErr}</div>}
        </div>
      </header>

      {err && <div style={{ padding: "8px 22px", background: "#3a1d1d", color: "#ff9d9d" }}>⚠ {err}</div>}

      <main style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18, padding: 18 }}>
        {/* ---------------- LEFT: Aave market on Sepolia ---------------- */}
        <section style={{ border: "1px solid #263040", borderRadius: 10, padding: 16 }}>
          <h2 style={{ margin: "0 0 10px", fontSize: 15 }}>Aave v3 market — Ethereum Sepolia</h2>
          {sepolia?.ok ? (
            <>
              <div style={{ fontSize: 12, color: "#8fa0b5" }}>
                pool {short(sepolia.pool)} · chain {sepolia.chainId} · block {sepolia.block}
              </div>

              <h3 style={{ fontSize: 13, margin: "16px 0 6px", color: "#9fb3cc" }}>Latest LiquidationCalls</h3>
              {sepolia.liquidations.length === 0 ? (
                <div style={{ fontSize: 12, color: "#6b7888" }}>none in the last ~2000 blocks</div>
              ) : (
                <ul style={{ padding: 0, listStyle: "none", fontSize: 12 }}>
                  {sepolia.liquidations.map((l, i) => (
                    <li key={i} style={{ marginBottom: 8, border: "1px solid #1c2532", borderRadius: 6, padding: 8 }}>
                      <div><b>tx</b> {short(l.tx)} @ {l.block}</div>
                      <div>debt asset {short(l.decoded.debtAsset)} · debt {fmt(l.decoded.debtToCover)} · collateral {fmt(l.decoded.liquidatedCollateralAmount, 18)}</div>
                      <div>user {short(l.decoded.user)} → liquidator {short(l.decoded.liquidator)}</div>
                    </li>
                  ))}
                </ul>
              )}

              <h3 style={{ fontSize: 13, margin: "14px 0 6px", color: "#9fb3cc" }}>Latest DeficitCreated (the trigger)</h3>
              {sepolia.deficits.length === 0 ? (
                <div style={{ fontSize: 12, color: "#6b7888" }}>
                  none — Aave v3.1 bad debt does not exist on public Sepolia. The demo deploys the
                  v3.3.0 pool and creates one (docs/testnet-deployment.md).
                </div>
              ) : (
                <ul style={{ padding: 0, listStyle: "none", fontSize: 12 }}>
                  {sepolia.deficits.map((l, i) => (
                    <li key={i} style={{ marginBottom: 8, border: "1px solid #1c2532", borderRadius: 6, padding: 8 }}>
                      <div><b>tx</b> {short(l.tx)} @ {l.block}</div>
                      <div>user {short(l.decoded.user)} · debtAsset {short(l.decoded.debtAsset)} · amount {fmt(l.decoded.amountCreated)}</div>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <div style={{ fontSize: 12, color: "#6b7888" }}>
              {sepolia?.error ?? "loading…"}
            </div>
          )}
        </section>

        {/* ---------------- RIGHT: Backstop policy on Creditcoin ---------------- */}
        <section style={{ border: "1px solid #263040", borderRadius: 10, padding: 16 }}>
          <h2 style={{ margin: "0 0 10px", fontSize: 15 }}>Backstop policy — Creditcoin CC3</h2>
          {backstop?.ok ? (
            <>
              <div style={{ fontSize: 12, color: "#8fa0b5" }}>
                backstop {short(backstop.backstop)} · chain {backstop.chainId} · block {backstop.block}
              </div>
              <table style={{ width: "100%", borderCollapse: "collapse", marginTop: 10, fontSize: 13 }}>
                <tbody>
                  {[
                    ["pool balance (bUSD)", fmt(backstop.poolBalance)],
                    ["capacity (underwritten)", fmt(backstop.capacity)],
                    ["committed to open events", fmt(backstop.committed)],
                    ["reserved for open events", fmt(backstop.reserve)],
                    ["paid out (losses)", fmt(backstop.losses)],
                  ].map(([k, v]) => (
                    <tr key={k}>
                      <td style={{ padding: "4px 0", color: "#8fa0b5" }}>{k}</td>
                      <td style={{ textAlign: "right" }}>{v}</td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <h3 style={{ fontSize: 13, margin: "14px 0 6px", color: "#9fb3cc" }}>Coverage events</h3>
              {backstop.events.length === 0 ? (
                <div style={{ fontSize: 12, color: "#6b7888" }}>no deficits proven yet</div>
              ) : (
                <ul style={{ padding: 0, listStyle: "none", fontSize: 12 }}>
                  {backstop.events.map((e) => (
                    <li key={e.id} style={{ marginBottom: 8, border: "1px solid #1c2532", borderRadius: 6, padding: 8 }}>
                      <div><b>event #{e.id}</b> · deficit block {e.height.toString()} · {e.finalized ? "finalized" : "open"}</div>
                      <div>covered {fmt(e.covered)} · claimed {fmt(e.claimed)} · surrendered {e.totalSurrendered.toString()}</div>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <div style={{ fontSize: 12, color: "#6b7888" }}>{backstop?.error ?? "loading…"}</div>
          )}

          <h3 style={{ fontSize: 13, margin: "16px 0 6px", color: "#9fb3cc" }}>
            Last REAL proof (fixture — shown when live mode is off)
          </h3>
          <div style={{ fontSize: 12, border: "1px solid #1c2532", borderRadius: 6, padding: 8 }}>
            <div><b>tx</b> {short((realProof as any).txHash)} · attested header {(realProof as any).headerNumber} · txIndex {real.txIndex} ({real.rootOk ? "merkle ✓" : "merkle ✗"})</div>
            {real.liq ? (
              <>
                <div>LiquidationCall: debt {fmt(real.liq.debtToCover)} · collateral {fmt(real.liq.liquidatedCollateralAmount, 18)}</div>
                <div>debtAsset {short(real.liq.debtAsset)} · user {short(real.liq.user)}</div>
              </>
            ) : (
              <div>no LiquidationCall in fixture</div>
            )}
            <div style={{ color: "#6b7888", marginTop: 4 }}>decoded offline from {((realProof as any).txBytes.length - 2) / 2} txBytes · {real.logCount} receipt logs</div>
          </div>
        </section>
      </main>

      <footer style={{ padding: "10px 22px", borderTop: "1px solid #263040", fontSize: 12, color: "#6b7888" }}>
        All displayed data is read directly from Sepolia / CC3 or decoded from the real proof fixture — nothing is fabricated.
        {cfg.enableLive && " Connect a wallet (CC3) to submit proofs and claims."}
      </footer>
    </div>
  );
}

function short(s: string | undefined): string {
  if (!s) return "—";
  try {
    const a = getAddress(s);
    return `${a.slice(0, 6)}…${a.slice(-4)}`;
  } catch {
    return s.slice(0, 10);
  }
}
