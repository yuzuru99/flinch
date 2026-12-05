import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAnchorWallet, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { AnchorProvider } from "@anchor-lang/core";
import { PmAmmClient, mapAnchorError } from "@pm-amm/sdk";
import { PublicKey } from "@solana/web3.js";
import { ASSETS, CLUSTER, FAUCET, LAUNCH_DEPOSIT_SOL, PROGRAM_ID, RESOLVER, USDC_LABEL, USDC_MINT, explorerAddr, explorerTx, type Asset } from "./config";
import { verifyProof, type Verdict } from "./lib/verify";
import { fetchTicks, priceBefore, readClient, usdcBalance, type Tick } from "./lib/data";
import {
  CREATOR_LAUNCH_AFTER, DEPOSIT_SHARE_SOL, splitsDeposit, createIxs, fee, fetchBets, fetchProof, fetchStakes, joinIxs, marketTimes, payout, phaseOf, scanBets,
  type Bet, type MarketTimes, type Phase, type Proof, type Side, type Stake,
} from "./lib/bets";
import IceChart from "./IceChart";
import Settings from "./Settings";
import { stamp as stampSfx } from "./lib/sfx";
import Stats from "./Stats";
import Api from "./Api";

// Countdown on Solana's clock: a phone that runs fast or slow would otherwise show the wrong time.
let clockOffset = 0;
const nowSec = () => Math.floor(Date.now() / 1000 + clockOffset);
const fmt = (v: number, d = 2) => v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const usd = (raw: number) => fmt(raw / 1e6);
const clock = (s: number) => {
  s = Math.max(0, Math.floor(s));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const hhmm = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
const when = (ts: number) => {
  const d = new Date(ts * 1000), today = new Date();
  return d.toDateString() === today.toDateString() ? hhmm(ts) : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${hhmm(ts)}`;
};
const shortKey = (k: string) => `${k.slice(0, 4)}…${k.slice(-4)}`;
const sideName = (s: Side) => (s === "flinch" ? "Flinch" : "Freeze");
const question = (b: Bet) => `Will ${b.asset} move ${b.thrPct.toFixed(3)}% either way within ${b.minutes} minutes?`;
// shared links are /b/<vault> (a path, so Blink clients can map it to the Action); inside the app
// everything stays on hash routes
const betUrl = (key: string) => `${location.origin}/b/${key}`;
const actionUrl = (key: string) => `${location.origin}/api/actions/bet?b=${key}`;
const blinkUrl = (key: string) => `https://dial.to/?action=${encodeURIComponent(`solana-action:${actionUrl(key)}`)}${CLUSTER === "devnet" ? "&cluster=devnet" : ""}`;
if (/^\/b\/[1-9A-HJ-NP-Za-km-z]{32,44}\/?$/.test(location.pathname)) {
  history.replaceState(null, "", `/#b/${location.pathname.split("/")[2]}`);
}

type Toast = { kind: "ok" | "err" | "info"; text: string; sig?: string } | null;
type Route = { page: "home" } | { page: "bet"; key: string } | { page: "stats" } | { page: "api" };
const routeOf = (): Route => {
  const h = location.hash;
  if (h.startsWith("#b/")) return { page: "bet", key: h.slice(3) };
  if (h === "#stats") return { page: "stats" };
  if (h === "#api") return { page: "api" };
  return { page: "home" };
};

export default function App() {
  const { connection } = useConnection();
  const wallet = useWallet();
  const anchorWallet = useAnchorWallet();
  const reader = useMemo(() => readClient(connection), [connection]);
  const signer = useMemo(
    () => (anchorWallet ? PmAmmClient.fromProvider(new AnchorProvider(connection, anchorWallet, { commitment: "confirmed" }), PROGRAM_ID, USDC_MINT) : null),
    [connection, anchorWallet],
  );

  const [route, setRoute] = useState<Route>(routeOf);
  useEffect(() => {
    const on = () => { setRoute(routeOf()); window.scrollTo(0, 0); };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);

  const [now, setNow] = useState(nowSec());
  useEffect(() => { const id = setInterval(() => setNow(nowSec()), 500); return () => clearInterval(id); }, []);
  useEffect(() => {
    const sync = async () => {
      try {
        const t0 = Date.now();
        const bt = await connection.getBlockTime(await connection.getSlot("confirmed"));
        if (bt == null) return;
        const off = bt - (t0 + Date.now()) / 2000;
        clockOffset = Math.abs(off) > 2 ? off : 0;
      } catch { /* keep */ }
    };
    sync();
    const id = setInterval(sync, 300_000);
    return () => clearInterval(id);
  }, [connection]);

  // ---------- bets ----------
  const [bets, setBets] = useState<Bet[]>([]);
  const [mt, setMt] = useState<Record<string, MarketTimes>>({});
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const betsRef = useRef(bets);
  betsRef.current = bets;
  const merge = useCallback((incoming: Bet[]) => {
    setBets((prev) => {
      const map = new Map(prev.map((b) => [b.key, b]));
      for (const b of incoming) map.set(b.key, b);
      return [...map.values()].sort((a, b) => b.commitEnd - a.commitEnd);
    });
  }, []);
  const loadAll = useCallback(async () => {
    try {
      const all = await scanBets(reader);
      merge(all);
      setMt(await marketTimes(reader, all.filter((b) => b.market)));
      setLoadErr(null);
    } catch (e) {
      setLoadErr(String((e as Error).message || e));
    }
  }, [reader, merge]);
  // bets that can still change are re-read every 5 s; the whole list every 30 s
  const refreshActive = useCallback(async () => {
    const t = nowSec();
    const active = betsRef.current.filter((b) => !b.settled && !b.voided && b.commitEnd > t - 3 * 86400);
    if (!active.length) return;
    try {
      const fresh = await fetchBets(reader, active.map((b) => b.pda));
      merge(fresh);
      const times = await marketTimes(reader, fresh.filter((b) => b.market));
      setMt((m) => ({ ...m, ...times }));
    } catch { /* next tick */ }
  }, [reader, merge]);
  useEffect(() => {
    loadAll();
    const a = setInterval(() => { if (!document.hidden) loadAll(); }, 30_000);
    const b = setInterval(() => { if (!document.hidden) refreshActive(); }, 5_000);
    return () => { clearInterval(a); clearInterval(b); };
  }, [loadAll, refreshActive]);

  // a bet opened by link that isn't in the scan window yet (or at all)
  useEffect(() => {
    if (route.page !== "bet") return;
    if (betsRef.current.some((b) => b.key === route.key)) return;
    let pk: PublicKey;
    try { pk = new PublicKey(route.key); } catch { return; }
    fetchBets(reader, [pk]).then(async (r) => { merge(r); setMt(await marketTimes(reader, r)); }).catch(() => {});
  }, [route, reader, merge]);

  // ---------- wallet ----------
  const [usdc, setUsdc] = useState<number | null>(null);
  const [sol, setSol] = useState<number | null>(null);
  const [stakes, setStakes] = useState<Stake[]>([]);
  const loadWallet = useCallback(async () => {
    if (!wallet.publicKey) { setUsdc(null); setSol(null); setStakes([]); return; }
    try {
      setUsdc(await usdcBalance(connection, wallet.publicKey));
      setSol((await connection.getBalance(wallet.publicKey)) / 1e9);
      setStakes(await fetchStakes(reader, wallet.publicKey, betsRef.current));
    } catch { /* next tick */ }
  }, [wallet.publicKey, connection, reader]);
  const betKeys = bets.map((b) => b.key).join(",");
  useEffect(() => { loadWallet(); }, [loadWallet, betKeys]);
  useEffect(() => { const id = setInterval(() => { if (!document.hidden) loadWallet(); }, 15_000); return () => clearInterval(id); }, [loadWallet]);

  // ---------- actions ----------
  const [toast, setToast] = useState<Toast>(null);
  const [busy, setBusy] = useState<string | null>(null);
  async function act(label: string, fn: () => Promise<string>, after?: () => void) {
    setBusy(label);
    setToast({ kind: "info", text: `${label}… confirm in your wallet` });
    try {
      const sig = await fn();
      setToast({ kind: "ok", text: `${label}: done`, sig });
      setTimeout(() => setToast((t) => (t && t.sig === sig ? null : t)), 9000);
      after?.();
      setTimeout(() => { loadAll(); loadWallet(); }, 1500);
    } catch (e) {
      const mapped = (() => { try { const m = mapAnchorError(e); return m ? `${m.name}${m.msg ? `: ${m.msg}` : ""}` : null; } catch { return null; } })();
      setToast({ kind: "err", text: `${label} failed: ${(mapped || String((e as Error).message || e)).slice(0, 160)}` });
    } finally {
      setBusy(null);
    }
  }
  async function create(p: { asset: Asset; thrPct: number; minutes: number; startsInSecs: number; side: Side; amount: number; opponent?: PublicKey }) {
    if (!signer || !wallet.publicKey) return;
    const { pda, ixs } = await createIxs(signer, wallet.publicKey, p);
    await act(`Open a ${sideName(p.side)} bet for ${usd(p.amount)} ${USDC_LABEL}`, () => signer.sendIxs(ixs), () => {
      fetchBets(reader, [pda]).then(merge).catch(() => {});
      location.hash = `#b/${pda.toBase58()}`;
    });
  }
  async function join(b: Bet, side: Side, amount: number) {
    if (!signer || !wallet.publicKey) return;
    const ixs = await joinIxs(signer, wallet.publicKey, b, side, amount, stakes.some((x) => x.bet.key === b.key));
    await act(`Stake ${usd(amount)} ${USDC_LABEL} on ${sideName(side)}`, () => signer.sendIxs(ixs));
  }
  const claim = (b: Bet, label: string) => signer && act(label, () => signer.send.claimBet(b.pda));
  const refund = (b: Bet) => signer && act("Refund stake", () => signer.send.refundBet(b.pda));
  const launch = (b: Bet) => signer && act("Start the bet", () => signer.send.launchBetVault(b.pda).then((r) => r.signature));
  const voidIt = (b: Bet) => signer && act("Cancel and refund", () => signer.send.voidBetVault(b.pda));

  async function faucet() {
    if (!FAUCET || !wallet.publicKey) return;
    setBusy("faucet");
    try {
      const r = await fetch(FAUCET, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: wallet.publicKey.toBase58() }) });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || `faucet ${r.status}`);
      setToast({ kind: "ok", text: `1,000 ${USDC_LABEL} on the way${b.sol ? ` + ${b.sol} SOL` : ""}`, sig: b.signature });
      setTimeout(loadWallet, 2500);
    } catch (e) {
      setToast({ kind: "err", text: String((e as Error).message || e) });
    } finally {
      setBusy(null);
    }
  }

  const me = wallet.publicKey?.toBase58() ?? null;
  const ctx: Ctx = { now, mt, me, usdc, sol, busy: !!busy, connected: !!wallet.publicKey, stakes, join, claim, refund, launch, voidIt };

  return (
    <div className="app">
      <header className="top">
        <a className="brand" href="#" aria-label="Flinch home">
          <span className="word">flinch</span>
          <span className="tag">bet on calm or chaos</span>
        </a>
        <span className={`stamp ${CLUSTER}`}>{CLUSTER === "devnet" ? "devnet" : "mainnet"}</span>
        <nav className="pages" aria-label="Pages">
          <a href="#" className={route.page === "home" || route.page === "bet" ? "on" : ""}>Bets</a>
          <a href="#stats" className={route.page === "stats" ? "on" : ""}>Stats</a>
          <a href="#api" className={route.page === "api" ? "on" : ""}>API</a>
        </nav>
        <div className="grow" />
        {wallet.publicKey && usdc != null && <span className="bal">{fmt(usdc)} <small>{USDC_LABEL}</small></span>}
        {FAUCET && wallet.publicKey && <button className="link" onClick={faucet} disabled={busy === "faucet"}>Get test {USDC_LABEL}</button>}
        <Settings />
        <WalletMultiButton />
      </header>

      {route.page === "stats" && <Stats conn={connection} />}
      {route.page === "api" && <Api />}
      {route.page === "home" && <Home bets={bets} ctx={ctx} onCreate={create} />}
      {route.page === "bet" && <BetPage bet={bets.find((b) => b.key === route.key)} betKey={route.key} ctx={ctx} />}

      <footer>
        <span>
          Bets are pm-AMM Bet Vaults (program <a href={explorerAddr(PROGRAM_ID.toBase58())} target="_blank" rel="noreferrer">GV1F…N16y</a>); players fund every pot, and Flinch's resolver{" "}
          <a href={explorerAddr(RESOLVER.toBase58())} target="_blank" rel="noreferrer">{shortKey(RESOLVER.toBase58())}</a> launches and settles them.{" "}
          <a href="https://github.com/yuzuru99/flinch" target="_blank" rel="noreferrer">Source on GitHub</a>.
        </span>
        {loadErr && <span className="err">RPC: {loadErr.slice(0, 80)}</span>}
      </footer>

      {toast && (
        <div className={`toast ${toast.kind}`} role="status" onClick={() => setToast(null)}>
          <span>{toast.text}</span>
          {toast.sig && <a href={explorerTx(toast.sig)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>View transaction</a>}
        </div>
      )}
    </div>
  );
}

type Ctx = {
  now: number; mt: Record<string, MarketTimes>; me: string | null; usdc: number | null; sol: number | null; busy: boolean; connected: boolean;
  stakes: Stake[];
  join: (b: Bet, side: Side, amount: number) => void;
  claim: (b: Bet, label: string) => void; refund: (b: Bet) => void; launch: (b: Bet) => void; voidIt: (b: Bet) => void;
};

// ================================================================== home
function Home({ bets, ctx, onCreate }: { bets: Bet[]; ctx: Ctx; onCreate: (p: Parameters<typeof CreateCard>[0]["onCreate"] extends (a: infer A) => unknown ? A : never) => void }) {
  const { now, mt, me } = ctx;
  const open = bets.filter((b) => phaseOf(b, now, mt[b.key]) === "staking" && (!b.allowlist.length || (me != null && b.allowlist.includes(me)))).sort((a, b) => a.commitEnd - b.commitEnd);
  const live = bets.filter((b) => ["starting", "live", "settling"].includes(phaseOf(b, now, mt[b.key])));
  const done = bets.filter((b) => b.settled).sort((a, b) => b.commitEnd - a.commitEnd).slice(0, 8);
  return (
    <main className="home">
      <section className="hero">
        <h1>Bet on calm or chaos.</h1>
        <p className="lede">
          Pick a coin and a window. <b className="fl">Flinch</b> wins if the price moves the line or more, up or down; <b className="fz">Freeze</b> wins if it stays inside. Challenge a friend with a link or open the bet to anyone. Every pot is the players' money, and the result is the median of four exchanges, written on-chain.
        </p>
      </section>

      <CreateCard ctx={ctx} onCreate={onCreate} open={open} />

      <MyBets ctx={ctx} />

      <section className="bets">
        <h2>Open bets</h2>
        {open.length === 0 ? <p className="muted small">No open bets right now. Make one above and share the link.</p> : <BetList bets={open} ctx={ctx} />}
      </section>

      {live.length > 0 && (
        <section className="bets">
          <h2>Running</h2>
          <BetList bets={live} ctx={ctx} />
        </section>
      )}

      {done.length > 0 && (
        <section className="bets">
          <h2>Results</h2>
          <BetList bets={done} ctx={ctx} />
        </section>
      )}

      <section className="rules">
        <h2>How a bet works</h2>
        <div className="cols">
          <p>
            The creator picks a coin, a window (5 to 60 minutes) and a line, suggested as the move that is a coin flip over that window right now. They stake on a side and send a 0.03 SOL launch deposit that pays the bet's Solana rent. Staking stays open until the start time; a challenge can be locked to one wallet.
          </p>
          <p>
            At the start time Flinch launches the bet, and the window begins. If one side has no stake, the bet never starts: every stake is refunded 1:1 and the deposit goes back to the creator. The winners split the whole pot in proportion to their stakes; Flinch takes a 1% fee on each stake.
          </p>
          <p>
            The move is the median of Binance, OKX, Coinbase and Kraken, each from its last trade before the first second to its last trade before the last. Three must report. The resolve transaction carries every price and second, so anyone can check it. If Flinch never resolves, anyone can cancel the bet an hour after it ends and every stake comes back.
          </p>
        </div>
      </section>
    </main>
  );
}

function BetList({ bets, ctx }: { bets: Bet[]; ctx: Ctx }) {
  const { now, mt } = ctx;
  return (
    <ul className="betlist">
      {bets.map((b) => {
        const ph = phaseOf(b, now, mt[b.key]);
        const t = mt[b.key];
        const status =
          ph === "staking" ? `starts in ${clock(b.commitEnd - now)}` :
          ph === "starting" ? "starting…" :
          ph === "live" && t ? `ends in ${clock(t.start + b.minutes * 60 - now)}` :
          ph === "settling" ? "settling…" :
          ph === "settled" ? (b.winner === "flinch" ? "flinched" : "froze") :
          ph === "refund" ? "didn't start" : "cancelled";
        return (
          <li key={b.key} className={`ph-${ph} ${b.winner ?? ""}`}>
            <a href={`#b/${b.key}`}>
              <span className="q"><b>{b.asset}</b> ±{b.thrPct.toFixed(3)}% in {b.minutes} min{b.allowlist.length ? <small className="pill">1v1</small> : null}</span>
              <span className="pot"><em className="fl">{usd(b.yes)}</em> / <em className="fz">{usd(b.no)}</em></span>
              <span className="st">{status}</span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}

function MyBets({ ctx }: { ctx: Ctx }) {
  const { stakes, now } = ctx;
  if (!ctx.connected || stakes.length === 0) return null;
  const sorted = [...stakes].sort((a, b) => b.bet.commitEnd - a.bet.commitEnd);
  return (
    <section className="bets mine">
      <h2>Your bets</h2>
      <ul className="betlist">
        {sorted.map((s) => {
          const b = s.bet, ph = phaseOf(b, now, ctx.mt[b.key]);
          return (
            <li key={b.key} className={`ph-${ph}`}>
              <a href={`#b/${b.key}`}>
                <span className="q"><b>{b.asset}</b> ±{b.thrPct.toFixed(3)}% in {b.minutes} min</span>
                <span className="pot">
                  {s.flinch > 0 && <em className="fl">{usd(s.flinch)} Flinch</em>}{s.flinch > 0 && s.freeze > 0 && " + "}
                  {s.freeze > 0 && <em className="fz">{usd(s.freeze)} Freeze</em>}
                </span>
                <span className="st"><StakeAction s={s} ctx={ctx} compact /></span>
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The one thing a staker can do right now with a bet, if anything. */
function StakeAction({ s, ctx, compact }: { s: Stake; ctx: Ctx; compact?: boolean }) {
  const b = s.bet, { now, mt, me, busy } = ctx, t = mt[b.key];
  const ph = phaseOf(b, now, t);
  const stop = (f: () => void) => (e: React.MouseEvent) => { e.preventDefault(); e.stopPropagation(); f(); };
  if (ph === "settled" && b.winner) {
    const w = b.winner === "flinch" ? s.flinch : s.freeze;
    return w > 0
      ? <button className="claim" disabled={busy} onClick={stop(() => ctx.claim(b, "Claim winnings"))}>Claim {usd(payout(b, b.winner, w))}</button>
      : <button className="ghost" disabled={busy} onClick={stop(() => ctx.claim(b, "Close lost stake"))} title="Closes the stake account and returns its rent">{compact ? "lost · close" : "Lost. Close the stake to get its rent back"}</button>;
  }
  if (ph === "void") return <button className="claim" disabled={busy} onClick={stop(() => ctx.claim(b, "Refund stake"))}>Refund</button>;
  if (ph === "refund") return <button className="claim" disabled={busy} onClick={stop(() => ctx.refund(b))}>Refund</button>;
  // Flinch launches within seconds; if it hasn't, the creator can start the bet themselves
  if (ph === "starting" && b.creator === me && now > b.commitEnd + CREATOR_LAUNCH_AFTER) {
    return <button className="claim" disabled={busy} onClick={stop(() => ctx.launch(b))}>Start it now</button>;
  }
  if (b.launched && !b.settled && t && now > t.end + b.voidGrace) {
    return <button className="claim" disabled={busy} onClick={stop(() => ctx.voidIt(b))}>Cancel and refund</button>;
  }
  const label = ph === "staking" ? `starts in ${clock(b.commitEnd - now)}` : ph === "starting" ? "starting…" : ph === "live" && t ? `ends in ${clock(t.start + b.minutes * 60 - now)}` : "settling…";
  return <small className="muted">{label}</small>;
}

// ================================================================== create
const MINUTES = [5, 15, 30, 60];
const STARTS = [{ s: 120, l: "2 min" }, { s: 600, l: "10 min" }, { s: 3600, l: "1 hour" }, { s: 86400, l: "1 day" }];

function CreateCard({ ctx, onCreate, open }: { ctx: Ctx; open: Bet[]; onCreate: (p: { asset: Asset; thrPct: number; minutes: number; startsInSecs: number; side: Side; amount: number; opponent?: PublicKey }) => void }) {
  const [asset, setAsset] = useState<Asset>("BTC");
  const [minutes, setMinutes] = useState(5);
  const [startsIn, setStartsIn] = useState(600);
  const [side, setSide] = useState<Side>("flinch");
  const [amount, setAmount] = useState("10");
  const [line, setLine] = useState("");
  const [lineEdited, setLineEdited] = useState(false);
  const [who, setWho] = useState<"anyone" | "wallet">("anyone");
  const [opp, setOpp] = useState("");
  const [vol, setVol] = useState<Record<string, number> | null>(null); // sigma 1m (fraction) per asset

  useEffect(() => {
    let gone = false;
    const load = () => fetch("/api/vol").then((r) => r.json()).then((j) => {
      if (gone) return;
      const out: Record<string, number> = {};
      for (const [a, v] of Object.entries(j.assets as Record<string, { sigma1mPct: number }>)) out[a] = v.sigma1mPct / 100;
      setVol(out);
    }).catch(() => {});
    load();
    const id = setInterval(load, 60_000);
    return () => { gone = true; clearInterval(id); };
  }, []);
  const suggested = vol?.[asset] ? 0.59 * vol[asset] * Math.sqrt(minutes) * 100 : null;
  useEffect(() => { if (!lineEdited && suggested) setLine(suggested.toFixed(3)); }, [suggested, lineEdited]);

  const amt = Number(amount), thr = Number(line);
  let oppKey: PublicKey | undefined, oppErr = "";
  if (who === "wallet") {
    try { oppKey = new PublicKey(opp.trim()); if (oppKey.toBase58() === ctx.me) oppErr = "That's your own wallet."; } catch { oppErr = opp ? "Not a Solana address." : "Paste your opponent's wallet."; }
  }
  const raw = Math.floor(amt * 1e6);
  const problems = [
    !ctx.connected && "Connect a wallet to open a bet.",
    !(amt >= 1) && `Stake at least 1 ${USDC_LABEL}.`,
    ctx.usdc != null && amt + fee(raw) / 1e6 > ctx.usdc + 1e-9 && `Not enough ${USDC_LABEL}.`,
    ctx.sol != null && ctx.sol < LAUNCH_DEPOSIT_SOL + 0.012 && `You need about ${(LAUNCH_DEPOSIT_SOL + 0.012).toFixed(3)} SOL for the deposit and rent.`,
    !(thr >= 0.01 && thr <= 20) && "Set a line between 0.01% and 20%.",
    who === "wallet" && oppErr,
  ].filter(Boolean) as string[];

  return (
    <section className="create" aria-label="Open a bet">
      <h2>Open a bet</h2>
      <div className="grid">
        <fieldset className="seg"><legend>Coin</legend>
          {ASSETS.map((a) => <button key={a} type="button" aria-pressed={asset === a} onClick={() => { setAsset(a); setLineEdited(false); }}>{a}</button>)}
        </fieldset>
        <fieldset className="seg"><legend>Window</legend>
          {MINUTES.map((m) => <button key={m} type="button" aria-pressed={minutes === m} onClick={() => { setMinutes(m); setLineEdited(false); }}>{m} min</button>)}
        </fieldset>
        <label className="fld"><span>Line (move, either way)</span>
          <span className="inp"><input inputMode="decimal" value={line} onChange={(e) => { setLine(e.target.value.replace(/[^0-9.]/g, "")); setLineEdited(true); }} /><i>%</i></span>
          <small className="muted">{suggested ? `${suggested.toFixed(3)}% is a coin flip over ${minutes} min right now${lineEdited ? "" : " (set for you)"}` : "Loading volatility…"}</small>
        </label>
        <fieldset className="seg"><legend>Starts in</legend>
          {STARTS.map((x) => <button key={x.s} type="button" aria-pressed={startsIn === x.s} onClick={() => setStartsIn(x.s)}>{x.l}</button>)}
        </fieldset>
      </div>

      <div className="pick">
        <button type="button" className={`key flinch ${side === "flinch" ? "on" : ""}`} aria-pressed={side === "flinch"} onClick={() => setSide("flinch")}>
          <b>Flinch</b><small>it moves {line || "…"}% or more</small>
        </button>
        <div className="mid">
          <label className="amt"><input aria-label="Stake" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} /><span>{USDC_LABEL}</span></label>
          <div className="chips">{[5, 10, 25, 50].map((v) => <button key={v} type="button" className="chip" onClick={() => setAmount(String(v))}>{v}</button>)}</div>
        </div>
        <button type="button" className={`key freeze ${side === "freeze" ? "on" : ""}`} aria-pressed={side === "freeze"} onClick={() => setSide("freeze")}>
          <b>Freeze</b><small>it stays inside</small>
        </button>
      </div>

      <div className="who">
        <fieldset className="seg"><legend>Who can take the other side</legend>
          <button type="button" aria-pressed={who === "anyone"} onClick={() => setWho("anyone")}>Anyone with the link</button>
          <button type="button" aria-pressed={who === "wallet"} onClick={() => setWho("wallet")}>One wallet</button>
        </fieldset>
        {who === "wallet" && <input className="opp" placeholder="Opponent's wallet address" value={opp} onChange={(e) => setOpp(e.target.value)} />}
      </div>

      {who === "anyone" && (() => {
        // the same question already open to anyone: joining it costs no deposit, and bets that share a vault share its rent
        const same = open.filter((x) => x.asset === asset && x.minutes === minutes && !x.allowlist.length && x.commitEnd - ctx.now > 60 && x.creator !== ctx.me);
        if (!same.length) return null;
        const x = same[0];
        return (
          <p className="samebet small">
            A {x.asset} {x.minutes}-minute bet is already open: line ±{x.thrPct.toFixed(3)}%, starts in {clock(x.commitEnd - ctx.now)}, pot {usd(x.yes + x.no)} {USDC_LABEL}.{" "}
            <a href={`#b/${x.key}`}>Join it instead</a> and skip the {LAUNCH_DEPOSIT_SOL} SOL deposit.
          </p>
        );
      })()}

      <p className="cost small">
        You stake {fmt(amt || 0)} {USDC_LABEL} on <b className={side === "flinch" ? "fl" : "fz"}>{sideName(side)}</b> plus a {fmt(fee(raw) / 1e6)} fee, and send a {LAUNCH_DEPOSIT_SOL} SOL launch deposit that pays the bet's rent. {who === "wallet" ? `Your opponent pays you back half of it when they accept. ` : ""}After the bet settles, half of the bet's app fees come back to you in SOL, up to the whole deposit. If nobody takes the other side, your stake and the deposit come back.
      </p>
      {problems.length > 0 && <p className="warn small">{problems[0]}</p>}
      <button className={`cta ${side}`} disabled={problems.length > 0 || ctx.busy} onClick={() => onCreate({ asset, thrPct: thr, minutes, startsInSecs: startsIn, side, amount: raw, opponent: oppKey })}>
        Open the bet and get the link
      </button>
    </section>
  );
}

const VENUE_NAME: Record<string, string> = { binance: "Binance", okx: "OKX", coinbase: "Coinbase", kraken: "Kraken" };

// ================================================================== bet page
function BetPage({ bet: b, betKey, ctx }: { bet: Bet | undefined; betKey: string; ctx: Ctx }) {
  const { now, mt, me } = ctx;
  const t = b ? mt[b.key] : undefined;
  const ph: Phase | null = b ? phaseOf(b, now, t) : null;
  const mine = b ? ctx.stakes.find((s) => s.bet.key === b.key) : undefined;

  // prices for the chart: from 45 s before the start
  const [ticks, setTicks] = useState<Tick[]>([]);
  const startTs = t?.start ?? null, endTs = t && b ? t.start + b.minutes * 60 : null;
  useEffect(() => {
    if (!b || startTs == null) return;
    let gone = false, have: Tick[] = [];
    // the whole window once (a 60-minute bet is several pages), then only the seconds since the last tick
    const load = async () => {
      try {
        const from = have.length ? have[have.length - 1].t : startTs - 45;
        const k = await fetchTicks(b.asset, from, endTs ? Math.min(nowSec(), endTs + 2) : nowSec());
        if (gone) return;
        const last = have.length ? have[have.length - 1].t : -Infinity;
        have = have.concat(k.filter((x) => x.t > last));
        setTicks(have);
      } catch { /* retry */ }
    };
    load();
    const id = setInterval(() => { if (endTs && nowSec() < endTs + 5) load(); }, 2000);
    return () => { gone = true; clearInterval(id); };
  }, [b?.key, b?.asset, startTs, endTs]); // eslint-disable-line react-hooks/exhaustive-deps

  const [proof, setProof] = useState<Proof | null>(null);
  const { connection } = useConnection();
  useEffect(() => {
    if (!b?.settled) return;
    fetchProof(connection, b).then(setProof).catch(() => {});
  }, [b?.settled, b?.key, connection]); // eslint-disable-line react-hooks/exhaustive-deps

  const lastStamp = useRef<string | null>(null);
  useEffect(() => {
    if (b?.settled && b.winner && lastStamp.current !== b.key) { if (lastStamp.current !== null) stampSfx(b.winner); lastStamp.current = b.key; }
    else if (b && lastStamp.current === null) lastStamp.current = b.settled ? b.key : "";
  }, [b?.settled, b?.winner, b?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  const [copied, setCopied] = useState(false);
  if (!b) {
    return (
      <main className="betpage">
        <p className="muted">Loading bet {shortKey(betKey)}… If it doesn't appear, check the link.</p>
        <p><a href="#">Back to all bets</a></p>
      </main>
    );
  }
  const startPx = startTs != null ? priceBefore(ticks, startTs) : null;
  const allowed = !b.allowlist.length || (me != null && b.allowlist.includes(me));
  const status =
    ph === "staking" ? `Staking closes and the window starts in ${clock(b.commitEnd - now)} (${when(b.commitEnd)}).` :
    ph === "starting" ? (now > b.commitEnd + CREATOR_LAUNCH_AFTER ? `Flinch hasn't started it yet. The creator can start it for ${clock(b.marketEnd - 300 - now)} more; after that every stake can be refunded.` : "Starting: Flinch is launching the bet.") :
    ph === "live" && endTs ? `Window runs until ${hhmm(endTs)}. ${clock(endTs - now)} left.` :
    ph === "settling" ? "Window over. Flinch is reading the four exchanges." :
    ph === "settled" ? `${b.winner === "flinch" ? "Flinched" : "Froze"}. Winners split ${usd(b.payoutPool)} ${USDC_LABEL}.` :
    ph === "refund" ? "This bet didn't start: one side had no stake. Every stake can be refunded." :
    "Cancelled. Every stake can be refunded.";
  const share = betUrl(b.key);
  const xText = `${question(b)} I'm on ${mine ? (mine.flinch >= mine.freeze ? "Flinch" : "Freeze") : "it"}. Take the other side on Flinch:`;

  return (
    <main className="betpage">
      <p className="crumbs"><a href="#">All bets</a></p>
      <section className="recorder" aria-label="Bet">
        <div className="qrow">
          <h1>{question(b)}</h1>
          {(ph === "staking" || ph === "live") && (
            <div className="counter" aria-live="off">
              <span>{ph === "staking" ? clock(b.commitEnd - now) : endTs ? clock(endTs - now) : ""}</span>
              <small>{ph === "staking" ? "until start" : "left"}</small>
            </div>
          )}
        </div>
        <p className="status">{status}</p>
        {startTs != null && b.market && (
          <div className="strip">
            <IceChart ticks={ticks} startTs={startTs} endTs={endTs} startPx={startPx} thr={b.thrPct / 100} now={Math.min(now, (endTs ?? now) + 1)} />
            {b.settled && b.winner && <div className={`verdict ${b.winner}`} key={b.key}>{b.winner === "flinch" ? "Flinched" : "Froze"}</div>}
          </div>
        )}
        <div className="potbar" aria-label={`Pot ${usd(b.yes + b.no)}: ${usd(b.yes)} on Flinch, ${usd(b.no)} on Freeze`}>
          <span className="fl" style={{ flexGrow: Math.max(b.yes, b.yes + b.no ? 0 : 1) }} />
          <span className="fz" style={{ flexGrow: Math.max(b.no, b.yes + b.no ? 0 : 1) }} />
        </div>
        <p className="potnums">
          <span className="fl">Flinch {usd(b.yes)}{b.yes > 0 && (ph === "staking" || ph === "starting" || ph === "live" || ph === "settling") ? ` · pays ×${fmt((b.yes + b.no) / b.yes)}` : ""}</span>
          <span>pot {usd(b.yes + b.no)} {USDC_LABEL}</span>
          <span className="fz">Freeze {usd(b.no)}{b.no > 0 && (ph === "staking" || ph === "starting" || ph === "live" || ph === "settling") ? ` · pays ×${fmt((b.yes + b.no) / b.no)}` : ""}</span>
        </p>
      </section>

      {mine && (
        <section className="mystake">
          <span>Your stake: {mine.flinch > 0 && <b className="fl">{usd(mine.flinch)} on Flinch</b>}{mine.flinch > 0 && mine.freeze > 0 && " + "}{mine.freeze > 0 && <b className="fz">{usd(mine.freeze)} on Freeze</b>}</span>
          <StakeAction s={mine} ctx={ctx} />
        </section>
      )}

      {ph === "staking" && (allowed ? <JoinCard b={b} ctx={ctx} mine={mine} /> : (
        <p className="muted">This is a 1v1 challenge for {b.allowlist.filter((k) => k !== b.creator).map(shortKey).join(", ")}.</p>
      ))}

      {ph === "staking" && !(b.allowlist.length && b.yes > 0 && b.no > 0) && (
        <section className="share">
          <h2>Share</h2>
          <div className="row">
            <input readOnly value={share} onFocus={(e) => e.currentTarget.select()} aria-label="Bet link" />
            <button className="ghost" onClick={() => { navigator.clipboard?.writeText(share).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {}); }}>{copied ? "Copied" : "Copy link"}</button>
            <a className="ghost" href={`https://x.com/intent/post?text=${encodeURIComponent(xText)}&url=${encodeURIComponent(share)}`} target="_blank" rel="noreferrer">Post on X</a>
            <a className="ghost" href={blinkUrl(b.key)} target="_blank" rel="noreferrer">Open as Blink</a>
          </div>
          <p className="muted small">The link is also a Solana Action: in a Blink-enabled wallet, extension or dial.to, people can take the other side right where they see it, without opening Flinch.</p>
        </section>
      )}

      {proof && (
        <section className="proof">
          <h2>How it settled</h2>
          <p className="small">
            Median move {proof.medianPct >= 0 ? "+" : ""}{proof.medianPct.toFixed(4)}% against a line of ±{b.thrPct.toFixed(3)}%: <b className={proof.outcome === "flinch" ? "fl" : "fz"}>{proof.outcome === "flinch" ? "Flinch" : "Freeze"}</b>.{" "}
            <a href={explorerTx(proof.sig)} target="_blank" rel="noreferrer">Resolve transaction</a>
          </p>
          <table>
            <thead><tr><th>Exchange</th><th>Start</th><th>End</th><th>Move</th></tr></thead>
            <tbody>
              {proof.legs.map((l) => (
                <tr key={l.venue}>
                  <td>{VENUE_NAME[l.venue] ?? l.venue}</td>
                  <td>{l.p0} <small className="muted">@{new Date(l.s0 * 1000).toISOString().slice(11, 19)}</small></td>
                  <td>{l.p1} <small className="muted">@{new Date(l.s1 * 1000).toISOString().slice(11, 19)}</small></td>
                  <td>{((l.p1 / l.p0 - 1) * 100).toFixed(4)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">Times in UTC. Each is the venue's last trade before the window's first and last second.</p>
          <Verify asset={b.asset} thrPct={b.thrPct} proof={proof} />
        </section>
      )}

      <p className="muted small">
        Created by <a href={explorerAddr(b.creator)} target="_blank" rel="noreferrer">{shortKey(b.creator)}</a> · vault <a href={explorerAddr(b.key)} target="_blank" rel="noreferrer">{shortKey(b.key)}</a>
        {b.market && <> · market <a href={explorerAddr(b.market)} target="_blank" rel="noreferrer">{shortKey(b.market)}</a></>}
      </p>
    </main>
  );
}

/** Re-check the settlement from this browser against the exchanges' own public data. */
function Verify({ asset, thrPct, proof }: { asset: string; thrPct: number; proof: Proof }) {
  const [v, setV] = useState<Verdict | "busy" | null>(null);
  if (v === null || v === "busy") {
    return (
      <div className="verify">
        <button className="ghost" disabled={v === "busy"} onClick={() => { setV("busy"); verifyProof(asset, thrPct, proof).then(setV).catch(() => setV(null)); }}>
          {v === "busy" ? "Asking the exchanges…" : "Verify it yourself"}
        </button>
        <span className="muted small">Your browser asks Binance, OKX, Coinbase and Kraken directly for these seconds and recomputes the result. Flinch's servers aren't involved.</span>
      </div>
    );
  }
  const mark = (c: { ok: boolean; how: string }) => <span className={c.ok ? "ok" : "bad"} title={c.how}>{c.ok ? "✓" : "✗"} {c.how}</span>;
  return (
    <div className="verify done">
      <ul>
        {v.legs.map((l) => <li key={l.venue}><b>{VENUE_NAME[l.venue] ?? l.venue}</b> start {mark(l.start)}; end {mark(l.end)}</li>)}
      </ul>
      <p className={v.matches ? "ok" : "bad"}>
        {v.medianPct == null
          ? `Only ${v.usable} exchange${v.usable === 1 ? "" : "s"} could be confirmed from here, so the result can't be recomputed in this browser.`
          : `${v.usable} of ${v.legs.length} exchanges confirmed. Recomputed median move ${v.medianPct >= 0 ? "+" : ""}${v.medianPct.toFixed(4)}% against ±${thrPct.toFixed(3)}%: ${v.outcome === "flinch" ? "Flinch" : "Freeze"}. ${v.matches ? "Matches the on-chain result." : "Does NOT match the on-chain result."}`}
      </p>
    </div>
  );
}

function JoinCard({ b, ctx, mine }: { b: Bet; ctx: Ctx; mine: Stake | undefined }) {
  // default: the side with less money, and the amount that matches the other side
  const weaker: Side = b.yes <= b.no ? "flinch" : "freeze";
  const [side, setSide] = useState<Side>(mine ? (mine.flinch >= mine.freeze ? "flinch" : "freeze") : weaker);
  const other = side === "flinch" ? b.no : b.yes, same = side === "flinch" ? b.yes : b.no;
  const [amount, setAmount] = useState(String(Math.max(1, Math.round((other - same) / 1e6)) || 10));
  const amt = Number(amount), raw = Math.floor(amt * 1e6);
  const pays = raw > 0 ? payout(b, side, raw, raw) / 1e6 : 0;
  const split = ctx.me != null && splitsDeposit(b, ctx.me, !!mine, side);
  const problems = [
    !ctx.connected && "Connect a wallet to take a side.",
    split && ctx.sol != null && ctx.sol < DEPOSIT_SHARE_SOL + 0.005 && `You need about ${(DEPOSIT_SHARE_SOL + 0.005).toFixed(3)} SOL for your half of the rent.`,
    !(amt >= 1) && `Stake at least 1 ${USDC_LABEL}.`,
    ctx.usdc != null && amt + fee(raw) / 1e6 > ctx.usdc + 1e-9 && `Not enough ${USDC_LABEL}.`,
    b.commitEnd - ctx.now < 5 && "Staking is closing.",
  ].filter(Boolean) as string[];
  return (
    <section className="create join" aria-label="Take a side">
      <h2>{mine ? "Add to your stake" : "Take a side"}</h2>
      <div className="pick">
        <button type="button" className={`key flinch ${side === "flinch" ? "on" : ""}`} aria-pressed={side === "flinch"} onClick={() => setSide("flinch")}>
          <b>Flinch</b><small>it moves {b.thrPct.toFixed(3)}% or more</small>
        </button>
        <div className="mid">
          <label className="amt"><input aria-label="Stake" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} /><span>{USDC_LABEL}</span></label>
          <div className="chips">{[5, 10, 25, 50].map((v) => <button key={v} type="button" className="chip" onClick={() => setAmount(String(v))}>{v}</button>)}</div>
        </div>
        <button type="button" className={`key freeze ${side === "freeze" ? "on" : ""}`} aria-pressed={side === "freeze"} onClick={() => setSide("freeze")}>
          <b>Freeze</b><small>it stays inside</small>
        </button>
      </div>
      <p className="cost small">
        If <b className={side === "flinch" ? "fl" : "fz"}>{sideName(side)}</b> wins you get about {fmt(pays)} {USDC_LABEL} (the pot as it stands; it changes until staking closes), plus a {fmt(fee(raw) / 1e6)} fee now.
        {split && <> As the invited player you also pay the creator {DEPOSIT_SHARE_SOL} SOL, half the bet's rent.</>}
      </p>
      {problems.length > 0 && <p className="warn small">{problems[0]}</p>}
      <button className={`cta ${side}`} disabled={problems.length > 0 || ctx.busy} onClick={() => ctx.join(b, side, raw)}>Stake {fmt(amt || 0)} on {sideName(side)}</button>
    </section>
  );
}
