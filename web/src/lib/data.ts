import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";
import { PmAmmClient, type MarketAccount } from "@pm-amm/sdk";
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
