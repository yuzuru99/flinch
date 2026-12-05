// GET /api/vol  — Flinch's volatility feed.
// For BTC and SOL: one-minute volatility (EWMA, half-life 30 min, last 120 closed minutes of Binance
// spot) and the move that is a coin flip over 1, 5, 6 (one Flinch round) and 15 minutes: thr = 0.59 · σ · √minutes, the
// same rule the keeper uses to open rounds (out-of-sample hit rate 50.8%).
// Optional ?move=<pct so far>&left=<seconds>&thr=<pct>&dur=<seconds> also returns the fair odds that
// the final move ends at least thr away from the start, as the keeper prices it.
const SYMBOLS = { BTC: "BTCUSDT", ETH: "ETHUSDT", SOL: "SOLUSDT" };
const K = 0.59;

function erf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}
const cdf = (z) => 0.5 * (1 + erf(z / Math.SQRT2));

async function sigma(symbol) {
  const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=1m&limit=122`);
  if (!r.ok) throw new Error(`binance ${r.status}`);
  const k = await r.json();
  const c = k.slice(0, -1).map((x) => Number(x[4]));
  const w = Math.pow(0.5, 1 / 30);
  let num = 0, den = 0, a = 1;
  for (let i = c.length - 1; i > 0; i--) { const lr = Math.log(c[i] / c[i - 1]); num += a * lr * lr; den += a; a *= w; }
  return { sigma1m: Math.sqrt(num / den), last: c[c.length - 1], asOf: Math.floor(k[k.length - 2][0] / 1000) + 60 };
}

export default async function handler(req, res) {
  try {
    const out = { source: "binance spot 1m, EWMA half-life 30 min over 120 min", k: K, assets: {} };
    for (const [asset, sym] of Object.entries(SYMBOLS)) {
      const s = await sigma(sym);
      out.assets[asset] = {
        price: s.last,
        asOf: s.asOf,
        sigma1mPct: +(s.sigma1m * 100).toFixed(4),
        fiftyFiftyMovePct: Object.fromEntries([1, 5, 6, 15, 30, 60].map((m) => [`${m}m`, +(K * s.sigma1m * Math.sqrt(m) * 100).toFixed(4)])),
      };
    }
    const q = req.query || {};
    if (q.thr != null && q.left != null) {
      const move = Number(q.move || 0) / 100, thr = Number(q.thr) / 100, left = Number(q.left), dur = Number(q.dur || 360);
      const sd = (thr / 0.6745) * Math.sqrt(Math.max(left, 0) / Math.max(dur, 1));
      out.fairFlinch = left <= 0 ? (Math.abs(move) >= thr ? 1 : 0) : +(cdf((-thr - move) / sd) + 1 - cdf((thr - move) / sd)).toFixed(4);
    }
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("cache-control", "public, s-maxage=20, stale-while-revalidate=40");
    res.status(200).json(out);
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
}
