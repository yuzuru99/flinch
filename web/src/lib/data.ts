import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";
import { PmAmmClient, decodeName, deriveBetPositionPda, type MarketAccount } from "@pm-amm/sdk";
import { ASSETS, BINANCE, KEEPER, PROGRAM_ID, USDC_MINT, type Asset } from "../config";

export interface FlinchMarket {
  pda: PublicKey;
  key: string;
  asset: Asset;
  thrPct: number; // 0.123 means 0.123 %
  minutes: number;
  startTs: number;
  /** When the round is measured and settled (on-chain end_ts + lock). */
  endTs: number;
  /** Entries close: the market's on-chain end_ts, after which the pm-AMM rejects every swap. */
  closeTs: number;
  /** Seconds between the entry cutoff and the end of the round (0 for rounds made before the lock). */
  lock: number;
  /** Bet vault this round was launched from (its pot is the round's liquidity), if any. */
  bet?: string;
  resolved: boolean;
  winner: "flinch" | "freeze" | null;
  /** Full on-chain account; loaded only for live rounds (needed for prices and quotes). */
  acc?: MarketAccount;
}

// "Flinch BTC 0.123% 6m L60": a 6-minute round whose entries close 60 s before the end
const NAME_RE = /^Flinch ([A-Z]+) ([0-9.]+)% (\d+)m(?: L(\d+))?$/;

export function readClient(conn: Connection) {
  return PmAmmClient.readOnly(conn, PROGRAM_ID, USDC_MINT);
}

function parse(name: string) {
  const m = NAME_RE.exec(name);
  if (!m || !(ASSETS as readonly string[]).includes(m[1])) return null;
  return { asset: m[1] as Asset, thrPct: Number(m[2]), minutes: Number(m[3]), lock: Number(m[4] || 0) };
}

// ---------- discovery: a 203-byte slice of each keeper market instead of whole accounts ----------
// pm-AMM Market layout: start_ts @176, end_ts @184, resolved @312, winning_side @313, name[64] @315.
const SLICE = { offset: 176, length: 203 };
const winnerOf = (w: number) => (w === 1 ? "flinch" : w === 2 ? "freeze" : null);

function fromSlice(pda: PublicKey, d: Uint8Array): FlinchMarket | null {
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const nameBytes = d.subarray(139, 203);
  const z = nameBytes.indexOf(0);
  const meta = parse(new TextDecoder().decode(z >= 0 ? nameBytes.subarray(0, z) : nameBytes));
  if (!meta) return null;
  return {
    pda,
    key: pda.toBase58(),
    ...meta,
    startTs: Number(dv.getBigInt64(0, true)),
    closeTs: Number(dv.getBigInt64(8, true)),
    endTs: Number(dv.getBigInt64(8, true)) + meta.lock,
    resolved: d[136] === 1,
    winner: winnerOf(d[137]),
  };
}

/** Markets whose end_ts falls in the given 65,536-second block (~18 h): top 6 bytes of the LE i64. */
function endBlockFilter(block: number) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, BigInt(block) * 65536n, true);
  return { memcmp: { offset: 186, bytes: bs58.encode(b.subarray(2)) } };
}

let DISC: { offset: number; bytes: string } | null = null;

/**
 * Keeper markets. `recentOnly` limits the scan to rounds ending within roughly the last day,
 * which keeps the frequent refresh cheap no matter how many rounds have run.
 */
export async function scanMarkets(client: PmAmmClient, recentOnly: boolean): Promise<FlinchMarket[]> {
  DISC ??= client.program.coder.accounts.memcmp("market") as { offset: number; bytes: string };
  const base = [{ memcmp: DISC }, { memcmp: { offset: 8, bytes: KEEPER.toBase58() } }];
  const blk = Math.floor(Date.now() / 1000 / 65536);
  const sets = recentOnly ? [[endBlockFilter(blk - 1)], [endBlockFilter(blk)], [endBlockFilter(blk + 1)]] : [[]];
  const out: FlinchMarket[] = [];
  for (const extra of sets) {
    const r = await client.connection.getProgramAccounts(PROGRAM_ID, { filters: [...base, ...extra], dataSlice: SLICE });
    for (const a of r) {
      const m = fromSlice(a.pubkey, a.account.data);
      if (m) out.push(m);
    }
  }
  return out;
}

/** Load full accounts for the given markets (one batched call) and refresh their summary fields. */
export async function withAccounts(client: PmAmmClient, list: FlinchMarket[]): Promise<FlinchMarket[]> {
  if (!list.length) return [];
  const ns = client.program.account as unknown as {
    market: { fetchMultiple(a: PublicKey[]): Promise<(MarketAccount | null)[]> };
  };
  const accs = await ns.market.fetchMultiple(list.map((m) => m.pda));
  return list.map((m, i) => {
    const acc = accs[i];
    if (!acc) return m;
    return { ...m, acc, resolved: acc.resolved, winner: winnerOf(acc.winningSide), startTs: acc.startTs.toNumber(), closeTs: acc.endTs.toNumber(), endTs: acc.endTs.toNumber() + m.lock };
  });
}

// ---------- the connected wallet ----------
export interface Holding {
  market: FlinchMarket;
  flinch: number; // raw 6dp
  freeze: number;
}

const mintCache = new Map<string, { yes: string; no: string }>();

/** Flinch/Freeze balances from ONE getParsedTokenAccountsByOwner call, matched to known markets. */
export async function fetchHoldings(conn: Connection, client: PmAmmClient, owner: PublicKey, markets: FlinchMarket[]): Promise<Holding[]> {
  const r = await conn.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID });
  const bal = new Map<string, number>();
  for (const a of r.value) {
    const info = (a.account.data as { parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string } } } }).parsed?.info;
    const amt = Number(info?.tokenAmount?.amount || 0);
    if (info?.mint && amt > 0) bal.set(info.mint, (bal.get(info.mint) || 0) + amt);
  }
  if (!bal.size) return [];
  const out: Holding[] = [];
  for (const m of markets) {
    let mints = mintCache.get(m.key);
    if (!mints) {
      mints = { yes: client.yesMint(m.pda).toBase58(), no: client.noMint(m.pda).toBase58() };
      mintCache.set(m.key, mints);
    }
    const f = bal.get(mints.yes) || 0, z = bal.get(mints.no) || 0;
    if (f > 0 || z > 0) out.push({ market: m, flinch: f, freeze: z });
  }
  return out;
}

export async function usdcBalance(conn: Connection, owner: PublicKey): Promise<number> {
  try {
    const r = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC_MINT, owner));
    return Number(r.value.amount) / 1e6;
  } catch {
    return 0;
  }
}

// ---------- reference prices (Binance spot 1-second klines; the source the keeper settles with) ----------
export interface Tick {
  t: number; // unix second at which this price was the latest trade
  p: number;
}

export async function fetchTicks(asset: Asset, fromSec: number): Promise<Tick[]> {
  const out: Tick[] = [];
  let start = fromSec;
  for (let guard = 0; guard < 3; guard++) {
    const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${BINANCE[asset]}&interval=1s&startTime=${start * 1000}&limit=1000`);
    if (!r.ok) throw new Error(`price feed ${r.status}`);
    const k = (await r.json()) as [number, string, string, string, string][];
    for (const x of k) out.push({ t: Math.floor(x[0] / 1000) + 1, p: Number(x[4]) });
    if (k.length < 1000) break;
    start = Math.floor(k[k.length - 1][0] / 1000) + 1;
  }
  return out;
}

/** Last trade price before second `ts` — the keeper's settlement rule. */
export function priceBefore(ticks: Tick[], ts: number): number | null {
  let best: number | null = null;
  for (const x of ticks) if (x.t <= ts) best = x.p;
  return best;
}

// ---------- cost basis: what a wallet paid for the shares it still holds in one market ----------
/** USDC (raw) paid for the Flinch and Freeze shares currently held, average-cost; cached per signature. */
export type CostBasis = { flinch: number; freeze: number };
const txCache = new Map<string, { usdc: number; yes: number; no: number } | null>();

export async function fetchCostBasis(conn: Connection, client: PmAmmClient, owner: PublicKey, market: FlinchMarket): Promise<CostBasis | null> {
  const yesMint = client.yesMint(market.pda), noMint = client.noMint(market.pda);
  const atas = [getAssociatedTokenAddressSync(yesMint, owner), getAssociatedTokenAddressSync(noMint, owner)];
  const sigs = new Map<string, number>();
  for (const a of atas) {
    for (const s of await conn.getSignaturesForAddress(a, { limit: 100 })) if (!s.err) sigs.set(s.signature, s.blockTime ?? 0);
  }
  const ordered = [...sigs.entries()].sort((a, b) => a[1] - b[1]).map(([s]) => s);
  const missing = ordered.filter((s) => !txCache.has(s));
  for (let i = 0; i < missing.length; i += 50) {
    const txs = await conn.getParsedTransactions(missing.slice(i, i + 50), { maxSupportedTransactionVersion: 0 });
    txs.forEach((tx, j) => {
      if (!tx?.meta) { txCache.set(missing[i + j], null); return; }
      const d = (mint: string) => {
        const amt = (arr: typeof tx.meta.preTokenBalances) =>
          (arr || []).filter((b) => b.owner === owner.toBase58() && b.mint === mint).reduce((x, b) => x + Number(b.uiTokenAmount.amount), 0);
        return amt(tx.meta!.postTokenBalances) - amt(tx.meta!.preTokenBalances);
      };
      txCache.set(missing[i + j], { usdc: d(USDC_MINT.toBase58()), yes: d(yesMint.toBase58()), no: d(noMint.toBase58()) });
    });
  }
  // replay in time order with average cost; a YES<->NO swap moves cost from one side to the other
  let fq = 0, fc = 0, zq = 0, zc = 0;
  const sell = (q: number, c: number, n: number) => (q > 0 ? c * (1 - Math.min(1, n / q)) : 0);
  for (const s of ordered) {
    const t = txCache.get(s);
    if (!t) continue;
    if (t.yes > 0 && t.no >= 0) { fc += Math.max(0, -t.usdc); fq += t.yes; }
    else if (t.no > 0 && t.yes >= 0) { zc += Math.max(0, -t.usdc); zq += t.no; }
    if (t.yes > 0 && t.no < 0) { const moved = zc - sell(zq, zc, -t.no); zc -= moved; zq += t.no; fc += moved; fq += t.yes; }
    else if (t.no > 0 && t.yes < 0) { const moved = fc - sell(fq, fc, -t.yes); fc -= moved; fq += t.yes; zc += moved; zq += t.no; }
    else if (t.yes < 0) { fc = sell(fq, fc, -t.yes); fq += t.yes; }
    else if (t.no < 0) { zc = sell(zq, zc, -t.no); zq += t.no; }
  }
  return { flinch: Math.max(0, fc), freeze: Math.max(0, zc) };
}

// ---------- bet vaults: players stake on the next round; the pot becomes that round's liquidity ----------
export interface BetVaultInfo {
  pda: PublicKey;
  key: string;
  asset: Asset;
  thrPct: number;
  minutes: number;
  lock: number;
  /** Staking closes and the round launches. */
  commitEnd: number;
  yes: number; // raw 6dp staked on Flinch
  no: number;
  minTotal: number;
  launched: boolean;
  market: string | null;
  settled: boolean;
  winner: "flinch" | "freeze" | null;
  payoutPool: number; // raw, frozen at settlement
  refunding: boolean;
  voided: boolean;
}
type RawBetVault = {
  name: number[]; commitEndTs: { toNumber(): number }; yesTotal: { toNumber(): number }; noTotal: { toNumber(): number };
  minTotal: { toNumber(): number }; launched: boolean; market: PublicKey; settled: boolean; winningSide: number;
  payoutPool: { toNumber(): number }; refunding: boolean; voided: boolean;
};
let BV_DISC: { offset: number; bytes: string } | null = null;
/** BetVault layout: authority @8, commit_end_ts @176 (same windowing trick as markets: top 6 bytes @178). */
function commitBlockFilter(block: number) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, BigInt(block) * 65536n, true);
  return { memcmp: { offset: 178, bytes: bs58.encode(b.subarray(2)) } };
}

function toInfo(pda: PublicKey, v: RawBetVault): BetVaultInfo | null {
  const meta = parse(decodeName(v.name));
  if (!meta) return null;
  return {
    pda, key: pda.toBase58(), asset: meta.asset, thrPct: meta.thrPct, minutes: meta.minutes, lock: meta.lock,
    commitEnd: v.commitEndTs.toNumber(), yes: v.yesTotal.toNumber(), no: v.noTotal.toNumber(), minTotal: v.minTotal.toNumber(),
    launched: v.launched, market: v.launched ? v.market.toBase58() : null, settled: v.settled,
    winner: v.settled ? winnerOf(v.winningSide) : null, payoutPool: v.payoutPool.toNumber(), refunding: v.refunding, voided: v.voided,
  };
}

/** Re-read a few vaults (the pot while staking is open). */
export async function refreshVaults(client: PmAmmClient, list: BetVaultInfo[]): Promise<BetVaultInfo[]> {
  if (!list.length) return [];
  const ns = client.program.account as unknown as { betVault: { fetchMultiple(a: PublicKey[]): Promise<(RawBetVault | null)[]> } };
  const raw = await ns.betVault.fetchMultiple(list.map((v) => v.pda));
  return raw.map((r, i) => (r ? toInfo(list[i].pda, r) : null)).filter((x): x is BetVaultInfo => !!x);
}

/** The keeper's bet vaults whose staking closes within roughly the last day (or all of them). */
export async function scanBetVaults(client: PmAmmClient, recentOnly = true): Promise<BetVaultInfo[]> {
  BV_DISC ??= client.program.coder.accounts.memcmp("betVault") as { offset: number; bytes: string };
  const base = [{ memcmp: BV_DISC }, { memcmp: { offset: 8, bytes: KEEPER.toBase58() } }];
  const blk = Math.floor(Date.now() / 1000 / 65536);
  const sets = recentOnly ? [[commitBlockFilter(blk - 1)], [commitBlockFilter(blk)], [commitBlockFilter(blk + 1)]] : [[]];
  const ns = client.program.account as unknown as { betVault: { all(f: unknown[]): Promise<{ publicKey: PublicKey; account: RawBetVault }[]> } };
  const out: BetVaultInfo[] = [];
  for (const extra of sets) {
    for (const { publicKey, account: v } of await ns.betVault.all([...base, ...extra])) {
      const info = toInfo(publicKey, v);
      if (info) out.push(info);
    }
  }
  return out;
}

/** Markets launched from bet vaults (their authority is the vault, so the keeper scan doesn't see them). */
export async function betMarkets(client: PmAmmClient, vaults: BetVaultInfo[]): Promise<FlinchMarket[]> {
  const launched = vaults.filter((v) => v.market);
  if (!launched.length) return [];
  const ns = client.program.account as unknown as { market: { fetchMultiple(a: PublicKey[]): Promise<(MarketAccount | null)[]> } };
  const out: FlinchMarket[] = [];
  for (let i = 0; i < launched.length; i += 100) {
    const chunk = launched.slice(i, i + 100);
    const accs = await ns.market.fetchMultiple(chunk.map((v) => new PublicKey(v.market!)));
    accs.forEach((acc, j) => {
      if (!acc) return;
      const meta = parse(decodeName(acc.name as unknown as number[]));
      if (!meta) return;
      const pda = new PublicKey(chunk[j].market!);
      out.push({
        pda, key: pda.toBase58(), ...meta, acc, bet: chunk[j].key,
        startTs: acc.startTs.toNumber(), closeTs: acc.endTs.toNumber(), endTs: acc.endTs.toNumber() + meta.lock,
        resolved: acc.resolved, winner: winnerOf(acc.winningSide),
      });
    });
  }
  return out;
}

export interface BetStake { vault: BetVaultInfo; flinch: number; freeze: number } // raw 6dp

/** The wallet's stakes in the given vaults (one batched call; claimed/refunded positions are closed). */
export async function fetchStakes(client: PmAmmClient, owner: PublicKey, vaults: BetVaultInfo[]): Promise<BetStake[]> {
  if (!vaults.length) return [];
  const ns = client.program.account as unknown as { betPosition: { fetchMultiple(a: PublicKey[]): Promise<({ yesAmount: { toNumber(): number }; noAmount: { toNumber(): number } } | null)[]> } };
  const out: BetStake[] = [];
  for (let i = 0; i < vaults.length; i += 100) {
    const chunk = vaults.slice(i, i + 100);
    const pos = await ns.betPosition.fetchMultiple(chunk.map((v) => deriveBetPositionPda(PROGRAM_ID, v.pda, owner)));
    pos.forEach((p, j) => { if (p && (p.yesAmount.toNumber() > 0 || p.noAmount.toNumber() > 0)) out.push({ vault: chunk[j], flinch: p.yesAmount.toNumber(), freeze: p.noAmount.toNumber() }); });
  }
  return out;
}

/** What a stake pays: the winners split the payout pool pro rata (before settlement, the pot as it stands). */
export function stakePayout(v: BetVaultInfo, side: "flinch" | "freeze", stake: number, extra = 0): number {
  const sideTotal = (side === "flinch" ? v.yes : v.no) + extra;
  const pot = v.settled ? v.payoutPool : v.yes + v.no + extra;
  return sideTotal > 0 ? (pot * stake) / sideTotal : 0;
}
