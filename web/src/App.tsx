import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAnchorWallet, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { AnchorProvider } from "@anchor-lang/core";
import { PmAmmClient, PROTOCOL_DAO, mapAnchorError, type SwapDirection } from "@pm-amm/sdk";
import { ComputeBudgetProgram, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { APP_FEE_BPS, ASSETS, CLUSTER, FAUCET, KEEPER, PROGRAM_ID, USDC_LABEL, USDC_MINT, explorerAddr, explorerTx, type Asset } from "./config";
import {
  fetchHoldings,
  fetchCostBasis,
  scanBetVaults,
  betMarkets,
  refreshVaults,
  fetchStakes,
  stakePayout,
  type BetVaultInfo,
  type BetStake,
  type CostBasis,
  fetchTicks,
  priceBefore,
  readClient,
  scanMarkets,
  usdcBalance,
  withAccounts,
  type FlinchMarket,
  type Holding,
  type Tick,
} from "./lib/data";
import { marketState, minOutput, quoteSwap } from "./lib/pm";
import IceChart from "./IceChart";
import Settings from "./Settings";
import { stamp as stampSfx } from "./lib/sfx";
import Stats from "./Stats";
import Api from "./Api";

// Clock synced to the chain: the entry cutoff is enforced on Solana's clock, so a phone that runs a
// little fast or slow would otherwise show the wrong countdown. Offset from a recent block's time.
let clockOffset = 0;
const nowSec = () => Math.floor(Date.now() / 1000 + clockOffset);
const fmtUsd = (v: number, d = 2) => v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtPx = (asset: Asset, v: number | null) =>
  v == null ? "–" : v.toLocaleString("en-US", { minimumFractionDigits: asset === "BTC" ? 1 : 3, maximumFractionDigits: asset === "BTC" ? 1 : 3 });
const clock = (s: number) => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.max(0, s) % 60).padStart(2, "0")}`;
const hhmms = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const hhmm = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
const sideName = (s: Side) => (s === "flinch" ? "Flinch" : "Freeze");

type Side = "flinch" | "freeze";

const SITE = "https://flinch-taupe.vercel.app";
function shareUrl(h: Holding) {
  const won = (h.market.winner === "flinch" ? h.flinch : h.freeze) / 1e6;
  const verb = h.market.winner === "flinch" ? "flinched" : "froze";
  const text = `Called it on Flinch: ${h.market.asset} ${verb} in the ${hhmm(h.market.endTs)} round (line ±${h.market.thrPct.toFixed(3)}%). Won ${fmtUsd(won)} test USDC.\n\nA new volatility round on Solana every few minutes, priced by the pm-AMM:`;
  return `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(SITE)}`;
}
type Toast = { kind: "ok" | "err" | "info"; text: string; sig?: string } | null;

export default function App() {
  const { connection } = useConnection();
  const wallet = useWallet();
  const anchorWallet = useAnchorWallet();
  const reader = useMemo(() => readClient(connection), [connection]);
  const signer = useMemo(
    () => (anchorWallet ? PmAmmClient.fromProvider(new AnchorProvider(connection, anchorWallet, { commitment: "confirmed" }), PROGRAM_ID, USDC_MINT) : null),
    [connection, anchorWallet],
  );

  const [asset, setAsset] = useState<Asset>(() => {
    try {
      const v = localStorage.getItem("flinch.asset");
      return (ASSETS as readonly string[]).includes(v || "") ? (v as Asset) : "BTC";
    } catch {
      return "BTC";
    }
  });
  useEffect(() => {
    try { localStorage.setItem("flinch.asset", asset); } catch { /* private mode */ }
  }, [asset]);

  const routeOf = () => (location.hash === "#stats" ? "stats" : location.hash === "#api" ? "api" : "market");
  const [route, setRoute] = useState<"market" | "stats" | "api">(routeOf);
  useEffect(() => {
    const on = () => { setRoute(routeOf()); window.scrollTo(0, 0); };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const [markets, setMarkets] = useState<FlinchMarket[]>([]);
  const marketsRef = useRef(markets);
  marketsRef.current = markets;
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [now, setNow] = useState(nowSec());
  const [ticks, setTicks] = useState<Record<Asset, Tick[]>>({ BTC: [], SOL: [] });
  const [usdc, setUsdc] = useState<number | null>(null);
  const [sol, setSol] = useState<number | null>(null);
  const [holdings, setHoldings] = useState<Holding[]>([]);
  // bet vaults: staking on the next round (the pot becomes that round's liquidity)
  const [bets, setBets] = useState<BetVaultInfo[]>([]);
  const betsRef = useRef(bets);
  betsRef.current = bets;
  const [stakes, setStakes] = useState<BetStake[]>([]);
  const mergeBets = useCallback((incoming: BetVaultInfo[]) => {
    setBets((prev) => {
      const map = new Map(prev.map((v) => [v.key, v]));
      for (const v of incoming) map.set(v.key, v);
      return [...map.values()].sort((a, b) => b.commitEnd - a.commitEnd);
    });
  }, []);
  const [pool, setPool] = useState<Record<string, number>>({});
  const [toast, setToast] = useState<Toast>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    const id = setInterval(() => setNow(nowSec()), 250);
    return () => clearInterval(id);
  }, []);

  // keeper markets: whole history once, then only recent rounds every 20 s; live rounds (full account
  // + pool balance) every 5 s. Merged by address so nothing already seen is dropped.
  const scannedAll = useRef(false);
  const merge = useCallback((incoming: FlinchMarket[]) => {
    setMarkets((prev) => {
      const map = new Map(prev.map((m) => [m.key, m]));
      for (const m of incoming) {
        const old = map.get(m.key);
        map.set(m.key, { ...old, ...m, acc: m.acc ?? old?.acc });
      }
      return [...map.values()].sort((a, b) => b.endTs - a.endTs);
    });
  }, []);
  const refreshLive = useCallback(async () => {
    const t = nowSec();
    const openV = betsRef.current.filter((v) => !v.launched && !v.refunding && v.commitEnd > t - 90);
    if (openV.length) {
      try {
        const fresh = await refreshVaults(reader, openV);
        mergeBets(fresh);
        const newly = fresh.filter((v) => v.market && !marketsRef.current.some((m) => m.key === v.market));
        if (newly.length) merge(await betMarkets(reader, newly));
      } catch (e) { console.warn("stakes refresh", e); }
    }
    const live = marketsRef.current.filter((m) => !m.resolved && m.endTs > t - 60);
    if (!live.length) return;
    try {
      merge(await withAccounts(reader, live));
      const vaults = await connection.getMultipleParsedAccounts(live.map((m) => reader.marketVault(m.pda)));
      const next: Record<string, number> = {};
      vaults.value.forEach((v, i) => {
        const amt = (v?.data as { parsed?: { info?: { tokenAmount?: { uiAmount?: number } } } })?.parsed?.info?.tokenAmount?.uiAmount;
        if (amt != null) next[live[i].key] = amt;
      });
      setPool((p) => ({ ...p, ...next }));
    } catch (e) { console.warn("live refresh", e); }
  }, [reader, connection, merge, mergeBets]);
  const loadAll = useCallback(async () => {
    try {
      merge(await scanMarkets(reader, scannedAll.current));
      const vs = await scanBetVaults(reader, true);
      mergeBets(vs);
      merge(await betMarkets(reader, vs.filter((v) => v.market && v.commitEnd > nowSec() - 86400)));
      scannedAll.current = true;
      setLoadErr(null);
      setTimeout(refreshLive, 50);
    } catch (e) {
      setLoadErr(String((e as Error).message || e));
    }
  }, [reader, merge, mergeBets, refreshLive]);
  useEffect(() => {
    loadAll();
    const id = setInterval(() => { if (!document.hidden) loadAll(); }, 20000);
    const onVis = () => { if (!document.hidden) { loadAll(); } };
    document.addEventListener("visibilitychange", onVis);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", onVis); };
  }, [loadAll]);
  useEffect(() => {
    const id = setInterval(() => { if (!document.hidden) refreshLive(); }, 5000);
    return () => clearInterval(id);
  }, [refreshLive]);

  const live = useMemo(() => {
    const out = {} as Record<Asset, FlinchMarket | undefined>;
    for (const a of ASSETS) out[a] = markets.filter((m) => m.asset === a && !m.resolved && m.endTs > now).sort((x, y) => y.startTs - x.startTs)[0];
    return out;
  }, [markets, now]);
  const cur = live[asset];
  // between rounds: look for the next one more often than the 20 s refresh
  const waiting = !cur;
  useEffect(() => {
    if (!waiting) return;
    // a full scan is several heavy RPC calls: every 15 s is enough, open stakes are re-read every 5 s
    const id = setInterval(() => { if (!document.hidden) loadAll(); }, 15000);
    return () => clearInterval(id);
  }, [waiting, loadAll]);
  const ofAsset = useMemo(() => markets.filter((m) => m.asset === asset), [markets, asset]);
  const nextBet = useMemo(
    () => bets.filter((v) => v.asset === asset && !v.launched && !v.refunding && v.commitEnd > now).sort((a, b) => a.commitEnd - b.commitEnd)[0],
    [bets, asset, now],
  );
  const myNext = nextBet ? stakes.find((st) => st.vault.key === nextBet.key) : undefined;
  // with no live round, the next one starts when staking closes, and only if both sides have stakes
  const nextWait = nextBet
    ? nextBet.yes > 0 && nextBet.no > 0
      ? `Next round starts in ${clock(nextBet.commitEnd - now)}.`
      : `Next round starts in ${clock(nextBet.commitEnd - now)} if both sides have a stake.`
    : `The next ${asset} round opens in a moment.`;
  const closed = useMemo(() => ofAsset.filter((m) => m.endTs <= now).sort((x, y) => y.endTs - x.endTs), [ofAsset, now]);
  const settled = closed.filter((m) => m.winner);
  const roundNo = cur ? ofAsset.filter((m) => m.startTs <= cur.startTs).length : null;

  // reference price ticks for the selected asset (poll 1 s)
  const tickRef = useRef(ticks);
  tickRef.current = ticks;
  useEffect(() => {
    let stop = false;
    const run = async () => {
      if (document.hidden) return;
      const have = tickRef.current[asset];
      const since = have.length ? have[have.length - 1].t : nowSec() - 420;
      try {
        const add = await fetchTicks(asset, since);
        if (stop) return;
        setTicks((prev) => {
          const base = prev[asset].filter((x) => x.t < (add[0]?.t ?? Infinity));
          return { ...prev, [asset]: [...base, ...add].filter((x) => x.t > nowSec() - 900) };
        });
      } catch { /* keep last */ }
    };
    run();
    const id = setInterval(run, 1000);
    return () => { stop = true; clearInterval(id); };
  }, [asset]);

  // wallet balances and positions
  const loadWallet = useCallback(async () => {
    if (!wallet.publicKey) { setUsdc(null); setSol(null); setHoldings([]); setStakes([]); return; }
    try {
      setUsdc(await usdcBalance(connection, wallet.publicKey));
      setSol((await connection.getBalance(wallet.publicKey)) / 1e9);
      setHoldings(await fetchHoldings(connection, reader, wallet.publicKey, marketsRef.current));
      setStakes(await fetchStakes(reader, wallet.publicKey, betsRef.current.filter((v) => v.commitEnd > nowSec() - 86400 * 2)));
    } catch { /* retry next round */ }
  }, [wallet.publicKey, connection, reader]);
  useEffect(() => {
    loadWallet();
    const id = setInterval(() => { if (!document.hidden) loadWallet(); }, 12000);
    return () => clearInterval(id);
  }, [loadWallet]);
  // what each open slip cost, for the Exit button's profit/loss (only rounds still open for entries)
  const [costs, setCosts] = useState<Record<string, CostBasis>>({});
  const openKeys = holdings.filter((h) => !h.market.resolved && h.market.closeTs > nowSec()).map((h) => `${h.market.key}:${h.flinch}:${h.freeze}`).join(",");
  useEffect(() => {
    if (!wallet.publicKey || !openKeys) return;
    let gone = false;
    (async () => {
      const next: Record<string, CostBasis> = {};
      for (const h of holdings.filter((x) => !x.market.resolved && x.market.closeTs > nowSec())) {
        try { const c = await fetchCostBasis(connection, reader, wallet.publicKey!, h.market); if (c) next[h.market.key] = c; } catch { /* rate limited: next change */ }
      }
      if (!gone) setCosts(next);
    })();
    return () => { gone = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openKeys, wallet.publicKey, connection, reader]);

  // sync the countdown clock to the chain every few minutes
  useEffect(() => {
    const sync = async () => {
      try {
        const t0 = Date.now();
        const bt = await connection.getBlockTime(await connection.getSlot("confirmed"));
        if (bt == null) return;
        const off = bt - (t0 + Date.now()) / 2000;
        clockOffset = Math.abs(off) > 2 ? off : 0; // ignore normal sub-second jitter
      } catch { /* keep the last offset */ }
    };
    sync();
    const id = setInterval(sync, 300_000);
    return () => clearInterval(id);
  }, [connection]);

  const haveMarkets = markets.length > 0;
  useEffect(() => { if (haveMarkets) loadWallet(); }, [haveMarkets, loadWallet]);

  const tk = ticks[asset];
  const startPx = cur ? priceBefore(tk, cur.startTs) : null;
  const lastPx = tk.length ? tk[tk.length - 1].p : null;
  const move = startPx && lastPx ? lastPx / startPx - 1 : null;
  const outside = move != null && cur ? Math.abs(move) >= cur.thrPct / 100 : false;
  const pFlinch = cur?.acc ? marketState(cur.acc, now).price : null;
  const fair = cur && startPx && lastPx ? fairFlinch(lastPx / startPx - 1, cur.thrPct / 100, cur.endTs - now, cur.endTs - cur.startTs) : null;
  const justEnded = !cur ? closed[0] : undefined;
  // between rounds keep the round that just ended on the chart, with its result stamped on it
  const shown = cur ?? (justEnded && now - justEnded.endTs < 120 ? justEnded : undefined);
  const shownPx = shown ? priceBefore(tk, shown.startTs) : null;
  const stamp = !cur && justEnded && now - justEnded.endTs < 120 ? justEnded.winner ?? "pending" : null;
  const stampKey = stamp === "flinch" || stamp === "freeze" ? `${justEnded?.startTs}-${stamp}` : null;
  useEffect(() => { if (stampKey) stampSfx(stampKey.endsWith("flinch") ? "flinch" : "freeze"); }, [stampKey]);
  const curHold = cur ? holdings.find((h) => h.market.pda.equals(cur.pda)) : undefined;

  useEffect(() => {
    if (!toast || toast.kind === "info") return;
    const id = setTimeout(() => setToast(null), toast.kind === "ok" ? 8000 : 14000);
    return () => clearTimeout(id);
  }, [toast]);

  async function act(label: string, fn: () => Promise<string>) {
    setBusy(label);
    setToast({ kind: "info", text: `${label}… confirm in your wallet` });
    try {
      const sig = await fn();
      setToast({ kind: "ok", text: `${label}: done`, sig });
      setTimeout(() => { loadAll(); loadWallet(); }, 1500);
    } catch (e) {
      const mapped = (() => { try { const m = mapAnchorError(e); return m ? `${m.name}${m.msg ? `: ${m.msg}` : ""}` : null; } catch { return null; } })();
      setToast({ kind: "err", text: `${label} failed: ${(mapped || String((e as Error).message || e)).slice(0, 160)}` });
    } finally {
      setBusy(null);
    }
  }

  async function trade(mode: "buy" | "sell", side: Side, amountRaw: number, market: FlinchMarket) {
    if (!signer) return;
    const m = await reader.fetchMarket(market.pda);
    if (!m) return;
    const dir: SwapDirection = mode === "buy" ? (side === "flinch" ? "usdcToYes" : "usdcToNo") : side === "flinch" ? "yesToUsdc" : "noToUsdc";
    const label = mode === "buy" ? `Buy ${sideName(side)} for ${fmtUsd(amountRaw / 1e6)} ${USDC_LABEL}` : `Sell ${fmtUsd(amountRaw / 1e6)} ${sideName(side)}`;
    if (mode === "sell") {
      const q = quoteSwap(m, dir, amountRaw);
      await act(label, () => signer.send.swap(market.pda, dir, amountRaw, minOutput(q, 150)));
      return;
    }
    // buys: Flinch's 1% app fee in the same transaction, the rest goes to the pool
    const fee = Math.floor((amountRaw * APP_FEE_BPS) / 10_000), net = amountRaw - fee;
    const q = quoteSwap(m, dir, net);
    const me = signer.walletPubkey();
    const ata = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true);
    const pre = [reader.yesMint(market.pda), reader.noMint(market.pda)].map((mint) => createAssociatedTokenAccountIdempotentInstruction(me, ata(mint, me), me, mint));
    for (const owner of [PROTOCOL_DAO, m.authority, KEEPER]) pre.push(createAssociatedTokenAccountIdempotentInstruction(me, ata(USDC_MINT, owner), owner, USDC_MINT));
    const ixs: TransactionInstruction[] = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      ...pre,
      createTransferCheckedInstruction(ata(USDC_MINT, me), USDC_MINT, ata(USDC_MINT, KEEPER), me, fee, 6),
      await signer.ix.swap({ signer: me, market: market.pda, direction: dir, amountIn: net, minOutput: minOutput(q, 150), creatorAuthority: m.authority, collateralMint: USDC_MINT }),
    ];
    await act(label, () => signer.sendIxs(ixs));
  }

  /** Stake on the next round: winners split the pot. Flinch's 1% fee goes out in the same transaction. */
  async function stake(side: Side, amountRaw: number, v: BetVaultInfo) {
    if (!signer) return;
    const fee = Math.floor((amountRaw * APP_FEE_BPS) / 10_000), net = amountRaw - fee;
    const me = signer.walletPubkey();
    const ata = (owner: PublicKey) => getAssociatedTokenAddressSync(USDC_MINT, owner, true);
    const ixs: TransactionInstruction[] = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
      createAssociatedTokenAccountIdempotentInstruction(me, ata(KEEPER), KEEPER, USDC_MINT),
      createTransferCheckedInstruction(ata(me), USDC_MINT, ata(KEEPER), me, fee, 6),
      await signer.ix.betCommit({ signer: me, betVault: v.pda, side: side === "flinch" ? "yes" : "no", amount: net }),
    ];
    await act(`Stake ${fmtUsd(amountRaw / 1e6)} on ${sideName(side)}`, () => signer.sendIxs(ixs));
  }
  async function claimStake(st: BetStake, label: string) {
    if (!signer) return;
    await act(label, () => (label.startsWith("Refund") && !st.vault.launched ? signer.send.refundBet(st.vault.pda) : signer.send.claimBet(st.vault.pda)));
  }

  /** Sell a whole position back to the pool before entries close (usually at a loss vs. holding to the end). */
  async function exit(h: Holding) {
    if (!signer) return;
    for (const side of ["flinch", "freeze"] as Side[]) {
      const raw = side === "flinch" ? h.flinch : h.freeze;
      if (raw > 0) await trade("sell", side, raw, h.market);
    }
  }
  /** What the pool would pay right now for a whole position (null when it can't trade). */
  function exitValue(h: Holding): number | null {
    const acc = markets.find((m) => m.pda.equals(h.market.pda))?.acc;
    if (!acc || now >= h.market.closeTs) return null;
    try {
      let v = 0;
      if (h.flinch > 0) v += quoteSwap(acc, "yesToUsdc", h.flinch).out;
      if (h.freeze > 0) v += quoteSwap(acc, "noToUsdc", h.freeze).out;
      return v / 1e6;
    } catch { return null; }
  }

  async function claim(h: Holding) {
    if (!signer) return;
    await act("Claim winnings", () => signer.send.claimWinnings(h.market.pda));
  }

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

  const openH = holdings.filter((h) => !h.market.resolved);
  const wonH = holdings.filter((h) => h.market.resolved && ((h.market.winner === "flinch" && h.flinch > 0) || (h.market.winner === "freeze" && h.freeze > 0)));
  const flinchRate = settled.length ? settled.filter((m) => m.winner === "flinch").length / settled.length : null;

  return (
    <div className="page">
      <header className="top">
        <a className="brand" href="#" aria-label="Flinch home">
          <span className="word">flinch</span>
          <span className="tag">six-minute volatility markets</span>
        </a>
        <span className={`stamp ${CLUSTER}`}>{CLUSTER === "devnet" ? "devnet" : "mainnet"}</span>
        <nav className="pages" aria-label="Pages">
          <a href="#" className={route === "market" ? "on" : ""} aria-current={route === "market" ? "page" : undefined}>Market</a>
          <a href="#stats" className={route === "stats" ? "on" : ""} aria-current={route === "stats" ? "page" : undefined}>Stats</a>
          <a href="#api" className={route === "api" ? "on" : ""} aria-current={route === "api" ? "page" : undefined}>API</a>
        </nav>
        <div className="grow" />
        {wallet.publicKey && usdc != null && (
          <span className="bal">
            {fmtUsd(usdc)} <small>{USDC_LABEL}</small>
          </span>
        )}
        {FAUCET && wallet.publicKey && (
          <button className="link" onClick={faucet} disabled={busy === "faucet"}>
            Get test {USDC_LABEL}
          </button>
        )}
        <Settings />
        <WalletMultiButton />
      </header>

      {route === "stats" && <Stats conn={connection} markets={markets} />}
      {route === "api" && <Api />}
      <main hidden={route !== "market"}>
        <section className="recorder" aria-label={`${asset} round`}>
          <div className="rhead">
            <nav className="channels" aria-label="Market">
              {ASSETS.map((a, i) => (
                <button key={a} className={a === asset ? "on" : ""} onClick={() => setAsset(a)} aria-pressed={a === asset}>
                  <span className="ch">ch{i + 1}</span>
                  <b>{a}</b>
                  <span className="t">{live[a] ? clock(live[a]!.endTs - now) : "next soon"}</span>
                </button>
              ))}
            </nav>
            <p className="round">
              Round {roundNo ?? "–"} · {asset}/USD
            </p>
          </div>

          <div className="qrow">
            <h1>
              {cur ? (
                <>Will {asset} move {cur.thrPct.toFixed(3)}% either way before {hhmm(cur.endTs)}?</>
              ) : justEnded && now - justEnded.endTs < 120 ? (
                <>
                  Round {ofAsset.filter((m) => m.startTs <= justEnded.startTs).length}{" "}
                  {justEnded.winner ? (justEnded.winner === "flinch" ? "flinched." : "froze.") : "is settling."} {nextWait}
                </>
              ) : (
                <>{nextWait}</>
              )}
            </h1>
            <div className="counter" aria-live="off">
              <span>{cur ? clock(cur.endTs - now) : nextBet ? clock(nextBet.commitEnd - now) : "0:00"}</span>
              {cur && cur.lock > 0 && (
                <small className={now >= cur.closeTs ? "shut" : ""}>
                  {now < cur.closeTs ? `entries close in ${clock(cur.closeTs - now)}` : "entries closed"}
                </small>
              )}
            </div>
          </div>

          <div className="strip">
            <IceChart ticks={tk} startTs={shown?.startTs ?? null} endTs={shown?.endTs ?? null} closeTs={shown && shown.lock > 0 ? shown.closeTs : null} startPx={shownPx} thr={shown ? shown.thrPct / 100 : null} now={now} />
            {stamp && (
              <div className={`verdict ${stamp}`} key={`${justEnded?.startTs}-${stamp}`} aria-live="polite">
                {stamp === "flinch" ? "Flinched" : stamp === "freeze" ? "Froze" : "Settling…"}
              </div>
            )}
          </div>

          <dl className="readout">
            <div><dt>start</dt><dd>{fmtPx(asset, startPx)}</dd></div>
            <div><dt>last</dt><dd>{fmtPx(asset, lastPx)}</dd></div>
            <div className={outside ? "fl" : "fz"}><dt>move</dt><dd>{move == null ? "–" : `${move >= 0 ? "+" : "−"}${Math.abs(move * 100).toFixed(3)}%`}</dd></div>
            <div><dt>pool says</dt><dd>{pFlinch == null ? "–" : `${Math.round(pFlinch * 100)}% flinch`}</dd></div>
            <div><dt>fair odds</dt><dd>{fair == null ? "–" : `${Math.round(fair * 100)}% flinch`}</dd></div>
            <div><dt>pool</dt><dd>{cur && pool[cur.key] != null ? `${fmtUsd(pool[cur.key], 0)} ${USDC_LABEL}` : "–"}</dd></div>
          </dl>
        </section>

        {(!wallet.publicKey || (usdc != null && usdc < 1)) && (
          <section className="start" aria-label="Start in a minute">
            <h2>Start in a minute</h2>
            <ol>
              <li>
                <b>Switch your wallet to devnet.</b> Phantom: Settings › Developer Settings › Testnet Mode › Solana Devnet. Solflare: Settings › Network › Devnet.
              </li>
              <li>
                <b>Get a little devnet SOL</b> for network fees at{" "}
                <a href="https://faucet.solana.com" target="_blank" rel="noreferrer">faucet.solana.com</a>. One SOL covers hundreds of trades.
              </li>
              <li>
                <b>Connect, then press "Get test {USDC_LABEL}"</b> at the top for 1,000 free test dollars (once an hour). Nothing here uses real money.
              </li>
            </ol>
          </section>
        )}

        <div className="sect">
          <h2>This round</h2>
          <span className="muted small">{cur ? "Buy or sell Flinch and Freeze against the pot until entries close." : "Nothing to trade right now. Stake on the next round below."}</span>
        </div>
        <Ticket
          key={`ticket-${cur?.pda.toBase58() ?? "none"}`}
          market={cur}
          pFlinch={pFlinch}
          hold={curHold}
          connected={!!wallet.publicKey}
          usdc={usdc}
          lowSol={sol != null && sol < 0.01}
          busy={!!busy}
          onTrade={trade}
        />

        <StakePanel
          key={`stake-${nextBet?.key ?? "none"}`}
          vault={nextBet}
          asset={asset}
          liveEnds={cur?.endTs ?? null}
          mine={myNext}
          connected={!!wallet.publicKey}
          usdc={usdc}
          busy={!!busy}
          now={now}
          onStake={stake}
        />

        <div className="lower">
          <section className="tapebox">
            <h2>The tape</h2>
            <p className="muted small">
              {settled.length ? `Flinch won ${settled.filter((m) => m.winner === "flinch").length} of the last ${settled.length} ${asset} rounds (${Math.round((flinchRate ?? 0) * 100)}%). Each mark opens the market on Solana Explorer.` : `No finished ${asset} rounds yet.`}
            </p>
            {closed.length > 0 && (
              <ol className="tape">
                {closed.slice(0, 36).reverse().map((m) => (
                  <li key={m.pda.toBase58()} className={m.winner ?? "pending"}>
                    <a href={explorerAddr(m.pda.toBase58())} target="_blank" rel="noreferrer" title={`${hhmm(m.endTs)} · ±${m.thrPct.toFixed(3)}% · ${m.winner ?? "settling"}`}>
                      <i />
                    </a>
                  </li>
                ))}
              </ol>
            )}
            {closed.length > 0 && (
              <p className="axis"><span>{hhmm(closed[Math.min(35, closed.length - 1)].endTs)}</span><span>{hhmm(closed[0].endTs)}</span></p>
            )}
          </section>

          <section className="slips">
            <h2>Your slips</h2>
            {!wallet.publicKey ? (
              <p className="muted small">Connect a wallet to see your positions and claim winnings.</p>
            ) : openH.length === 0 && wonH.length === 0 && stakes.length === 0 ? (
              <p className="muted small">No open positions. Stake on the next round or trade the live one above.</p>
            ) : (
              <ul className="pos">
                {stakes.map((st) => {
                  const v = st.vault;
                  const what = (
                    <b>
                      {st.flinch > 0 && <em className="fl">{fmtUsd(st.flinch / 1e6)} on flinch</em>}
                      {st.flinch > 0 && st.freeze > 0 && " + "}
                      {st.freeze > 0 && <em className="fz">{fmtUsd(st.freeze / 1e6)} on freeze</em>}
                    </b>
                  );
                  let act: React.ReactNode;
                  let cls = "";
                  if (v.voided) act = <button className="claim" disabled={!!busy} onClick={() => claimStake(st, "Refund stake")}>Refund</button>;
                  else if (v.settled && v.winner) {
                    const w = v.winner === "flinch" ? st.flinch : st.freeze;
                    if (w > 0) { cls = "won"; act = <><small className="muted">won {fmtUsd(stakePayout(v, v.winner, w) / 1e6)}</small><button className="claim" disabled={!!busy} onClick={() => claimStake(st, "Claim pot share")}>Claim</button></>; }
                    else act = <><small className="muted">lost</small><button className="exit" disabled={!!busy} onClick={() => claimStake(st, "Close stake")} title="Closes the stake account and returns its rent">Close</button></>;
                  } else if (!v.launched && (v.refunding || now > v.commitEnd + 40)) act = <button className="claim" disabled={!!busy} onClick={() => claimStake(st, "Refund stake")}>Refund</button>;
                  else if (!v.launched) act = <small className="muted">{v.commitEnd > now ? `starts in ${clock(v.commitEnd - now)}` : "starting…"}</small>;
                  else act = <small className="muted">round running</small>;
                  return (
                    <li key={v.key} className={cls}>
                      <span>{v.asset} round {hhmm(v.commitEnd)}</span>
                      {what}
                      <span className="acts">{act}</span>
                    </li>
                  );
                })}
                {wonH.map((h) => (
                  <li key={h.market.pda.toBase58()} className="won">
                    <span>{h.market.asset} {hhmm(h.market.endTs)}</span>
                    <b>won {fmtUsd((h.market.winner === "flinch" ? h.flinch : h.freeze) / 1e6)}</b>
                    <span className="acts">
                      <a className="share" href={shareUrl(h)} target="_blank" rel="noreferrer">Share</a>
                      <button className="claim" disabled={!!busy} onClick={() => claim(h)}>Claim</button>
                    </span>
                  </li>
                ))}
                {openH.map((h) => (
                  <li key={h.market.pda.toBase58()}>
                    <span>{h.market.asset} {hhmm(h.market.endTs)}</span>
                    <b>
                      {h.flinch > 0 && <em className="fl">{fmtUsd(h.flinch / 1e6)} flinch</em>}
                      {h.flinch > 0 && h.freeze > 0 && " + "}
                      {h.freeze > 0 && <em className="fz">{fmtUsd(h.freeze / 1e6)} freeze</em>}
                    </b>
                    {(() => {
                      const v = exitValue(h);
                      if (v != null) return (
                        <span className="acts">
                          {(() => {
                            const c = costs[h.market.key];
                            if (!c) return null;
                            const paid = ((h.flinch > 0 ? c.flinch : 0) + (h.freeze > 0 ? c.freeze : 0)) / 1e6;
                            if (!(paid > 0)) return null;
                            const pl = v - paid;
                            return <small className={`pl ${pl >= 0 ? "up" : "dn"}`} title={`Paid ${fmtUsd(paid)}`}>{pl >= 0 ? "+" : "−"}{fmtUsd(Math.abs(pl))}</small>;
                          })()}
                          <button className="exit" disabled={!!busy} onClick={() => exit(h)} title="Sell the whole slip back to the pool now">
                            Exit for {fmtUsd(v)}
                          </button>
                        </span>
                      );
                      return <small className="muted">{h.market.endTs > now ? (h.market.lock > 0 && now >= h.market.closeTs ? `locked · ${clock(h.market.endTs - now)} left` : `${clock(h.market.endTs - now)} left`) : "settling"}</small>;
                    })()}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <section className="rules">
          <h2>How a round settles</h2>
          <div className="cols">
            <p>
              <span className="fl">Flinch</span> wins if {asset} ends the round at least the stated percentage above or below where it started; otherwise <span className="fz">Freeze</span> wins, and each winning share pays 1 {USDC_LABEL}. The move is the median of four exchanges (Binance, OKX, Coinbase, Kraken), each measured from its last trade before the first second to its last trade before the deadline. Three must report, so no single venue decides a round; the chart shows Binance for speed.
            </p>
            <p>
              Each round is funded by the players. While one round runs, you stake on Flinch or Freeze for the next. When staking closes the pot becomes the round's liquidity on the pm-AMM (a Bet Vault), opening at the odds the stakes imply. Traders who lose during the round add to the pot, traders who win take from it, and at the end the winning stakers split what's left. If one side has no stake, the round doesn't start and every stake is refunded. Nobody seeds the pool: not us, not a faucet.
            </p>
            <p>
              The line is set when staking opens: 0.59 × one-minute volatility (EWMA, two hours) × √minutes, a move that is a coin flip over the round (on 30 days the rule had never seen, Flinch won 50.8%). Settlement lands about ten seconds after the deadline, with every exchange's prices written into the transaction memo. Stakes and buys made here carry Flinch's 1% fee, which pays for each round's Solana rent.
            </p>
            <p>
              Entries close one minute before the end. The market's on-chain deadline is the entry cutoff, so the pm-AMM itself rejects every buy and sell in the last minute and nobody can pile in once the answer is nearly known. Until then you can exit any slip by selling it back to the pool at the current price, minus the 2% fee: take a smaller loss instead of riding a losing side to zero.
            </p>
          </div>
        </section>
      </main>

      <footer>
        <span>
          Runs on the <a href="https://predict-pm-amm.dev" target="_blank" rel="noreferrer">pm-AMM</a> by PREDICT, program{" "}
          <a href={explorerAddr(PROGRAM_ID.toBase58())} target="_blank" rel="noreferrer">GV1F…N16y</a>. <a href="https://github.com/yuzuru99/flinch" target="_blank" rel="noreferrer">Source on GitHub</a>.
        </span>
        {loadErr && <span className="err">RPC: {loadErr.slice(0, 80)}</span>}
      </footer>

      {toast && (
        <div className={`toast ${toast.kind}`} role="status" onClick={() => setToast(null)}>
          <span>{toast.text}</span>
          {toast.sig && (
            <a href={explorerTx(toast.sig)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
              View transaction
            </a>
          )}
        </div>
      )}
    </div>
  );
}

function StakePanel(props: {
  vault: BetVaultInfo | undefined;
  asset: Asset;
  liveEnds: number | null;
  mine: BetStake | undefined;
  connected: boolean;
  usdc: number | null;
  busy: boolean;
  now: number;
  onStake: (side: Side, amountRaw: number, v: BetVaultInfo) => void;
}) {
  const { vault: v, asset, liveEnds, mine, connected, usdc, busy, now, onStake } = props;
  const [amount, setAmount] = useState("10");
  const amt = Number(amount);
  if (!v) {
    return (
      <section className="nextround">
        <h2>Next round</h2>
        <p className="muted small">Opening the stakes for the next {asset} round…</p>
      </section>
    );
  }
  const yes = v.yes / 1e6, no = v.no / 1e6, pot = yes + no;
  const left = v.commitEnd - now;
  const closing = left < 5;
  const net = amt * (1 - APP_FEE_BPS / 10_000);
  const pays = (side: Side) => {
    const sideTot = side === "flinch" ? yes : no;
    return amt > 0 ? (pot + net) / (sideTot + net) : sideTot > 0 ? pot / sideTot : null;
  };
  const tooMuch = usdc != null && amt > usdc + 1e-9;
  const can = connected && !closing && amt >= 1.02 && !tooMuch && !busy;
  const btn = (side: Side) => (
    <button className={`stake ${side}`} disabled={!can} onClick={() => onStake(side, Math.floor(amt * 1e6), v)}>
      Stake on {sideName(side)}
      <small>{(() => {
        const x = pays(side), other = side === "flinch" ? no : yes;
        if (x == null) return "";
        if (other === 0) return "first on this side; needs a stake on the other";
        return `pays ×${x.toFixed(2)} if it ${side === "flinch" ? "flinches" : "freezes"}`;
      })()}</small>
    </button>
  );
  return (
    <section className="nextround">
      <div className="nhead">
        <h2>Next round</h2>
        <span className="when">{closing ? "starting…" : `${liveEnds ? "starts when this one ends" : "starts"} in ${clock(left)}`}</span>
      </div>
      <p className="muted small">
        Stake on {liveEnds ? `the ${asset} round after this one` : `the next ${asset} round`}: will it move ±{v.thrPct.toFixed(3)}% within {v.minutes} minutes? The winning side splits the whole pot. The pot is also that round's liquidity, so traders who lose during the round add to it and traders who win take from it. If one side is still empty when staking closes, the round doesn't start and every stake can be refunded.
      </p>
      <div className="potbar" aria-label={`Pot ${fmtUsd(pot)}: ${fmtUsd(yes)} on Flinch, ${fmtUsd(no)} on Freeze`}>
        <span className="fl" style={{ flexGrow: Math.max(yes, pot ? 0 : 1) }} />
        <span className="fz" style={{ flexGrow: Math.max(no, pot ? 0 : 1) }} />
      </div>
      <p className="potnums">
        <span className="fl">Flinch {fmtUsd(yes)}</span>
        <span>pot {fmtUsd(pot)} {USDC_LABEL}{mine ? ` · yours ${fmtUsd((mine.flinch + mine.freeze) / 1e6)}` : ""}</span>
        <span className="fz">Freeze {fmtUsd(no)}</span>
      </p>
      <div className="stakeform">
        <div className="amt">
          <input aria-label="Stake" inputMode="decimal" value={amount} placeholder="0" onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} />
          <span>{USDC_LABEL}</span>
        </div>
        <div className="chips">
          {[5, 10, 25, 50].map((x) => <button key={x} className="chip" onClick={() => setAmount(String(x))}>{x}</button>)}
        </div>
        {btn("flinch")}
        {btn("freeze")}
      </div>
      <p className="muted small">
        {!connected ? "Connect a wallet to stake." : tooMuch ? `Not enough ${USDC_LABEL}.` : `Includes Flinch's 1% fee. Your stake is locked until the round settles; payouts are estimates until staking closes.`}
      </p>
    </section>
  );
}

function Ticket(props: {
  market: FlinchMarket | undefined;
  pFlinch: number | null;
  hold: Holding | undefined;
  connected: boolean;
  usdc: number | null;
  lowSol: boolean;
  busy: boolean;
  onTrade: (mode: "buy" | "sell", side: Side, amountRaw: number, market: FlinchMarket) => void;
}) {
  const { market, pFlinch, hold, connected, usdc, lowSol, busy, onTrade } = props;
  const [mode, setMode] = useState<"buy" | "sell">("buy");
  const [side, setSide] = useState<Side>("flinch");
  const [amount, setAmount] = useState("10");
  const amt = Number(amount);
  const owned = hold ? (side === "flinch" ? hold.flinch : hold.freeze) / 1e6 : 0;
  const t = nowSec();
  const closing = !market || market.closeTs - t < 5;

  const q = (() => {
    if (!market?.acc || !(amt > 0) || closing) return null;
    const dir: SwapDirection = mode === "buy" ? (side === "flinch" ? "usdcToYes" : "usdcToNo") : side === "flinch" ? "yesToUsdc" : "noToUsdc";
    const raw = mode === "buy" ? Math.floor(amt * 1e6 * (1 - APP_FEE_BPS / 10_000)) : Math.floor(amt * 1e6);
    try { return quoteSwap(market.acc, dir, raw); } catch { return null; }
  })();
  const out = q ? q.out / 1e6 : null;
  const limit = mode === "buy" ? usdc : owned;
  const tooMuch = limit != null && amt > limit + 1e-9;
  const price = (s: Side) => (pFlinch == null ? "–" : `${Math.round((s === "flinch" ? pFlinch : 1 - pFlinch) * 100)}¢`);

  let cta = mode === "buy" ? `Buy ${sideName(side)}` : `Sell ${sideName(side)}`;
  if (!market) cta = "No live round: stake on the next one below";
  else if (closing) cta = market.lock > 0 ? "Entries closed" : "Round is closing";
  else if (tooMuch) cta = mode === "buy" ? `Not enough ${USDC_LABEL}` : `You hold ${fmtUsd(owned)} ${sideName(side)}`;

  const key = (s: Side) => (
    <button
      role="radio"
      aria-checked={side === s}
      className={`key ${s} ${side === s ? "on" : ""}`}
      onClick={() => {
        setSide(s);
        if (mode === "sell") {
          const o = hold ? (s === "flinch" ? hold.flinch : hold.freeze) / 1e6 : 0;
          setAmount(o > 0 ? String(Math.floor(o * 100) / 100) : "");
        }
      }}
    >
      <span className="nm">{sideName(s)}</span>
      <span className="pr">{price(s)}</span>
      <span className="ds">{s === "flinch" ? "the line gets crossed" : "it stays inside the line"}</span>
    </button>
  );

  return (
    <section className="console" role="radiogroup" aria-label="Pick a side">
      {key("flinch")}
      <div className="order">
        <div className="modes" role="tablist" aria-label="Order type">
          {(["buy", "sell"] as const).map((m) => (
            <button key={m} role="tab" aria-selected={mode === m} className={mode === m ? "on" : ""} onClick={() => { setMode(m); if (m === "sell") setAmount(owned > 0 ? String(Math.floor(owned * 100) / 100) : ""); else setAmount("10"); }}>
              {m === "buy" ? "Buy" : "Sell"}
            </button>
          ))}
          {limit != null && connected && (
            <button className="max" onClick={() => setAmount(String(Math.floor(limit * 100) / 100))}>
              {mode === "buy" ? `balance ${fmtUsd(limit)}` : `held ${fmtUsd(limit)}`}
            </button>
          )}
        </div>
        <div className="amt">
          <input id="amt" aria-label={mode === "buy" ? "Amount" : "Shares"} inputMode="decimal" value={amount} placeholder="0" onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} />
          <span>{mode === "buy" ? USDC_LABEL : "shares"}</span>
        </div>
        {mode === "buy" && (
          <div className="chips">
            {[5, 10, 25, 50].map((v) => (
              <button key={v} className="chip" onClick={() => setAmount(String(v))}>{v}</button>
            ))}
          </div>
        )}
        <p className="slip">
          {market && market.lock > 0 && closing ? (
            <>Entries closed at {hhmms(market.closeTs)}. The round is measured until {hhmms(market.endTs)}, then the next one opens.</>
          ) : mode === "buy" ? (
            out == null ? "Each winning share pays 1." : <>Pays <b className={side === "flinch" ? "fl" : "fz"}>{fmtUsd(out)} {USDC_LABEL}</b> if it {side === "flinch" ? "flinches" : "freezes"}. {fmtUsd(out)} shares at {Math.round((amt / out) * 100)}¢, after Flinch's 1% fee, the pool's 2% fee and price impact.</>
          ) : out == null ? (
            market && market.lock > 0 ? `Sell back to the pool any time until entries close at ${hhmms(market.closeTs)}.` : "Sell back to the pool any time before the deadline."
          ) : (
            <>You receive <b>{fmtUsd(out)} {USDC_LABEL}</b> now.</>
          )}
        </p>
        {connected && lowSol && (
          <p className="warn">
            Your wallet needs a little {CLUSTER === "devnet" ? "devnet " : ""}SOL for network fees (about 0.01).{" "}
            {CLUSTER === "devnet" && <a href="https://faucet.solana.com" target="_blank" rel="noreferrer">Get some free</a>}
          </p>
        )}
        {connected ? (
          <button
            className={`cta ${side}`}
            disabled={!market || closing || !(amt > 0) || tooMuch || busy || !q}
            onClick={() => {
              if (!market) return;
              const exact = hold ? (side === "flinch" ? hold.flinch : hold.freeze) : 0;
              // "sell all" sends the exact raw balance so no dust is left behind
              const raw = mode === "sell" && exact > 0 && amt >= Math.floor(owned * 100) / 100 ? exact : Math.floor(amt * 1e6);
              onTrade(mode, side, raw, market);
            }}
          >
            {cta}
          </button>
        ) : (
          <WalletMultiButton>Connect wallet to trade</WalletMultiButton>
        )}
      </div>
      {key("freeze")}
    </section>
  );
}

const normCdf = (x: number) => {
  // Abramowitz–Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
};

/**
 * P(|final move| >= thr) given the move so far and seconds left. Volatility is the one implied by
 * the round's own threshold (thr is the median absolute move for the full round), so a fresh round
 * reads 50% and this matches what the keeper uses to keep the pool priced.
 */
function fairFlinch(moveNow: number, thr: number, secsLeft: number, duration: number): number {
  if (secsLeft <= 0) return Math.abs(moveNow) >= thr ? 1 : 0;
  const sd = (thr / 0.6745) * Math.sqrt(secsLeft / Math.max(duration, 1));
  return normCdf((-thr - moveNow) / sd) + 1 - normCdf((thr - moveNow) / sd);
}
