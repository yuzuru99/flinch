// Re-check a settlement from this browser: fetch each exchange's own public data for the seconds
// named in the resolve memo, compare the prices, and recompute the median move and the outcome.
// Nothing here goes through Flinch's servers.
import type { Proof, Side } from "./bets";

const SYM: Record<string, Record<string, string>> = {
  BTC: { binance: "BTCUSDT", okx: "BTC-USDT", coinbase: "BTC-USD", kraken: "XBTUSD" },
  ETH: { binance: "ETHUSDT", okx: "ETH-USDT", coinbase: "ETH-USD", kraken: "ETHUSD" },
  SOL: { binance: "SOLUSDT", okx: "SOL-USDT", coinbase: "SOL-USD", kraken: "SOLUSD" },
};

export type Check = { ok: boolean; how: string; got?: number };
export interface LegCheck { venue: string; start: Check; end: Check }
export interface Verdict { legs: LegCheck[]; medianPct: number | null; outcome: Side | null; matches: boolean; usable: number }

const j = async (u: string) => { const r = await fetch(u); if (!r.ok) throw new Error(`${r.status}`); return r.json(); };
const same = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-9);

/** Does `venue` show `price` as its last trade in second `sec`? */
async function check(venue: string, sym: string, price: number, sec: number): Promise<Check> {
  try {
    if (venue === "binance") {
      const k = await j(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=1s&startTime=${sec * 1000}&limit=1`);
      const c = k[0];
      if (!c || Math.floor(c[0] / 1000) !== sec) return { ok: false, how: "no 1-second candle at that second" };
      return { ok: same(Number(c[4]), price), how: "1-second candle close", got: Number(c[4]) };
    }
    if (venue === "okx") {
      const r = await j(`https://www.okx.com/api/v5/market/history-candles?instId=${sym}&bar=1s&after=${(sec + 1) * 1000}&limit=1`);
      const c = r.data?.[0];
      if (!c || Math.floor(Number(c[0]) / 1000) !== sec) return { ok: false, how: "no 1-second candle at that second" };
      return { ok: same(Number(c[4]), price), how: "1-second candle close", got: Number(c[4]) };
    }
    if (venue === "kraken") {
      const r = await j(`https://api.kraken.com/0/public/Trades?pair=${sym}&since=${sec}000000000&count=1000`);
      const rows = Object.entries(r.result as Record<string, unknown>).find(([k]) => k !== "last")?.[1] as [string, string, number][];
      const inSec = (rows || []).filter((t) => Math.floor(Number(t[2])) === sec);
      if (!inSec.length) return { ok: false, how: "no trade in that second" };
      const last = Number(inSec[inSec.length - 1][0]);
      return { ok: same(last, price), how: "last trade in that second", got: last };
    }
    if (venue === "coinbase") {
      // Coinbase has no per-second history; check the price lies inside that minute's range
      const m = Math.floor(sec / 60) * 60, iso = (s: number) => new Date(s * 1000).toISOString();
      const k = await j(`https://api.exchange.coinbase.com/products/${sym}/candles?granularity=60&start=${iso(m)}&end=${iso(m + 60)}`);
      const c = (k as number[][]).find((x) => x[0] === m);
      if (!c) return { ok: false, how: "no candle for that minute" };
      return { ok: price >= c[1] && price <= c[2], how: `inside that minute's range ${c[1]}–${c[2]}` };
    }
    return { ok: false, how: "unknown venue" };
  } catch (e) {
    return { ok: false, how: `could not reach ${venue} (${String((e as Error).message || e).slice(0, 40)})` };
  }
}

const median = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y), n = a.length; return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2; };

export async function verifyProof(asset: string, thrPct: number, p: Proof): Promise<Verdict> {
  const legs = await Promise.all(p.legs.map(async (l) => ({
    venue: l.venue,
    start: await check(l.venue, SYM[asset]?.[l.venue] ?? "", l.p0, l.s0),
    end: await check(l.venue, SYM[asset]?.[l.venue] ?? "", l.p1, l.s1),
  })));
  // recompute from the legs whose prices the exchanges confirmed
  const good = p.legs.filter((_, i) => legs[i].start.ok && legs[i].end.ok);
  const medianPct = good.length >= 3 ? median(good.map((l) => (l.p1 / l.p0 - 1) * 100)) : null;
  const outcome: Side | null = medianPct == null ? null : Math.abs(medianPct) >= thrPct ? "flinch" : "freeze";
  return { legs, medianPct, outcome, matches: outcome === p.outcome, usable: good.length };
}
