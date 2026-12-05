import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient } from "@pm-amm/sdk";
import { BINANCE, PROGRAM_ID, USDC_MINT, type Asset } from "../config";

export function readClient(conn: Connection) {
  return PmAmmClient.readOnly(conn, PROGRAM_ID, USDC_MINT);
}

export async function usdcBalance(conn: Connection, owner: PublicKey): Promise<number> {
  try {
    const r = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC_MINT, owner));
    return Number(r.value.amount) / 1e6;
  } catch {
    return 0;
  }
}

// ---------- chart prices (Binance spot 1-second klines; one of the four settlement venues) ----------
export interface Tick {
  t: number; // unix second at which this price was the latest trade
  p: number;
}

/** 1-second prices from `fromSec` up to now (or `toSec`), paging through as many 1,000-second pages as needed. */
export async function fetchTicks(asset: Asset, fromSec: number, toSec = Math.floor(Date.now() / 1000)): Promise<Tick[]> {
  const out: Tick[] = [];
  let start = fromSec;
  for (let guard = 0; guard < 100 && start <= toSec; guard++) {
    const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${BINANCE[asset]}&interval=1s&startTime=${start * 1000}&endTime=${toSec * 1000}&limit=1000`);
    if (!r.ok) throw new Error(`price feed ${r.status}`);
    const k = (await r.json()) as [number, string, string, string, string][];
    for (const x of k) out.push({ t: Math.floor(x[0] / 1000) + 1, p: Number(x[4]) });
    if (k.length < 1000) break;
    start = Math.floor(k[k.length - 1][0] / 1000) + 1;
  }
  return out;
}

/** Last trade price before second `ts`, the settlement rule. */
export function priceBefore(ticks: Tick[], ts: number): number | null {
  let best: number | null = null;
  for (const x of ticks) if (x.t <= ts) best = x.p;
  return best;
}
