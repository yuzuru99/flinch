// Flinch resolver v4
//
// Resolves pm-AMM Bet Vaults that name this key as their resolver. Players create the bets (a 1v1
// challenge or an open bet) and fund them; the resolver never holds player money. It:
//   1. finds vaults whose `resolver` field is its key,
//   2. when staking closes, launches valid vaults that carry a launch deposit (paid by the creator),
//      and returns the deposit of vaults that can't or don't need to be launched by it,
//   3. after the measurement window, resolves from the median move of four exchanges with a memo of
//      every venue's prices and seconds, then settles so winners can claim.
// Anything else is left alone: players get their stakes back through refund_bet or void_bet_vault.
//
// Bet format (vault name): "Flinch <BTC|ETH|SOL> <X>% <M>m". Flinch (YES) wins when the median move
// from the market's start second to start + M minutes is at least X% up or down; Freeze (NO) otherwise.
// The same code runs on devnet and mainnet; only the env differs (CLUSTER, RPC_URL, USDC_MINT, KEYPAIR).
const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction, ComputeBudgetProgram, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient, decodeName } = require("@pm-amm/sdk");
const bs58 = (() => { const m = require("bs58"); return m.default || m; })();
const { snapshot, median, getJson } = require("./venues.cjs");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");

const CLUSTER = process.env.CLUSTER || "devnet";
const RPC_URL = process.env.RPC_URL || (CLUSTER === "mainnet" ? "https://api.mainnet-beta.solana.com" : "https://api.devnet.solana.com");
const PROGRAM_ID = new PublicKey(process.env.PROGRAM_ID || "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey(process.env.USDC_MINT || (CLUSTER === "mainnet" ? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" : "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"));
const KEYPAIR = process.env.KEYPAIR || path.join(__dirname, "secrets", `${CLUSTER}-keeper.json`);
const STATE = process.env.STATE || path.join(__dirname, `resolver-state-${CLUSTER}.json`);
const READ_ONLY = process.env.READ_ONLY === "1"; // scan and evaluate, never send a transaction
const DEPOSIT_LAMPORTS = Math.round(Number(process.env.DEPOSIT_SOL || 0.03) * LAMPORTS_PER_SOL);
const MIN_MINUTES = 5, MAX_MINUTES = 1440;
const MIN_GRACE = 600;          // void_grace_secs the vault must allow, so a resolver hiccup never strands a bet
const LAUNCH_SLACK = 25;        // a market must leave at least this many seconds after staking closes to launch in
const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
// Rent rebate: after a bet Flinch launched settles, half of the app fees that bet actually paid go
// back to the creator in SOL, up to the deposit. Flinch never pays out more than the bet brought in.
const REBATE_SHARE = Number(process.env.REBATE_SHARE || 0.5);
const NAME_RE = /^Flinch (BTC|ETH|SOL) ([0-9]+(?:\.[0-9]+)?)% ([0-9]+)m$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const short = (e) => String((e && e.message) || e).replace(/\s+/g, " ").slice(0, 200);

/** Parse and validate a bet. Returns { asset, thr, minutes } or { invalid: reason }. */
function judge(v) {
  const name = decodeName(v.name);
  const m = NAME_RE.exec(name);
  if (!m) return { invalid: `name "${name}"` };
  const thr = Number(m[2]) / 100, minutes = Number(m[3]);
  if (!(thr > 0 && thr < 0.5)) return { invalid: `threshold ${m[2]}%` };
  if (minutes < MIN_MINUTES || minutes > MAX_MINUTES) return { invalid: `${minutes} minutes` };
  const marketSecs = v.marketEndTs.toNumber() - v.commitEndTs.toNumber();
  if (marketSecs < 300 + LAUNCH_SLACK || marketSecs > minutes * 60 + 600) return { invalid: `market duration ${marketSecs}s for ${minutes}m` };
  if (v.voidGraceSecs.toNumber() < MIN_GRACE) return { invalid: `void grace ${v.voidGraceSecs.toNumber()}s` };
  // a Flinch bet keeps the pot whole: no share of it may become tradable liquidity
  if (v.lpBps !== 0) return { invalid: `lp_bps ${v.lpBps}` };
  return { asset: m[1], thr, minutes, name };
}

/** BetVault layout: discriminator 8, authority @8, resolver @40, ..., commit_end_ts @176 (i64 LE). */
function commitBlock(block) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, BigInt(block) * 65536n, true);
  return { memcmp: { offset: 178, bytes: bs58.encode(b.subarray(2)) } };
}

async function main() {
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEYPAIR, "utf8"))));
  const me = kp.publicKey;
  const conn = new Connection(RPC_URL, "confirmed");
  const client = PmAmmClient.fromProvider(new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }), PROGRAM_ID, USDC_MINT);
  const disc = client.program.coder.accounts.memcmp("betVault");

  // state: per vault what we did, so a restart never pays a deposit back twice or relaunches
  let st = { v: {} };
  try { st = JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { /* fresh */ }
  const save = () => { if (!READ_ONLY) fs.writeFileSync(STATE, JSON.stringify(st)); };
  const rec = (k) => (st.v[k] ??= {});

  log(`flinch resolver v4 ${CLUSTER}${READ_ONLY ? " READ-ONLY" : ""} resolver=${me.toBase58()} rpc=${RPC_URL.replace(/api-key=[^&]+/, "api-key=…")} usdc=${USDC_MINT.toBase58()}`);

  // Each deposit transfer and each fee transfer can back one vault only. Without this, one
  // transaction that creates several vaults (or stakes on several) next to a single transfer
  // could have it refunded, or rebated, once per vault.
  st.claimed ??= {};
  const claim = (id, key) => { if (st.claimed[id] && st.claimed[id] !== key) return false; st.claimed[id] = key; return true; };
  /** Every program instruction in the transaction touches this vault (so its transfers belong to it). */
  const onlyThisVault = (ixs, pda) => {
    const prog = ixs.filter((ix) => ix.programId && ix.programId.equals(PROGRAM_ID));
    return prog.length > 0 && prog.every((ix) => (ix.accounts || []).some((a) => a.equals(pda)));
  };

  /** The creator's launch deposit: a transfer of >= DEPOSIT from vault.authority to us, in a transaction
   *  whose program instructions all concern this vault, not already claimed by another vault. */
  async function depositOf(pda, authority) {
    const key = pda.toBase58();
    const sigs = (await conn.getSignaturesForAddress(pda, { limit: 50 })).filter((s) => !s.err).reverse();
    for (const s of sigs.slice(0, 5)) { // the creation transaction comes first
      const tx = await conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 });
      const ixs = (tx && tx.transaction.message.instructions) || [];
      if (!onlyThisVault(ixs, pda)) continue;
      for (let i = 0; i < ixs.length; i++) {
        const p = ixs[i].parsed;
        if (ixs[i].program === "system" && p && p.type === "transfer" && p.info.destination === me.toBase58() && p.info.source === authority.toBase58() && p.info.lamports >= DEPOSIT_LAMPORTS) {
          if (!claim(`dep:${s.signature}:${i}`, key)) continue;
          save();
          return { lamports: p.info.lamports, sig: s.signature };
        }
      }
    }
    return null;
  }

  async function memoTx(ixs, memo) {
    const memoIx = new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(memo, "utf8") });
    return client.sendIxs([ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...ixs, memoIx]);
  }

  async function refundDeposit(key, v, why) {
    const r = rec(key);
    if (r.depositRefunded || !r.deposit) return;
    const lamports = r.deposit.lamports - 5000; // less this transaction's fee
    if (READ_ONLY) { log(`[ro] would refund deposit ${lamports / 1e9} SOL for ${key} (${why})`); return; }
    const sig = await memoTx([SystemProgram.transfer({ fromPubkey: me, toPubkey: v.authority, lamports })], `flinch:deposit-refund|${key}|${why}`);
    r.depositRefunded = sig; save();
    log(`deposit back ${lamports / 1e9} SOL to ${v.authority.toBase58()} for ${key} (${why}) tx=${sig}`);
  }

  /** App fees (raw USDC) this vault's stake transactions actually paid to our USDC account; a
   *  transaction counts only if all its program instructions concern this vault, and once. */
  async function feesPaid(pda) {
    const key = pda.toBase58();
    const myAta = getAssociatedTokenAddressSync(USDC_MINT, me, true).toBase58();
    let raw = 0;
    const sigs = (await conn.getSignaturesForAddress(pda, { limit: 200 })).filter((x) => !x.err);
    for (const x of sigs) {
      const tx = await conn.getParsedTransaction(x.signature, { maxSupportedTransactionVersion: 0 });
      const ixs = (tx && tx.transaction.message.instructions) || [];
      if (!onlyThisVault(ixs, pda)) continue;
      ixs.forEach((ix, i) => {
        const q = ix.parsed;
        if (ix.program === "spl-token" && q && q.type === "transferChecked" && q.info.destination === myAta && q.info.mint === USDC_MINT.toBase58() && claim(`fee:${x.signature}:${i}`, key)) raw += Number(q.info.tokenAmount.amount);
      });
    }
    save();
    return raw;
  }

  async function rebateRent(key, v) {
    const r = rec(key);
    if (r.rebated !== undefined || !r.launchedByMe || !r.deposit) return;
    const fee = await feesPaid(new PublicKey(key));
    const sol = Number((await getJson("https://data-api.binance.vision/api/v3/ticker/price?symbol=SOLUSDT")).price);
    const lamports = Math.min(r.deposit.lamports, Math.floor((fee / 1e6) * REBATE_SHARE / sol * LAMPORTS_PER_SOL));
    if (lamports < 10000) { r.rebated = 0; save(); return; } // not worth a transaction
    if (READ_ONLY) { log(`[ro] would rebate ${lamports / 1e9} SOL for ${key}`); return; }
    const sig = await memoTx([SystemProgram.transfer({ fromPubkey: me, toPubkey: v.authority, lamports })],
      `flinch:rent-rebate|${key}|fees=${(fee / 1e6).toFixed(2)}|share=${REBATE_SHARE}|sol=${sol.toFixed(2)}`);
    r.rebated = lamports; save();
    log(`rent rebate ${lamports / 1e9} SOL to ${v.authority.toBase58()} for ${key} (fees ${(fee / 1e6).toFixed(2)}, SOL $${sol.toFixed(2)}) tx=${sig}`);
  }

  async function scan() {
    const blk = Math.floor(now() / 65536);
    const found = new Map();
    for (const b of [blk - 1, blk, blk + 1]) {
      const rows = await client.program.account.betVault.all([{ memcmp: disc }, { memcmp: { offset: 40, bytes: me.toBase58() } }, commitBlock(b)]);
      for (const x of rows) found.set(x.publicKey.toBase58(), x);
    }
    return [...found.values()];
  }

  /** Measure and resolve one launched vault. Returns true when done (resolved, or given up). */
  async function resolve(key, pda, v, bet) {
    const r = rec(key);
    const market = await client.fetchMarket(v.market);
    if (market.resolved) return true;
    const start = market.startTs.toNumber(), end = start + bet.minutes * 60;
    const due = Math.max(end, market.endTs.toNumber()) + 5;
    if (now() < due) {
      // take the start prices early, while every venue still has that second in its recent history
      if (!r.start && now() > start + 3) { const s = await snapshot(bet.asset, start); if (Object.values(s).filter((x) => x.price).length >= 3) { r.start = s; save(); } }
      return false;
    }
    if (now() > market.endTs.toNumber() + v.voidGraceSecs.toNumber() - 120) {
      if (!r.gaveUp) { r.gaveUp = true; save(); log(`gave up on ${key}: past the void deadline; players can void and refund`); }
      return true;
    }
    const s0 = r.start || await snapshot(bet.asset, start);
    const s1 = await snapshot(bet.asset, end);
    const legs = [];
    for (const venue of Object.keys(s1)) {
      const a = s0[venue], b = s1[venue];
      if (a && b && a.price && b.price) legs.push({ venue, a, b, move: b.price / a.price - 1 });
    }
    if (legs.length < 3) { log(`${key}: only ${legs.length} venues, retrying`); return false; }
    const move = median(legs.map((l) => l.move));
    const flinch = Math.abs(move) >= bet.thr;
    const memo = `flinch:v4|${key}|${v.market.toBase58()}|${bet.asset}|move|thr=${(bet.thr * 100).toFixed(3)}%|win=${start}-${end}|median=${(move * 100).toFixed(4)}%|${flinch ? "FLINCH" : "FREEZE"}|` +
      legs.map((l) => `${l.venue}=${l.a.price}@${l.a.sec}>${l.b.price}@${l.b.sec}`).join(";");
    if (READ_ONLY) { log(`[ro] would resolve ${key}: ${memo}`); return true; }
    const ix = await client.ix.resolveBetVault({ resolver: me, betVault: pda, market: v.market, side: flinch ? "yes" : "no" });
    const sig = await memoTx([ix], memo);
    r.resolved = sig; save();
    log(`resolved ${key} ${flinch ? "FLINCH" : "FREEZE"} median ${(move * 100).toFixed(4)}% vs ${(bet.thr * 100).toFixed(3)}% tx=${sig}`);
    return true;
  }

  let vaults = [], scannedAt = 0;
  for (;;) {
    try {
      if (Date.now() - scannedAt > 15000) { vaults = await scan(); scannedAt = Date.now(); }
      const t = now();
      for (const { publicKey: pda, account: v } of vaults) {
        const key = pda.toBase58(), r = rec(key);
        if (r.done) continue;
        try {
          const bet = judge(v);
          // deposit: looked up once per vault
          // (looked up again while staking is open, in case the RPC's history lagged the first time)
          const recheck = r.deposit === null && !v.launched && (t - (r.depositAt || 0) > 60 || (t >= v.commitEndTs.toNumber() && !r.depositFinal));
          if (r.deposit === undefined || recheck) {
            if (r.deposit === null && t >= v.commitEndTs.toNumber()) r.depositFinal = true;
            r.deposit = await depositOf(pda, v.authority); r.depositAt = t; save();
          }

          if (!v.launched) {
            if (t < v.commitEndTs.toNumber() + 2) continue; // staking still open (2 s for cluster clock drift)
            const fresh = await client.fetchBetVault(pda);
            if (fresh.launched) { Object.assign(v, fresh); continue; } // the creator launched it themselves
            const yes = fresh.yesTotal.toNumber(), no = fresh.noTotal.toNumber();
            const why = bet.invalid ? `invalid ${bet.invalid}` : !r.deposit ? "no deposit" : !(yes > 0 && no > 0) ? "one side empty" : yes + no < fresh.minTotal.toNumber() ? "below minimum" : null;
            // the program launches only while 300 s of market are left; until then keep trying
            // (and keep watching: the creator may launch it), after that it can never start
            if (why || t > fresh.marketEndTs.toNumber() - 303) {
              const reason = why || "launch window passed";
              log(`not launching ${key}: ${reason} (stakes can be refunded)`);
              await refundDeposit(key, v, reason);
              r.done = "not launched"; save();
              continue;
            }
            if (READ_ONLY) { log(`[ro] would launch ${key} ${bet.name}`); continue; }
            const res = await client.send.launchBetVault(pda);
            r.launchedByMe = res.signature; save();
            log(`launched ${key} ${bet.name}: Flinch ${yes / 1e6} / Freeze ${no / 1e6} market=${res.marketPda} tx=${res.signature}`);
            Object.assign(v, await client.fetchBetVault(pda));
            continue;
          }

          // launched by the creator: they paid the rent, so the deposit goes back
          if (!r.launchedByMe && r.deposit && !r.depositRefunded) await refundDeposit(key, v, "creator launched it");
          if (bet.invalid) { log(`leaving ${key}: ${bet.invalid} (players can void after the grace period)`); r.done = "invalid"; save(); continue; }

          if (!v.settled) {
            const fresh = await client.fetchBetVault(pda);
            Object.assign(v, fresh);
            if (!fresh.settled) {
              const done = await resolve(key, pda, fresh, bet);
              if (!done) continue;
              if (rec(key).gaveUp) { r.done = "gave up"; save(); continue; }
              if (READ_ONLY) { r.done = "ro"; continue; }
              const sig = await client.send.settleBetVault(pda);
              log(`settled ${key} tx=${sig}`);
            }
          }
          await rebateRent(key, v);
          r.done = "settled"; save();
        } catch (e) {
          log(`${key}: ${short(e)}`);
        }
      }
    } catch (e) {
      log(`loop: ${short(e)}`);
      await sleep(5000);
    }
    await sleep(Number(process.env.POLL_MS || 4000));
  }
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { judge, NAME_RE };
