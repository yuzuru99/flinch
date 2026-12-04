// Flinch keeper — opens rolling volatility markets on the pm-AMM and settles them automatically.
//
//   Each market asks: "Does <ASSET> move at least <thr>% (up OR down) within the next 5 minutes?"
//   YES = Flinch, NO = Freeze.
//   - thr is set so the fair YES price is ~50% (calibrated on 60 days of Binance 1m data:
//     thr = 0.59 · σ_1m · √(minutes), σ_1m = EWMA (half-life 30 min) of the last 120 1m returns;
//     out-of-sample hit rate 50.8% BTC / 50.8% SOL).
//   - Start and end prices: the last Binance spot trade price before the market's on-chain start_ts
//     and end_ts (1-second kline close, public data-api.binance.vision; no API key).
//   - The resolve transaction carries a Memo with both prices and their exact seconds, so anyone
//     can re-check the outcome with one public HTTP call.
//
// CommonJS on purpose (@anchor-lang/core is CJS).

const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, TransactionInstruction, ComputeBudgetProgram } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient, randomU48 } = require("@pm-amm/sdk");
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
const DURATION = Math.max(300, Number(process.env.DURATION_SECS || 300));
const DEPOSIT = Number(process.env.DEPOSIT_USDC || 100);
const MIN_SOL = Number(process.env.MIN_SOL || 0.06);
// Rest between rounds per asset (seconds). Each market costs ~0.028 SOL of rent that the program
// never returns, so quieter assets run fewer rounds. Format: "BTC:0,SOL:600".
const GAP = Object.fromEntries((process.env.GAPS || "BTC:0,SOL:600").split(",").map((x) => { const [a, g] = x.split(":"); return [a.trim().toUpperCase(), Number(g) || 0]; }));
const K = 0.59;
const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const BINANCE = { BTC: "BTCUSDT", SOL: "SOLUSDT", ETH: "ETHUSDT" };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
const log = (...a) => console.log(new Date().toISOString(), ...a);

for (const a of ASSETS) if (!BINANCE[a]) throw new Error(`unknown asset ${a}`);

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

// ---------- reference price: last Binance spot trade before second `ts` ----------
async function priceAt(asset, ts) {
  const k = await getJson(`https://data-api.binance.vision/api/v3/klines?symbol=${BINANCE[asset]}&interval=1s&startTime=${(ts - 120) * 1000}&endTime=${ts * 1000 - 1}&limit=1000`);
  if (!Array.isArray(k) || !k.length) throw new Error("no binance print");
  const last = k[k.length - 1];
  const sec = Math.floor(last[0] / 1000);
  // Binance publishes 1 s klines with a short delay. If the last second before `ts` isn't there yet,
  // retry later instead of settling on an older print. (A second with no trades has no kline; after
  // 60 s we accept the latest earlier print, which is then the true last trade.)
  if (sec < ts - 1 && now() - ts < 60) throw new Error(`binance not caught up (${ts - 1 - sec}s behind)`);
  return { price: Number(last[4]), sec };
}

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
const NAME_RE = /^Flinch ([A-Z]+) ([0-9.]+)% (\d+)m$/;
function parseName(name) {
  const m = NAME_RE.exec(name);
  return m ? { asset: m[1], thrPct: Number(m[2]), minutes: Number(m[3]) } : null;
}

async function main() {
  const kp = loadKeypair();
  const conn = new Connection(RPC, "confirmed");
  const client = PmAmmClient.fromProvider(new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }), PROGRAM_ID, USDC_MINT);
  log(`flinch keeper ${CLUSTER} assets=${ASSETS.join(",")} duration=${DURATION}s deposit=${DEPOSIT} keeper=${kp.publicKey.toBase58()}`);

  const known = new Map(); // pda -> market summary
  let fullAt = 0, cacheAt = 0;
  const lastCreate = {};
  const failed = {};
  const settled = new Set(); // resolved in this run (the cached list can lag one refresh)
  const claimTries = {}; // pda -> failed recycle attempts
  const STATE = path.join(path.dirname(KEYPAIR), "..", `state-${CLUSTER}.json`);
  let claimed = new Set();
  try { claimed = new Set(JSON.parse(fs.readFileSync(STATE, "utf8")).claimed || []); } catch {}
  const saveState = () => fs.writeFileSync(STATE, JSON.stringify({ claimed: [...claimed].slice(-20000) }));
  const DISC = client.program.coder.accounts.memcmp("market");
  const AUTH = { memcmp: { offset: 8, bytes: kp.publicKey.toBase58() } };

  async function scan(extra) {
    const r = await conn.getProgramAccounts(PROGRAM_ID, { filters: [{ memcmp: DISC }, AUTH, ...extra], dataSlice: SLICE });
    for (const a of r) { const m = decodeSlice(a.pubkey, a.account.data); if (m.meta) known.set(a.pubkey.toBase58(), m); }
  }
  // Full history every 10 min (catches anything missed); otherwise only markets ending in the
  // current ~18 h window, which keeps each poll small however long the keeper runs.
  async function mine(force) {
    if (!force && Date.now() - cacheAt < 20000) return [...known.values()];
    if (Date.now() - fullAt > 600_000) { await scan([]); fullAt = Date.now(); }
    else { const blk = Math.floor(now() / 65536); for (const b of [blk - 1, blk, blk + 1]) await scan([endBlockFilter(b)]); }
    cacheAt = Date.now();
    return [...known.values()];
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

      // 1) open a new market per asset when none is live
      for (const asset of ASSETS) {
        const live = list.find((x) => x.meta.asset === asset && !x.resolved && x.endTs > t);
        if (live || (lastCreate[asset] && t - lastCreate[asset] < 30)) continue;
        const prevEnd = list.reduce((mx, x) => (x.meta.asset === asset ? Math.max(mx, x.endTs) : mx), 0);
        if (t < prevEnd + (GAP[asset] || 0)) continue;
        const sol = (await conn.getBalance(kp.publicKey)) / 1e9;
        if (sol < MIN_SOL) { log(`SOL low (${sol.toFixed(3)}), not opening ${asset}`); continue; }
        const usdcBal = await usdcOf(conn, kp.publicKey);
        if (usdcBal < DEPOSIT * 4) await topUp(kp.publicKey, usdcBal);
        if (usdcBal < DEPOSIT * 1.05) continue;
        lastCreate[asset] = t;
        const minutes = DURATION / 60;
        const thr = await threshold(asset, minutes);
        const name = `Flinch ${asset} ${(thr * 100).toFixed(3)}% ${minutes}m`;
        // end_ts from the cluster clock (+5 s slack: the program rejects anything under 300 s)
        const chainNow = await conn.getBlockTime(await conn.getSlot("confirmed"));
        if (!chainNow) throw new Error("no block time");
        const marketId = randomU48();
        const market = client.marketPda(marketId);
        const ixs = [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
          await client.ix.initializeMarket({ authority: kp.publicKey, marketId, endTs: chainNow + DURATION + 5, name, initialPriceBps: 5000, collateralMint: USDC_MINT }),
          await client.ix.depositLiquidity({ signer: kp.publicKey, market, amount: Math.round(DEPOSIT * 1e6), collateralMint: USDC_MINT }),
        ];
        const sig = await client.sendIxs(ixs);
        log(`opened ${name} market=${market.toBase58()} id=${marketId} tx=${sig}`);
        await mine(true);
      }

      // 2) settle expired markets (wait 8 s so the end second is final)
      for (const x of list) {
        const end = x.endTs;
        const key = x.pda.toBase58();
        if (x.resolved || settled.has(key) || t < end + 8) continue;
        if (failed[key] && t - failed[key] < 30) continue;
        try {
          const start = x.startTs;
          const s = await priceAt(x.meta.asset, start);
          const e = await priceAt(x.meta.asset, end);
          const move = e.price / s.price - 1;
          const flinch = Math.abs(move) >= x.meta.thrPct / 100;
          const memo = `flinch:v1|${x.meta.asset}|thr=${x.meta.thrPct}%|src=binance-1s|start=${s.price}@${s.sec}|end=${e.price}@${e.sec}|move=${(move * 100).toFixed(4)}%|${flinch ? "FLINCH" : "FREEZE"}`;
          const ix = await client.ix.resolveMarket({ signer: kp.publicKey, market: x.pda, side: flinch ? "yes" : "no" });
          const memoIx = new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(memo, "utf8") });
          const sig = await client.sendIxs([ix, memoIx]);
          settled.add(key);
          known.set(key, { ...x, resolved: true, winner: flinch ? 1 : 2 });
          log(`resolved ${key} ${memo} tx=${sig}`);
          await mine(true);
        } catch (err) {
          failed[key] = t;
          log(`resolve failed ${key}: ${String(err.message || err).slice(0, 200)}`);
        }
      }

      // 3) recycle liquidity from resolved markets (LP residuals, then winnings)
      for (const x of list) {
        const key = x.pda.toBase58();
        if (!x.resolved || claimed.has(key)) continue;
        if ((claimTries[key] || 0) >= 5) continue;
        // "nothing left" errors mean that step is already done (e.g. after a partial earlier attempt)
        const step = async (fn, done) => {
          try { await fn(); } catch (err) { if (!String(err.message || err).includes(done)) throw err; }
        };
        try {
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
    } catch (err) {
      log(`loop error: ${String(err.message || err).slice(0, 300)}`);
    }
    await sleep(4000);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
