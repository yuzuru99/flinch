import { useEffect, useMemo, useState } from "react";
import type { Connection } from "@solana/web3.js";
import { KEEPER, USDC_LABEL, explorerAddr, explorerTx } from "./config";
import type { FlinchMarket } from "./lib/data";
import { keeperMemos, type LedgerRow, type SettleRow } from "./lib/onchain";

const fmt = (v: number, d = 2) => v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const sgn = (v: number, d = 2) => `${v >= 0 ? "+" : "−"}${fmt(Math.abs(v), d)}`;
const pct = (v: number) => `${Math.round(v * 100)}%`;

export default function Stats({ conn, markets }: { conn: Connection; markets: FlinchMarket[] }) {
  const [data, setData] = useState<{ ledgers: LedgerRow[]; settles: SettleRow[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const d = await keeperMemos(conn, 4);
        if (!stop) { setData(d); setErr(null); }
      } catch (e) {
        if (!stop) setErr(String((e as Error).message || e));
      }
    };
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => { stop = true; clearInterval(id); };
  }, [conn]);

  const settled = useMemo(() => markets.filter((m) => m.winner).sort((a, b) => a.endTs - b.endTs), [markets]);
  const byAsset = (a: string) => settled.filter((m) => m.asset === a);
  const rate = (xs: FlinchMarket[]) => (xs.length ? xs.filter((m) => m.winner === "flinch").length / xs.length : 0);

  const L = data?.ledgers ?? [];
  const S = data?.settles ?? [];
  const traders = useMemo(() => {
    const t = new Map<string, { rounds: number; pnl: number }>();
    for (const l of L) for (const x of l.traders) {
      const o = t.get(x.id) || { rounds: 0, pnl: 0 };
      o.rounds++; o.pnl += x.pnl; t.set(x.id, o);
    }
    return [...t.entries()].map(([id, v]) => ({ id, ...v })).sort((a, b) => b.pnl - a.pnl);
  }, [L]);
  const trades = L.reduce((a, l) => a + l.trades, 0);
  const volume = L.reduce((a, l) => a + l.volume, 0);
  const kvol = L.reduce((a, l) => a + l.keeperVolume, 0);
  const kpnl = L.reduce((a, l) => a + l.keeperPnl, 0);

  // settlement robustness: how far apart the four exchanges were, and how often one of them alone
  // would have called the round the other way
  const spreads = S.map((s) => { const m = s.venues.map((v) => v.move); return (Math.max(...m) - Math.min(...m)) * 100; }).sort((a, b) => a - b);
  const q = (p: number) => (spreads.length ? spreads[Math.min(spreads.length - 1, Math.floor(p * spreads.length))] : 0);
  const flips = S.filter((s) => s.venues.some((v) => (Math.abs(v.move) >= s.thrPct) !== (s.outcome === "flinch"))).length;

  return (
    <div className="stats">
      <section className="sheet">
        <h1>Stats</h1>
        <p className="lede">
          Everything on this page is read from Solana: the round accounts themselves, and the memos the keeper writes when it settles a round and when it closes the round's books. No database sits in between.
        </p>
        {err && <p className="warn">Could not reach the RPC: {err.slice(0, 120)}</p>}
        <dl className="kpis">
          <div><dt>rounds settled</dt><dd>{fmt(settled.length, 0)}</dd></div>
          <div><dt>Flinch hit rate, BTC</dt><dd>{pct(rate(byAsset("BTC")))}<small> of {byAsset("BTC").length}</small></dd></div>
          <div><dt>Flinch hit rate, SOL</dt><dd>{pct(rate(byAsset("SOL")))}<small> of {byAsset("SOL").length}</small></dd></div>
          <div><dt>traders</dt><dd>{data ? traders.length : "–"}</dd></div>
          <div><dt>trades / volume</dt><dd>{data ? `${trades} / ${fmt(volume, 0)}` : "–"}</dd></div>
          <div><dt>keeper result</dt><dd className={kpnl >= 0 ? "" : "fl"}>{data ? sgn(kpnl) : "–"}</dd></div>
        </dl>
        <p className="muted small">
          Traders and volume exclude the keeper's own price-keeping trades ({fmt(kvol, 0)} {USDC_LABEL} so far). Trader and keeper figures cover the {L.length} rounds whose books are closed on chain; older rounds are being backfilled.
        </p>
      </section>

      <section className="sheet">
        <h2>Is the line fair?</h2>
        <p className="muted small">
          Each round's line is set so Flinch should win half the time. The chart shows the Flinch win rate over the last 50 rounds as the rounds go by; the shaded band is where a fair coin lands 95% of the time.
        </p>
        <Rolling series={[{ name: "BTC", cls: "ink", xs: byAsset("BTC") }, { name: "SOL", cls: "fz", xs: byAsset("SOL") }]} />
      </section>

      <section className="sheet two">
        <div>
          <h2>Do the exchanges agree?</h2>
          <p className="muted small">Settlement uses the median move of Binance, OKX, Coinbase and Kraken. Across {S.length} settled rounds in the keeper's recent history:</p>
          <dl className="kpis small3">
            <div><dt>median spread</dt><dd>{fmt(q(0.5), 1)}<small> bp</small></dd></div>
            <div><dt>95th percentile</dt><dd>{fmt(q(0.95), 1)}<small> bp</small></dd></div>
            <div><dt>one venue alone would flip</dt><dd>{flips}<small> of {S.length}</small></dd></div>
          </dl>
          <p className="muted small">"Flip" counts rounds where at least one exchange, on its own, would have called the other side. Those are the rounds the median protects.</p>
        </div>
        <div>
          <h2>Keeper's books</h2>
          <p className="muted small">The keeper seeds every pool and keeps it priced. Its result per round over the last {Math.min(120, L.length)} closed rounds, newest on the right (red is a loss); the line is the running total over those rounds.</p>
          <Bars rows={L.slice(0, 120).reverse()} />
        </div>
      </section>

      <section className="sheet">
        <h2>Leaderboard</h2>
        {traders.length === 0 ? (
          <p className="muted small">No trader results on chain yet. Be the first: pick a side on the market page.</p>
        ) : (
          <table className="board">
            <thead><tr><th>wallet</th><th>rounds</th><th>result ({USDC_LABEL})</th></tr></thead>
            <tbody>
              {traders.slice(0, 20).map((t, i) => (
                <tr key={t.id}><td>{i + 1}. {t.id}…</td><td>{t.rounds}</td><td className={t.pnl >= 0 ? "fz" : "fl"}>{sgn(t.pnl)}</td></tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted small">Result per round = USDC in and out of the pool plus winning shares held at the deadline. Wallets are shortened to their first eight characters, as the keeper records them.</p>
      </section>

      <section className="sheet">
        <h2>Latest settlements</h2>
        <table className="board">
          <thead><tr><th>round</th><th>line</th><th>Binance</th><th>OKX</th><th>Coinbase</th><th>Kraken</th><th>median</th><th>result</th></tr></thead>
          <tbody>
            {S.slice(0, 12).map((s) => (
              <tr key={s.sig}>
                <td><a href={explorerTx(s.sig)} target="_blank" rel="noreferrer">{s.asset} {new Date(s.blockTime * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}</a></td>
                <td>±{s.thrPct.toFixed(3)}%</td>
                {["binance", "okx", "coinbase", "kraken"].map((v) => {
                  const x = s.venues.find((y) => y.name === v);
                  return <td key={v}>{x ? `${x.move >= 0 ? "+" : "−"}${Math.abs(x.move).toFixed(3)}%` : "–"}</td>;
                })}
                <td>{s.medianMove >= 0 ? "+" : "−"}{Math.abs(s.medianMove).toFixed(3)}%</td>
                <td className={s.outcome === "flinch" ? "fl" : "fz"}>{s.outcome === "flinch" ? "Flinch" : "Freeze"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted small">
          Keeper wallet <a href={explorerAddr(KEEPER.toBase58())} target="_blank" rel="noreferrer">{KEEPER.toBase58().slice(0, 8)}…</a>. Each row links to the settle transaction and its memo.
        </p>
      </section>
    </div>
  );
}

function Rolling({ series }: { series: { name: string; cls: string; xs: FlinchMarket[] }[] }) {
  const W = 1000, H = 220, N = 50;
  const lines = series.map((s) => {
    const pts: [number, number][] = [];
    for (let i = N; i <= s.xs.length; i++) {
      const win = s.xs.slice(i - N, i).filter((m) => m.winner === "flinch").length / N;
      pts.push([i, win]);
    }
    return { ...s, pts };
  });
  const maxI = Math.max(N + 1, ...lines.map((l) => l.pts.length ? l.pts[l.pts.length - 1][0] : 0));
  const X = (i: number) => ((i - N) / Math.max(1, maxI - N)) * W;
  const Y = (v: number) => H - v * H;
  const band = 1.96 * Math.sqrt(0.25 / N);
  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Rolling Flinch win rate against the fair 50% band">
        <rect x="0" y={Y(0.5 + band)} width={W} height={Y(0.5 - band) - Y(0.5 + band)} className="okband" />
        <line x1="0" x2={W} y1={Y(0.5)} y2={Y(0.5)} className="mid" />
        {lines.map((l) => l.pts.length > 1 && (
          <polyline key={l.name} className={`ln ${l.cls}`} points={l.pts.map(([i, v]) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ")} />
        ))}
      </svg>
      <figcaption>
        {lines.map((l) => (
          <span key={l.name} className={l.cls}>■ {l.name}{l.pts.length ? ` ${pct(l.pts[l.pts.length - 1][1])} now` : " (needs 50 rounds)"}</span>
        ))}
        <span className="muted">50% line, 95% band for a fair coin</span>
      </figcaption>
    </figure>
  );
}

function Bars({ rows }: { rows: LedgerRow[] }) {
  if (!rows.length) return <p className="muted small">Waiting for the first closed books.</p>;
  const W = 1000, H = 200;
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.keeperPnl)));
  const bw = W / rows.length;
  let cum = 0;
  const cumPts = rows.map((r, i) => { cum += r.keeperPnl; return [i, cum] as const; });
  const cmax = Math.max(1, ...cumPts.map(([, c]) => Math.abs(c)));
  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Keeper result per round">
        <line x1="0" x2={W} y1={H / 2} y2={H / 2} className="mid" />
        {rows.map((r, i) => {
          const h = (Math.abs(r.keeperPnl) / max) * (H / 2 - 6);
          return <rect key={r.market} x={i * bw + 1} width={Math.max(1, bw - 2)} y={r.keeperPnl >= 0 ? H / 2 - h : H / 2} height={Math.max(1, h)} className={r.keeperPnl >= 0 ? "pos" : "neg"} />;
        })}
        <polyline className="ln ink" points={cumPts.map(([i, c]) => `${(i * bw + bw / 2).toFixed(1)},${(H / 2 - (c / cmax) * (H / 2 - 6)).toFixed(1)}`).join(" ")} />
      </svg>
      <figcaption>
        <span className="ink">― running total, last {rows.length} rounds: {sgn(cum)} {USDC_LABEL}</span>
        <span className="muted">bars scaled to the largest round ({fmt(max)})</span>
      </figcaption>
    </figure>
  );
}
