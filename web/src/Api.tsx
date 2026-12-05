import { useEffect, useState } from "react";
import { KEEPER, PROGRAM_ID } from "./config";

const BASE = typeof window !== "undefined" ? window.location.origin : "https://flinch-taupe.vercel.app";

export default function Api() {
  const [vol, setVol] = useState<string>("loading…");
  const [rounds, setRounds] = useState<string>("loading…");
  useEffect(() => {
    fetch("/api/vol").then((r) => r.json()).then((j) => setVol(JSON.stringify(j, null, 2))).catch((e) => setVol(String(e)));
    fetch("/api/rounds?asset=BTC&limit=1").then((r) => r.json()).then((j) => setRounds(JSON.stringify(j, null, 2))).catch((e) => setRounds(String(e)));
  }, []);
  return (
    <div className="stats api">
      <section className="sheet">
        <h1>Build on Flinch</h1>
        <p className="lede">
          The pieces behind the app are open: a volatility feed that says what move is a coin flip right now, and a settlement record you can read without trusting us. Both endpoints are free, need no key and allow any origin.
        </p>
      </section>

      <section className="sheet">
        <h2>Volatility feed</h2>
        <p className="muted small">
          One-minute volatility for BTC and SOL and the move that is a 50/50 bet over 1, 5, 6 (one Flinch round) and 15 minutes. Add <code>thr</code>, <code>move</code>, <code>left</code> and <code>dur</code> to get the fair odds the keeper prices with.
        </p>
        <pre className="code">GET {BASE}/api/vol{"\n"}GET {BASE}/api/vol?thr=0.5&amp;move=-0.3&amp;left=120&amp;dur=360</pre>
        <pre className="code out">{vol}</pre>
      </section>

      <section className="sheet">
        <h2>Settlement record</h2>
        <p className="muted small">
          Recently settled rounds with each exchange's start and end trade, the median move and the outcome, straight from the keeper's settlement memos. <code>asset</code> and <code>limit</code> (up to 200) are optional.
        </p>
        <pre className="code">GET {BASE}/api/rounds?asset=BTC&amp;limit=50</pre>
        <pre className="code out">{rounds}</pre>
      </section>

      <section className="sheet">
        <h2>Read it from the chain directly</h2>
        <p className="muted small">
          Everything above is also on Solana. Call <code>getSignaturesForAddress</code> on the keeper <code>{KEEPER.toBase58()}</code>: settle transactions carry a <code>flinch:v3|market|asset|thr|median_move|outcome|venue=start@sec&gt;end@sec;…</code> memo, and each closed round gets a <code>flinch:ledger:v1|market|…|trades|vol|keeper|t=wallet:result,…</code> memo. Rounds are pm-AMM markets (program <code>{PROGRAM_ID.toBase58()}</code>) whose name reads <code>Flinch BTC 0.523% 6m L60</code> (a 6-minute round whose entries close 60 s before the end; the on-chain end_ts is the entry cutoff).
        </p>
        <p className="muted small">
          Want your own pm-AMM markets settled the same way? The keeper's resolver is a few hundred lines in <a href="https://github.com/yuzuru99/flinch/blob/main/keeper/keeper.cjs" target="_blank" rel="noreferrer">keeper.cjs</a>: point it at your markets and it settles them from the four-exchange median with the same memo proof.
        </p>
      </section>
    </div>
  );
}
