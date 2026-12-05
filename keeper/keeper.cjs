// Flinch keeper — opens rolling volatility markets on the pm-AMM and settles them automatically.
//
//   Each market asks: "Does <ASSET> move at least <thr>% (up OR down) within the next 6 minutes?"
//   Entries close a minute before the end (the market's on-chain end_ts), so the last minute can't be picked off.
//   YES = Flinch, NO = Freeze.
//   - thr is set so the fair YES price is ~50% (calibrated on 60 days of Binance 1m data:
//     thr = 0.59 · σ_1m · √(minutes), σ_1m = EWMA (half-life 30 min) of the last 120 1m returns;
//     out-of-sample hit rate 50.8% BTC / 50.8% SOL).
//   - Settlement: for each of Binance, OKX, Coinbase and Kraken, the last trade before the market's
//     on-chain start_ts and end_ts + lock (public endpoints, no API keys). The outcome uses the MEDIAN of the
//     per-venue moves and needs at least 3 venues, so no single exchange can decide a round.
//   - The resolve transaction carries a Memo with every venue's prices and seconds, so anyone can
//     re-check the outcome with public HTTP calls.
//
// CommonJS on purpose (@anchor-lang/core is CJS).

const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, TransactionInstruction, ComputeBudgetProgram } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient, randomU48 } = require("@pm-amm/sdk");
const PM = require("./pmmath.cjs");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const bs58 = (() => { const m = require("bs58"); return m.default || m; })();

const CLUSTER = process.env.CLUSTER || "devnet";
const RPC = process.env.RPC_URL || (CLUSTER === "mainnet" ? "https://api.mainnet-beta.solana.com" : "https://api.devnet.solana.com");
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey(
  process.env.USDC_MINT || (CLUSTER === "mainnet" ? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" : "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"),
);
const KEYPAIR = process.env.KEYPAIR || path.join(__dirname, "secrets", `${CLUSTER}-keeper.json`);
const ASSETS = (process.env.ASSETS || "BTC,SOL").split(",").map((s) => s.trim().toUpperCase());
const DURATION = Math.max(300, Number(process.env.DURATION_SECS || 300)); // trading window (program minimum 300 s)
// Entries close LOCK seconds before the round is measured: the market's on-chain end_ts is the entry
// cutoff (the pm-AMM rejects swaps after it), and the move is measured from start to end_ts + LOCK.
const LOCK = Math.max(0, Number(process.env.LOCK_SECS ?? 60));
const DEPOSIT = Number(process.env.DEPOSIT_USDC || 100);
const MIN_SOL = Number(process.env.MIN_SOL || 0.06);
// Demand-following rounds: there is always a live round, but its length and seed follow activity.
// After a round with user trades the next is the shortest rung (6 min, full seed); every quiet round
// steps one rung longer (15 min, then 30 min) with a small seed. Rent is paid per round and the pool
// seed is what a round can lose, so both now scale with use instead of with the clock.
const LADDER = (process.env.ROUND_LADDER || "360,900,1800").split(",").map(Number).filter((x) => x >= 300 + LOCK_SECS());
const DEPOSIT_QUIET = Number(process.env.DEPOSIT_QUIET_USDC || 50);
// MODE=bet: rounds are pm-AMM Bet Vaults ("winner takes the pot, the pot is the liquidity"). Players
// stake Flinch or Freeze on the NEXT round while the current one runs; at launch the pot becomes the
// round's liquidity at the stake-implied odds, anyone can trade or exit during the round, and after
// settlement the winning stakers split what's left of the pot. The keeper stakes nothing: it only
// opens vaults, launches them, and resolves from the four-exchange median.
const MODE = process.env.MODE || "seed";
const BET_MARKET_SECS = Number(process.env.BET_MARKET_SECS || 320); // trading window after launch (program min 300 + launch slack)
const BET_IDLE_COMMIT = Number(process.env.BET_IDLE_COMMIT || 180);  // staking window when no round is live
const BET_MIN = Number(process.env.BET_MIN_USDC || 2);
const BET_VOID_GRACE = Number(process.env.BET_VOID_GRACE || 600);
function LOCK_SECS() { return Math.max(0, Number(process.env.LOCK_SECS ?? 60)); }
// Rest between rounds per asset (seconds). Each market costs ~0.028 SOL of rent that the program
// never returns, so quieter assets run fewer rounds. Format: "BTC:0,SOL:600".
const GAP = Object.fromEntries((process.env.GAPS || "BTC:0,SOL:600").split(",").map((x) => { const [a, g] = x.split(":"); return [a.trim().toUpperCase(), Number(g) || 0]; }));
const K = 0.59;
// Price keeper: nudge each live pool toward the fair odds implied by the move so far, so the pool
// never sits at a stale 50% while the answer is already clear. Spends at most PRICE_BUDGET per round.
const PRICE_KEEPER = process.env.PRICE_KEEPER !== "0";
const PRICE_BUDGET = Number(process.env.PRICE_BUDGET || 1000);
const PRICE_STEP = Number(process.env.PRICE_STEP || 60); // max per single trade
const PRICE_GAP = 0.07; // fee-free token swaps (YES<->NO) when pool and fair odds differ by more than 7 points
// USDC buys cost the keeper the 1% protocol share of the 2% fee, which was most of its losses: only when
// the pool is far off (default 15 points) and the fee-free tokens have run out.
const PRICE_GAP_USDC = Number(process.env.PRICE_GAP_USDC || 0.15);
const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const BINANCE = { BTC: "BTCUSDT", SOL: "SOLUSDT", ETH: "ETHUSDT" };

const HELPERS = import(path.join(__dirname, "pmhelpers.mjs")); // exact swap quotes (same code as the web app)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
const log = (...a) => console.log(new Date().toISOString(), ...a);


function loadKeypair() {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEYPAIR, "utf8"))));
}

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

async function usdcOf(conn, owner) {
  try { return Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC_MINT, owner))).value.amount) / 1e6; } catch { return 0; }
}
// devnet only: the pm-AMM faucet gives 1,000 mUSDC per wallet per hour
let lastFaucet = 0;
async function topUp(owner, bal) {
  if (CLUSTER !== "devnet") { log(`USDC low (${bal.toFixed(2)})`); return; }
  if (Date.now() - lastFaucet < 3600_000) return;
  lastFaucet = Date.now();
  const r = await fetchT("https://pm-amm-devnet.vercel.app/api/faucet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: owner.toBase58() }) });
  log(`faucet top-up: ${r.status}`);
}

// ---------- round ledger ----------
// After a round is settled and the keeper has recycled its liquidity, the keeper reads the market's
// own transactions, nets USDC and outcome tokens per wallet, and publishes a one-line summary as a
// memo that names the market address. The web app's Stats page reads these memos with a single
// getSignaturesForAddress call on the keeper, so the analytics are on-chain and need no indexer.
//   flinch:ledger:v1|<market>|BTC|end=<ts>|thr=0.562|win=F|trades=3|vol=12.34|kvol=40.00|keeper=-3.21|t=<addr8>:+4.10,...
const LEDGER = process.env.LEDGER !== "0";
async function buildLedgerMemo(conn, x, keeperAddr, client) {
  const sigs = (await conn.getSignaturesForAddress(x.pda, { limit: 200 })).filter((s) => !s.err).map((s) => s.signature);
  const txs = [];
  for (const sig of sigs) {   // one by one: the public RPC limits getTransaction per second
    let tx = null;
    for (let a = 0; a < 4 && !tx; a++) {
      try { tx = await conn.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0 }); }
      catch (e) { if (!String(e.message || e).includes("429")) throw e; await sleep(1500 * (a + 1)); }
    }
    if (!tx) throw new Error("rate limited");
    txs.push(tx);
    await sleep(300);
  }
  const usdc = USDC_MINT.toBase58(), yes = client.yesMint(x.pda).toBase58(), no = client.noMint(x.pda).toBase58();
  const per = {}; // owner -> { usdc, yes, no, swapUsdc }
  let trades = 0, vol = 0, kvol = 0;
  for (const tx of txs) {
    if (!tx || tx.meta.err) continue;
    const isSwap = (tx.meta.logMessages || []).some((l) => l.includes("Instruction: Swap"));
    const d = {};
    const pre = tx.meta.preTokenBalances || [], post = tx.meta.postTokenBalances || [];
    for (const i of new Set([...pre, ...post].map((b) => b.accountIndex))) {
      const a = pre.find((b) => b.accountIndex === i), b = post.find((b) => b.accountIndex === i);
      const bal = b || a, mint = bal.mint, owner = bal.owner;
      if (!owner || ![usdc, yes, no].includes(mint)) continue;
      const delta = Number((b && b.uiTokenAmount.uiAmount) || 0) - Number((a && a.uiTokenAmount.uiAmount) || 0);
      const o = (d[owner] = d[owner] || { usdc: 0, yes: 0, no: 0 });
      o[mint === usdc ? "usdc" : mint === yes ? "yes" : "no"] += delta;
    }
    const signer = tx.transaction.message.accountKeys.find((k) => k.signer).pubkey.toBase58();
    for (const [owner, v] of Object.entries(d)) {
      if (!PublicKey.isOnCurve(new PublicKey(owner).toBytes())) continue; // vault / PDAs
      const o = (per[owner] = per[owner] || { usdc: 0, yes: 0, no: 0 });
      o.usdc += v.usdc; o.yes += v.yes; o.no += v.no;
    }
    if (isSwap && d[signer]) {
      const amt = Math.abs(d[signer].usdc);
      if (signer === keeperAddr) kvol += amt; else { trades++; vol += amt; }
    }
  }
  // result per wallet = USDC in/out over the round + winning shares still held (each pays 1)
  const win = x.winner === 1 ? "yes" : "no";
  const res = Object.entries(per).map(([o, v]) => [o, v.usdc + Math.max(0, v[win])]);
  const keeperRes = (res.find(([o]) => o === keeperAddr) || [0, 0])[1];
  const traders = res.filter(([o]) => o !== keeperAddr).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 8);
  const f2 = (v) => (v >= 0 ? "+" : "") + v.toFixed(2);
  return [
    "flinch:ledger:v1", x.pda.toBase58(), x.meta.asset, `end=${x.endTs}`, `thr=${x.meta.thrPct}`, `win=${x.winner === 1 ? "F" : "Z"}`,
    `trades=${trades}`, `vol=${vol.toFixed(2)}`, `kvol=${kvol.toFixed(2)}`, `keeper=${f2(keeperRes)}`,
    `t=${traders.map(([o, v]) => `${o.slice(0, 8)}:${f2(v)}`).join(",")}`,
  ].join("|");
}

// ---------- market discovery ----------
// Market account layout (pm-AMM IDL): start_ts @176, end_ts @184, resolved @312, winning_side @313,
// name[64] @315. We fetch only that 203-byte slice instead of whole accounts.
const SLICE = { offset: 176, length: 203 };
function decodeSlice(pubkey, d) {
  const nameBytes = d.subarray(139, 203);
  const z = nameBytes.indexOf(0);
  const name = Buffer.from(z >= 0 ? nameBytes.subarray(0, z) : nameBytes).toString("utf8");
  return {
    pda: pubkey,
    startTs: Number(d.readBigInt64LE(0)),
    endTs: Number(d.readBigInt64LE(8)),
    resolved: d[136] === 1,
    winner: d[137],
    meta: parseName(name),
  };
}
// end_ts window: markets whose end_ts shares its top 6 bytes with `block` (65,536-second blocks, ~18 h)
function endBlockFilter(block) {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(block) * 65536n);
  return { memcmp: { offset: 186, bytes: bs58.encode(b.subarray(2)) } };
}

// Market name: "Flinch BTC 0.123% 5m"
// "Flinch BTC 0.123% 6m L60": 6-minute round whose entries close 60 s before the end (no L = no lock)
const NAME_RE = /^Flinch ([A-Z]+) ([0-9.]+)% (\d+)m(?: L(\d+))?$/;
function parseName(name) {
  const m = NAME_RE.exec(name);
  return m ? { asset: m[1], thrPct: Number(m[2]), minutes: Number(m[3]), lock: Number(m[4] || 0) } : null;
}
const settleTs = (x) => x.endTs + (x.meta.lock || 0);

async function main() {
  for (const a of ASSETS) if (!BINANCE[a] || !VENUES[a]) throw new Error(`unknown asset ${a}`);
  const kp = loadKeypair();
  const conn = new Connection(RPC, "confirmed");
  const client = PmAmmClient.fromProvider(new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }), PROGRAM_ID, USDC_MINT);
  // remember every signature the keeper sends: any other signature on a market is a user's
  const ownSigs = new Set();
  const sendIxs0 = client.sendIxs.bind(client);
  client.sendIxs = async (ixs, signers) => { const sig = await sendIxs0(ixs, signers); ownSigs.add(sig); return sig; };
  const userCache = {};
  /** Number of user (non-keeper) transactions on a market, cached for `maxAge` seconds. */
  async function userTxs(x, maxAge = 30) {
    const key = x.pda.toBase58(), c = userCache[key];
    if (c && now() - c.at < maxAge) return c.n;
    const sigs = (await conn.getSignaturesForAddress(x.pda, { limit: 200 })).filter((s) => !s.err);
    const n = sigs.filter((s) => !ownSigs.has(s.signature)).length;
    userCache[key] = { at: now(), n };
    return n;
  }
  log(`flinch keeper ${CLUSTER} assets=${ASSETS.join(",")} ladder=${LADDER.join("/")}s lock=${LOCK}s deposit=${DEPOSIT}/${DEPOSIT_QUIET} keeper=${kp.publicKey.toBase58()}`);

  const known = new Map(); // pda -> market summary
  let fullAt = 0, cacheAt = 0;
  const lastCreate = {};
  const failed = {};
  const settled = new Set(); // resolved in this run (the cached list can lag one refresh)
  const claimTries = {}; // pda -> failed recycle attempts
  const snapTry = {}; // pda -> last start-snapshot attempt
  const pkAt = {}, pkSpent = {}, pkClaim = {}; // price keeper: last check, raw USDC spent, last residual claim
  const STATE = path.join(path.dirname(KEYPAIR), "..", `state-${CLUSTER}.json`);
  let claimed = new Set();
  let starts = {}; // pda -> venue snapshot at start_ts (taken right after the round opens)
  let ledgered = new Set(); // rounds whose ledger memo is on chain
  let streak = {}; // asset -> quiet rounds in a row
  let trackedFrom = 0; // rounds opened after this time have every keeper signature recorded
  let bets = {}; // bet vault pda -> { asset, commitEnd, market, dead }
  try {
    const st = JSON.parse(fs.readFileSync(STATE, "utf8"));
    claimed = new Set(st.claimed || []); starts = st.starts || {}; ledgered = new Set(st.ledgered || []);
    bets = st.bets || {}; streak = st.streak || {}; trackedFrom = st.trackedFrom || 0; for (const sg of st.ownSigs || []) ownSigs.add(sg);
  } catch {}
  const saveState = () => {
    const keep = Object.fromEntries(Object.entries(starts).slice(-500));
    fs.writeFileSync(STATE, JSON.stringify({ claimed: [...claimed].slice(-20000), starts: keep, ledgered: [...ledgered].slice(-20000), bets: Object.fromEntries(Object.entries(bets).slice(-3000)), streak, trackedFrom, ownSigs: [...ownSigs].slice(-6000) }));
  };
  if (!trackedFrom) trackedFrom = now();
  const ledgerTries = {};
  const DISC = client.program.coder.accounts.memcmp("market");
  const AUTH = { memcmp: { offset: 8, bytes: kp.publicKey.toBase58() } };

  async function scan(extra) {
    const r = await conn.getProgramAccounts(PROGRAM_ID, { filters: [{ memcmp: DISC }, AUTH, ...extra], dataSlice: SLICE });
    for (const a of r) { const m = decodeSlice(a.pubkey, a.account.data); if (m.meta) known.set(a.pubkey.toBase58(), m); }
  }
  // Full history every 10 min (catches anything missed); otherwise only markets ending in the
  // current ~18 h window, which keeps each poll small however long the keeper runs.
  // bet-vault rounds: the market's authority is its vault, so they're found through the vaults we opened
  async function scanBets() {
    const byMarket = Object.entries(bets).filter(([, b]) => b.market).map(([v, b]) => [b.market, v]);
    const want = byMarket.filter(([mk]) => { const k = known.get(mk); return !k || !k.resolved; });
    for (let i = 0; i < want.length; i += 100) {
      const chunk = want.slice(i, i + 100);
      const infos = await conn.getMultipleAccountsInfo(chunk.map(([mk]) => new PublicKey(mk)));
      infos.forEach((a, j) => {
        if (!a) return;
        const m = decodeSlice(new PublicKey(chunk[j][0]), a.data.subarray(SLICE.offset, SLICE.offset + SLICE.length));
        if (m.meta) known.set(chunk[j][0], { ...m, bet: chunk[j][1] });
      });
    }
  }
  async function mine(force) {
    if (!force && Date.now() - cacheAt < 20000) return [...known.values()];
    await scanBets();
    if (Date.now() - fullAt > 600_000) { await scan([]); fullAt = Date.now(); }
    else { const blk = Math.floor(now() / 65536); for (const b of [blk - 1, blk, blk + 1]) await scan([endBlockFilter(b)]); }
    cacheAt = Date.now();
    return [...known.values()];
  }

  if (process.env.SNAP_TEST) {
    // diagnostics: venue prices now and 5 minutes ago (no transactions)
    for (const a of ASSETS) {
      const te = now() - 15, tsn = te - 300;
      const t0 = Date.now(); const s0 = await snapshot(a, tsn); const s1 = await snapshot(a, te);
      const moves = Object.keys(s0).filter((v) => s0[v].price && s1[v].price).map((v) => [v, ((s1[v].price / s0[v].price - 1) * 100).toFixed(4)]);
      console.log(a, JSON.stringify({ start: s0, end: s1, moves, median: (median(moves.map((m) => Number(m[1])))).toFixed(4), ms: Date.now() - t0 }));
    }
    return;
  }
  if (process.env.LEDGER_TEST) {
    // diagnostics: print the ledger memo for the newest few settled rounds (no transactions)
    await scan([]);
    const done = [...known.values()].filter((m) => m.resolved).sort((a, b) => b.endTs - a.endTs).slice(0, Number(process.env.LEDGER_TEST) || 3);
    for (const m of done) console.log((await buildLedgerMemo(conn, m, kp.publicKey.toBase58(), client)));
    return;
  }
  if (process.env.SCAN_ONLY) {
    // diagnostics: print what discovery sees, then exit (no transactions)
    await scan([]); const full = known.size; known.clear();
    const blk = Math.floor(now() / 65536); for (const b of [blk - 1, blk, blk + 1]) await scan([endBlockFilter(b)]);
    console.log(JSON.stringify({ full, windowed: known.size, sample: [...known.values()].slice(0, 3).map((m) => ({ ...m, pda: m.pda.toBase58() })) }, null, 1));
    return;
  }

  for (;;) {
    try {
      const t = now();
      const list = await mine(false);

      // 1b) bet mode: keep a staking vault open for each asset's next round, launch it when staking ends
      if (MODE === "bet") for (const asset of ASSETS) {
        const live = list.find((x) => x.meta.asset === asset && !x.resolved && settleTs(x) > t);
        let launchedNow = false;
        for (const [pda, b] of Object.entries(bets)) {
          if (b.asset !== asset || b.market || b.dead || t < b.commitEnd) continue;
          try {
            const v = await client.fetchBetVault(new PublicKey(pda));
            const yes = v.yesTotal.toNumber() / 1e6, no = v.noTotal.toNumber() / 1e6, p = yes / Math.max(1e-9, yes + no);
            if (v.launched) { b.market = v.market.toBase58(); saveState(); continue; }
            if (!(yes > 0 && no > 0 && p >= 0.01 && p <= 0.99 && yes + no >= BET_MIN)) {
              b.dead = true; saveState();
              log(`bet ${asset} ${pda} not launched: Flinch ${yes} / Freeze ${no} (stakers can refund)`);
              continue;
            }
            const r = await client.send.launchBetVault(new PublicKey(pda));
            b.market = r.marketPda; saveState();
            launchedNow = true;
            log(`launched ${asset} round from bets: Flinch ${yes} / Freeze ${no} (opens at ${(p * 100).toFixed(1)}%) market=${r.marketPda} tx=${r.signature}`);
            await mine(true);
          } catch (err) {
            log(`launch ${pda}: ${String(err.message || err).slice(0, 200)}`);
            if (t > b.commitEnd + 25) { b.dead = true; saveState(); }
          }
        }
        const open = Object.values(bets).some((b) => b.asset === asset && !b.market && !b.dead && b.commitEnd > t);
        // just launched: open the next vault on the next loop, when the new round is in the list
        if (open || launchedNow || (lastCreate[asset] && t - lastCreate[asset] < 20)) continue;
        const sol = (await conn.getBalance(kp.publicKey)) / 1e9;
        if (sol < MIN_SOL) { log(`SOL low (${sol.toFixed(3)}), not opening ${asset} bets`); continue; }
        lastCreate[asset] = t;
        // staking for the next round ends when the live round settles; with nothing live, a short window
        const chainNow = await conn.getBlockTime(await conn.getSlot("confirmed"));
        if (!chainNow) throw new Error("no block time");
        const commitEnd = live ? Math.max(settleTs(live) + 1, chainNow + 60) : chainNow + BET_IDLE_COMMIT;
        const total = BET_MARKET_SECS + LOCK, minutes = total / 60;
        const thr = await threshold(asset, minutes);
        const name = `Flinch ${asset} ${(thr * 100).toFixed(3)}% ${Math.round(minutes)}m${LOCK ? ` L${LOCK}` : ""}`;
        const r = await client.send.createBetVault({ name, commitDurationSecs: commitEnd - chainNow, marketDurationSecs: BET_MARKET_SECS, minTotal: BET_MIN, lpBps: 10000, voidGraceSecs: BET_VOID_GRACE });
        bets[r.betVaultPda] = { asset, commitEnd, market: null, dead: false };
        saveState();
        log(`bets open ${name} vault=${r.betVaultPda} staking until ${new Date(commitEnd * 1000).toISOString().slice(11, 19)} tx=${r.signature}`);
      }

      // 1) open a new market per asset when none is live
      if (MODE !== "bet") for (const asset of ASSETS) {
        const live = list.find((x) => x.meta.asset === asset && !x.resolved && settleTs(x) > t);
        if (live || (lastCreate[asset] && t - lastCreate[asset] < 30)) continue;
        const prevEnd = list.reduce((mx, x) => (x.meta.asset === asset ? Math.max(mx, settleTs(x)) : mx), 0);
        if (t < prevEnd + (GAP[asset] || 0)) continue;
        const sol = (await conn.getBalance(kp.publicKey)) / 1e9;
        if (sol < MIN_SOL) { log(`SOL low (${sol.toFixed(3)}), not opening ${asset}`); continue; }
        // was the previous round used? (unknown counts as used: fall back to the short, full round)
        const prev = list.filter((x) => x.meta.asset === asset).sort((a, b) => b.startTs - a.startTs)[0];
        let used = true;
        if (prev && prev.startTs > trackedFrom) { try { used = (await userTxs(prev, 0)) > 0; } catch { used = true; } }
        streak[asset] = used ? 0 : (streak[asset] || 0) + 1;
        const total = LADDER.length ? LADDER[Math.min(streak[asset], LADDER.length - 1)] : DURATION + LOCK;
        const deposit = used ? DEPOSIT : Math.min(DEPOSIT, DEPOSIT_QUIET);
        const usdcBal = await usdcOf(conn, kp.publicKey);
        if (usdcBal < DEPOSIT * 4) await topUp(kp.publicKey, usdcBal);
        if (usdcBal < deposit * 1.05) continue;
        lastCreate[asset] = t;
        const tradeSecs = total - LOCK;
        const minutes = total / 60; // the move is measured over trading + lock
        const thr = await threshold(asset, minutes);
        const name = `Flinch ${asset} ${(thr * 100).toFixed(3)}% ${Math.round(minutes)}m${LOCK ? ` L${LOCK}` : ""}`;
        // end_ts from the cluster clock (+5 s slack: the program rejects anything under 300 s)
        const chainNow = await conn.getBlockTime(await conn.getSlot("confirmed"));
        if (!chainNow) throw new Error("no block time");
        const marketId = randomU48();
        const market = client.marketPda(marketId);
        const ixs = [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
          await client.ix.initializeMarket({ authority: kp.publicKey, marketId, endTs: chainNow + tradeSecs + 5, name, initialPriceBps: 5000, collateralMint: USDC_MINT }),
          await client.ix.depositLiquidity({ signer: kp.publicKey, market, amount: Math.round(deposit * 1e6), collateralMint: USDC_MINT }),
        ];
        const sig = await client.sendIxs(ixs);
        saveState();
        log(`opened ${name} market=${market.toBase58()} seed=${deposit} ${used ? "after a used round" : `quiet x${streak[asset]}`} id=${marketId} tx=${sig}`);
        await mine(true);
      }

      // 2) record each round's start snapshot as soon as the venues have it
      for (const x of list) {
        const key = x.pda.toBase58();
        if (x.resolved || starts[key] || t < x.startTs + 3) continue;
        if (snapTry[key] && t - snapTry[key] < 10) continue;
        snapTry[key] = t;
        const snap = await snapshot(x.meta.asset, x.startTs);
        if (Object.values(snap).filter((v) => v.price).length >= 3) { starts[key] = snap; saveState(); }
      }

      // 2b) price keeper
      if (PRICE_KEEPER) {
        const px = {};
        for (const x of list) {
          const key = x.pda.toBase58();
          if (x.bet) continue; // the pot is the stakers' money: the keeper doesn't trade against it
          if (x.resolved || t >= x.endTs - 8 || t < x.startTs + 3) continue;
          if (pkAt[key] && t - pkAt[key] < 10) continue;
          const s0 = starts[key] && starts[key].binance && starts[key].binance.price;
          if (!s0) continue;
          pkAt[key] = t;
          try {
            if (px[x.meta.asset] == null) {
              const k = await getJson(`https://data-api.binance.vision/api/v3/klines?symbol=${BINANCE[x.meta.asset]}&interval=1s&limit=2`);
              px[x.meta.asset] = Number(k[k.length - 1][4]);
            }
            const fair = PM.fairFlinch(px[x.meta.asset] / s0 - 1, x.meta.thrPct / 100, settleTs(x) - t, settleTs(x) - x.startTs);
            const acc = await client.fetchMarket(x.pda);
            if (!acc || acc.resolved) continue;
            const st = PM.state(acc, now());
            if (Math.abs(fair - st.price) < PRICE_GAP) continue;
            const target = Math.min(0.98, Math.max(0.02, fair));
            const tr = PM.tradeToPrice(st, target);
            const H = await HELPERS;
            // 1) fee-free first: YES/NO tokens the keeper holds as the pool's LP (residuals released
            //    as liquidity decays) or from earlier price-keeping trades, swapped YES<->NO.
            if (!pkClaim[key] || t - pkClaim[key] >= 30) {
              pkClaim[key] = t;
              await client.send.claimLpResiduals(x.pda).catch(() => {});
            }
            const tokMint = tr.tokenDir === "noToYes" ? client.noMint(x.pda) : client.yesMint(x.pda);
            let held = 0;
            try { held = Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(tokMint, kp.publicKey))).value.amount); } catch {}
            const tokAmt = Math.min(held, tr.tokens, Math.round(PRICE_STEP * 1e6));
            if (tokAmt >= 100_000) {
              const acc2 = await client.fetchMarket(x.pda);
              const q2 = H.quoteSwap(acc2, tr.tokenDir, tokAmt, now());
              const sig2 = await client.send.swap(x.pda, tr.tokenDir, tokAmt, H.minOutput(q2, 300));
              log(`price ${x.meta.asset} pool ${(st.price * 100).toFixed(1)}% -> fair ${(fair * 100).toFixed(1)}%: ${tr.tokenDir} ${(tokAmt / 1e6).toFixed(2)} (fee-free) tx=${sig2}`);
              continue;   // re-check next cycle; USDC only if tokens run out
            }
            // 2) otherwise buy with USDC (2% fee, half of it back to the keeper as creator), only when far off
            if (Math.abs(fair - st.price) < PRICE_GAP_USDC) continue;
            // nobody has traded this round: the quote can wait for the fee-free path, don't pay the fee
            if ((await userTxs(x).catch(() => 1)) === 0) continue;
            const left = Math.round(PRICE_BUDGET * 1e6) - (pkSpent[key] || 0);
            const amount = Math.min(tr.amount, left, Math.round(PRICE_STEP * 1e6));
            if (amount < 500_000) continue;
            const q = H.quoteSwap(acc, tr.dir, amount, now());
            const sig = await client.send.swap(x.pda, tr.dir, amount, H.minOutput(q, 300));
            pkSpent[key] = (pkSpent[key] || 0) + amount;
            log(`price ${x.meta.asset} pool ${(st.price * 100).toFixed(1)}% -> fair ${(fair * 100).toFixed(1)}%: ${tr.dir} ${(amount / 1e6).toFixed(2)} tx=${sig}`);
          } catch (err) {
            log(`price keeper ${key}: ${String(err.message || err).slice(0, 160)}`);
          }
        }
      }

      // 3) settle expired rounds from the median move across venues (wait 8 s so the end second is final)
      for (const x of list) {
        const end = settleTs(x);
        const key = x.pda.toBase58();
        if (x.resolved || settled.has(key) || t < end + 8) continue;
        if (failed[key] && t - failed[key] < 30) continue;
        try {
          const s0 = starts[key] || (await snapshot(x.meta.asset, x.startTs));
          const s1 = await snapshot(x.meta.asset, end);
          const legs = [];
          for (const v of Object.keys(VENUES[x.meta.asset])) {
            if (s0[v] && s0[v].price && s1[v] && s1[v].price) legs.push({ v, move: s1[v].price / s0[v].price - 1, a: s0[v], b: s1[v] });
          }
          if (legs.length < 3) throw new Error(`only ${legs.length} venues: ${JSON.stringify(s1).slice(0, 160)}`);
          const move = median(legs.map((l) => l.move));
          const flinch = Math.abs(move) >= x.meta.thrPct / 100;
          const parts = legs.map((l) => `${l.v}=${l.a.price}@${l.a.sec}>${l.b.price}@${l.b.sec}`).join(";");
          const memo = `flinch:v3|${key}|${x.meta.asset}|thr=${x.meta.thrPct}%|median_move=${(move * 100).toFixed(4)}%|${flinch ? "FLINCH" : "FREEZE"}|${parts}`;
          const memoIx = new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(memo, "utf8") });
          let sig;
          if (x.bet) {
            // bet round: resolve through the vault (it is the market's authority), memo in the same tx;
            // settle_bet_vault (freezes the winners' payout pool) follows in the recycle step
            const ix = await client.ix.resolveBetVault({ resolver: kp.publicKey, betVault: new PublicKey(x.bet), market: x.pda, side: flinch ? "yes" : "no" });
            sig = await client.sendIxs([ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ix, memoIx]);
          } else {
            const ix = await client.ix.resolveMarket({ signer: kp.publicKey, market: x.pda, side: flinch ? "yes" : "no" });
            sig = await client.sendIxs([ix, memoIx]);
          }
          settled.add(key);
          known.set(key, { ...x, resolved: true, winner: flinch ? 1 : 2 });
          delete starts[key];
          saveState();
          log(`resolved ${key} ${memo} tx=${sig}`);
          await mine(true);
        } catch (err) {
          failed[key] = t;
          log(`resolve failed ${key}: ${String(err.message || err).slice(0, 240)}`);
        }
      }

      // 4) recycle liquidity from resolved markets (LP residuals, then winnings)
      for (const x of list) {
        const key = x.pda.toBase58();
        if (!x.resolved || claimed.has(key)) continue;
        if ((claimTries[key] || 0) >= 5) continue;
        // "nothing left" errors mean that step is already done (e.g. after a partial earlier attempt)
        const step = async (fn, done) => {
          try { await fn(); } catch (err) { if (!String(err.message || err).includes(done)) throw err; }
        };
        try {
          if (x.bet) {
            // the keeper holds nothing in a bet round; settling lets the winning stakers claim
            await step(() => client.send.settleBetVault(new PublicKey(x.bet)), "AlreadySettled");
            claimed.add(key); saveState();
            log(`settled bets for ${key}`);
            continue;
          }
          await step(() => client.send.claimLpResiduals(x.pda), "NoResidualsToClaim");
          await step(() => client.send.claimWinnings(x.pda), "InsufficientBalance");
          claimed.add(key);
          saveState();
        } catch (err) {
          claimTries[key] = (claimTries[key] || 0) + 1;
          log(`recycle ${key} attempt ${claimTries[key]}: ${String(err.message || err).slice(0, 160)}`);
          if (claimTries[key] >= 5) log(`recycle ${key}: giving up after 5 attempts`);
        }
      }
      // 5) publish one round's ledger per loop as an on-chain memo (newest first; older rounds backfill)
      if (LEDGER) {
        const next = list
          .filter((x) => x.resolved && claimed.has(x.pda.toBase58()) && !ledgered.has(x.pda.toBase58()) && (ledgerTries[x.pda.toBase58()] || 0) < 3)
          .sort((a, b) => b.endTs - a.endTs)[0];
        if (next) {
          const key = next.pda.toBase58();
          try {
            const memo = await buildLedgerMemo(conn, next, kp.publicKey.toBase58(), client);
            const memoIx = new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(memo, "utf8") });
            await client.sendIxs([memoIx]);
            ledgered.add(key);
            saveState();
          } catch (err) {
            ledgerTries[key] = (ledgerTries[key] || 0) + 1;
            log(`ledger ${key}: ${String(err.message || err).slice(0, 160)}`);
          }
        }
      }
    } catch (err) {
      log(`loop error: ${String(err.message || err).slice(0, 300)}`);
    }
    await sleep(4000);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
