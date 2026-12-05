// Reference prices for Flinch: four exchanges, last trade before a given second, and the median.
// Shared by the resolver (resolver.cjs) and the legacy round keeper (keeper.cjs).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
const K = 0.59; // threshold constant: 0.59 x sigma_1m x sqrt(minutes) is a ~50% move
const BINANCE = { BTC: "BTCUSDT", SOL: "SOLUSDT", ETH: "ETHUSDT" };

async function fetchT(url, opts = {}, ms = 10000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); } finally { clearTimeout(t); }
}

async function getJson(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetchT(url);
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return await r.json();
    } catch (e) {
      last = e;
      await sleep(1000 * (i + 1));
    }
  }
  throw last;
}

// ---------- threshold (fair ~50%) ----------
async function threshold(asset, minutes) {
  const k = await getJson(`https://data-api.binance.vision/api/v3/klines?symbol=${BINANCE[asset]}&interval=1m&limit=122`);
  const c = k.slice(0, -1).map((x) => +x[4]); // drop the still-open minute
  const r = [];
  for (let i = 1; i < c.length; i++) r.push(Math.log(c[i] / c[i - 1]));
  const w = Math.pow(0.5, 1 / 30);
  let num = 0, den = 0, a = 1;
  for (let i = r.length - 1; i >= 0; i--) { num += a * r[i] * r[i]; den += a; a *= w; }
  const s1 = Math.sqrt(num / den);
  if (!(s1 > 0)) throw new Error("bad sigma");
  return K * s1 * Math.sqrt(minutes);
}

// ---------- reference prices: four exchanges, last trade before second `ts` ----------
// Settlement uses the MEDIAN of the per-venue moves (end/start - 1), so a single exchange that is
// down, lagging or briefly off-market cannot decide a round, and USD vs USDT quotes don't matter.
const VENUES = {
  BTC: { binance: "BTCUSDT", okx: "BTC-USDT", coinbase: "BTC-USD", kraken: "XBTUSD" },
  SOL: { binance: "SOLUSDT", okx: "SOL-USDT", coinbase: "SOL-USD", kraken: "SOLUSD" },
  ETH: { binance: "ETHUSDT", okx: "ETH-USDT", coinbase: "ETH-USD", kraken: "ETHUSD" },
};
const fresh = (sec, ts) => {
  // the venue must already show the last second before ts (or, after 60 s, a quiet second is final)
  if (sec < ts - 1 && now() - ts < 60) throw new Error(`not caught up (${ts - 1 - sec}s behind)`);
};
const PRICE_AT = {
  async binance(sym, ts) {
    const k = await getJson(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=1s&startTime=${(ts - 120) * 1000}&endTime=${ts * 1000 - 1}&limit=1000`);
    if (!Array.isArray(k) || !k.length) throw new Error("no print");
    const last = k[k.length - 1], sec = Math.floor(last[0] / 1000);
    fresh(sec, ts);
    return { price: Number(last[4]), sec };
  },
  async okx(sym, ts) {
    const j = await getJson(`https://www.okx.com/api/v5/market/history-candles?instId=${sym}&bar=1s&after=${ts * 1000}&limit=1`);
    const c = j && j.data && j.data[0];
    if (!c) throw new Error("no print");
    const sec = Math.floor(Number(c[0]) / 1000);
    fresh(sec, ts);
    return { price: Number(c[4]), sec };
  },
  async kraken(sym, ts) {
    const j = await getJson(`https://api.kraken.com/0/public/Trades?pair=${sym}&since=${(ts - 60) * 1e9}`);
    if (!j || (j.error && j.error.length)) throw new Error(`kraken ${j && j.error}`);
    const rows = Object.entries(j.result).find(([k]) => k !== "last")[1];
    const before = rows.filter((r) => Number(r[2]) < ts);
    if (!before.length) throw new Error("no print");
    if (Number(j.result.last) / 1e9 < ts && now() - ts < 60) throw new Error("not caught up");
    const last = before[before.length - 1];
    return { price: Number(last[0]), sec: Math.floor(Number(last[2])) };
  },
  async coinbase(sym, ts) {
    // newest-first pages of 1,000 trades; walk back until we pass `ts`
    let url = `https://api.exchange.coinbase.com/products/${sym}/trades?limit=1000`, newestSeen = 0;
    for (let page = 0; page < 25; page++) {
      const r = await fetchT(url, { headers: { "user-agent": "flinch-keeper" } });
      if (!r.ok) throw new Error(`coinbase ${r.status}`);
      const rows = await r.json();
      if (!rows.length) break;
      for (const x of rows) {
        const t = Date.parse(x.time) / 1000;
        newestSeen = Math.max(newestSeen, t);
        if (t < ts) return { price: Number(x.price), sec: Math.floor(t) };
      }
      if (newestSeen < ts && now() - ts < 60) throw new Error("not caught up");
      const after = r.headers.get("cb-after");
      if (!after) break;
      url = `https://api.exchange.coinbase.com/products/${sym}/trades?limit=1000&after=${after}`;
      await sleep(150);
    }
    throw new Error("history too deep");
  },
};

/** Prices from every venue at second `ts`; venues that fail are left out. */
async function snapshot(asset, ts) {
  const out = {};
  await Promise.all(Object.entries(VENUES[asset]).map(async ([v, sym]) => {
    try { out[v] = await PRICE_AT[v](sym, ts); } catch (e) { out[v] = { error: String(e.message || e).slice(0, 80) }; }
  }));
  return out;
}

const median = (xs) => { const a = [...xs].sort((x, y) => x - y); const n = a.length; return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2; };

module.exports = { VENUES, PRICE_AT, snapshot, median, threshold, getJson, fetchT, K, BINANCE };
