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
          One-minute volatility for BTC, ETH and SOL and the move that is a 50/50 bet over 1, 5, 15, 30 and 60 minutes (the line the bet form suggests). Add <code>thr</code>, <code>move</code>, <code>left</code> and <code>dur</code> to get the fair chance of Flinch for any line and time left.
        </p>
        <pre className="code">GET {BASE}/api/vol{"\n"}GET {BASE}/api/vol?thr=0.5&amp;move=-0.3&amp;left=120&amp;dur=360</pre>
        <pre className="code out">{vol}</pre>
      </section>

      <section className="sheet">
        <h2>Settlement record</h2>
        <p className="muted small">
          Recently settled bets with each exchange's start and end trade, the median move and the outcome, straight from the resolver's settlement memos. <code>asset</code>, <code>kind</code> (<code>bet</code>, or <code>round</code> for the retired house rounds) and <code>limit</code> (up to 200) are optional.
        </p>
        <pre className="code">GET {BASE}/api/rounds?kind=bet&amp;asset=BTC&amp;limit=50</pre>
        <pre className="code out">{rounds}</pre>
      </section>

      <section className="sheet">
        <h2>Read it from the chain directly</h2>
        <p className="muted small">
          Everything above is also on Solana. Bets are pm-AMM Bet Vaults (program <code>{PROGRAM_ID.toBase58()}</code>) whose resolver is <code>{KEEPER.toBase58()}</code> and whose name reads <code>Flinch BTC 0.150% 5m</code>: a 5-minute window measured from launch, with a line of 0.150% either way. Find them with <code>getProgramAccounts</code> filtered on the resolver at byte 40. Each resolve transaction carries a <code>flinch:v4|vault|market|asset|move|thr=…|win=start-end|median=…|FLINCH|venue=price@sec&gt;price@sec;…</code> memo; call <code>getSignaturesForAddress</code> on the vault or on the resolver to read it.
        </p>
        <p className="muted small">
          Want your own Bet Vaults settled the same way? Set Flinch's resolver as <code>resolver</code>, name the vault in the format above, and send the 0.03 SOL launch deposit to the resolver in the same transaction. The resolver is about four hundred lines in <a href="https://github.com/yuzuru99/flinch/blob/main/keeper/resolver.cjs" target="_blank" rel="noreferrer">resolver.cjs</a>; run your own copy with your own key if you would rather not trust ours.
        </p>
      </section>
    </div>
  );
}
