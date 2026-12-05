import { useEffect, useState } from "react";
import { KEEPER, PROGRAM_ID } from "./config";

const BASE = typeof window !== "undefined" ? window.location.origin : "https://flinch-taupe.vercel.app";

export default function Api() {
  const [vol, setVol] = useState<string>("loading…");
  const [rounds, setRounds] = useState<string>("loading…");
  useEffect(() => {
    fetch("/api/vol").then((r) => r.json()).then((j) => setVol(JSON.stringify(j, null, 2))).catch((e) => setVol(String(e)));
    fetch("/api/rounds?kind=bet&limit=1").then((r) => r.json()).then((j) => setRounds(JSON.stringify(j, null, 2))).catch((e) => setRounds(String(e)));
  }, []);
  return (
    <div className="stats api">
      <section className="sheet">
        <h1>Build on Flinch</h1>
        <p className="lede">
          Flinch is a resolver for pm-AMM Bet Vaults: point a vault's resolver at Flinch and it launches, resolves and settles it from four exchanges, with every price on-chain. Around it: a Solana Action for every bet, a volatility feed that says what move is a coin flip right now, and a settlement record. All free, no key, any origin.
        </p>
      </section>

      <section className="sheet">
        <h2>Use Flinch as your resolver</h2>
        <p className="muted small">
          Any app or community can open bets that Flinch settles. Create a Bet Vault with Flinch as <code>resolver</code>, a name in the form <code>Flinch &lt;BTC|ETH|SOL&gt; &lt;line&gt;% &lt;minutes&gt;m</code>, a market duration of minutes × 60 + 60 seconds, a void grace of at least 600 seconds, and send the 0.03 SOL launch deposit to the resolver in the same transaction. Flinch launches it when staking closes (or returns the deposit if it can't start), resolves it from the median move of Binance, OKX, Coinbase and Kraken, and settles it. Players claim from the vault; nothing passes through Flinch.
        </p>
        <pre className="code">{`import { PmAmmClient, randomU48, deriveBetVaultPda } from "@pm-amm/sdk";
const RESOLVER = new PublicKey("${KEEPER.toBase58()}");
const vaultId = randomU48(), vault = deriveBetVaultPda(PROGRAM_ID, vaultId);
tx.add(
  await client.ix.initializeBetVault({
    authority: me, vaultId, name: "Flinch BTC 0.700% 15m",
    commitDurationSecs: 3600,            // staking open for an hour
    marketDurationSecs: 15 * 60 + 60,    // the window + launch slack
    minTotal: 1_000_000, lpBps: 0, resolver: RESOLVER, voidGraceSecs: 3600,
    allowlist: [],                       // or [me, opponent] for a 1v1
  }),
  await client.ix.betCommit({ signer: me, betVault: vault, side: "yes", amount: 5_000_000 }),
  SystemProgram.transfer({ fromPubkey: me, toPubkey: RESOLVER, lamports: 30_000_000 }),
);`}</pre>
        <p className="muted small">
          Your vault then has a Flinch page at <code>{BASE}/b/&lt;vault&gt;</code> and a Blink. Run your own resolver instead with <a href="https://github.com/yuzuru99/flinch/blob/main/keeper/resolver.cjs" target="_blank" rel="noreferrer">resolver.cjs</a> and your own key.
        </p>
      </section>

      <section className="sheet">
        <h2>Blinks (Solana Actions)</h2>
        <p className="muted small">
          Every bet is a Solana Action. Blink clients resolve <code>{BASE}/b/&lt;vault&gt;</code> through <a href="/actions.json">actions.json</a>; GET returns the question, the pot and the stake buttons, POST with <code>{`{"account": "<wallet>"}`}</code> returns the stake transaction (stake + 1% fee) for that wallet to sign. 1v1 challenges refuse every wallet but the invited one.
        </p>
        <pre className="code">GET  {BASE}/api/actions/bet?b=&lt;vault&gt;{"\n"}POST {BASE}/api/actions/bet?b=&lt;vault&gt;&amp;side=flinch|freeze&amp;amount=5</pre>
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
