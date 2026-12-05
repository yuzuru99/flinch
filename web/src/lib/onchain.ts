// Analytics straight from the keeper's on-chain memos (getSignaturesForAddress returns each
// transaction's memo text, so a few calls cover hundreds of rounds; no indexer, no database).
import type { Connection, ConfirmedSignatureInfo } from "@solana/web3.js";
import { KEEPER } from "../config";

export interface LedgerRow {
  market: string;
  asset: string;
  endTs: number;
  thrPct: number;
  winner: "flinch" | "freeze";
  trades: number;
  volume: number;
  keeperVolume: number;
  keeperPnl: number;
  traders: { id: string; pnl: number }[];
  sig: string;
}

export interface SettleRow {
  /** "bet" = a player-funded bet (v4); "round" = a retired house-funded round (v2/v3). */
  kind: "bet" | "round";
  vault?: string;
  market: string | null;
  asset: string;
  thrPct: number;
  medianMove: number; // percent
  outcome: "flinch" | "freeze";
  venues: { name: string; move: number }[]; // percent
  endSec: number;
  sig: string;
  blockTime: number;
}

const stripLen = (m: string) => m.replace(/^\[\d+\]\s*/, "");

export function parseLedger(memo: string, sig: string): LedgerRow | null {
  const m = stripLen(memo);
  if (!m.startsWith("flinch:ledger:v1|")) return null;
  const p = m.split("|");
  const kv: Record<string, string> = {};
  for (const x of p.slice(3)) { const i = x.indexOf("="); if (i > 0) kv[x.slice(0, i)] = x.slice(i + 1); }
  const traders = (kv.t || "").split(",").filter(Boolean).map((t) => { const [id, v] = t.split(":"); return { id, pnl: Number(v) }; });
  return {
    market: p[1], asset: p[2], endTs: Number(kv.end), thrPct: Number(kv.thr), winner: kv.win === "F" ? "flinch" : "freeze",
    trades: Number(kv.trades || 0), volume: Number(kv.vol || 0), keeperVolume: Number(kv.kvol || 0), keeperPnl: Number(kv.keeper || 0), traders, sig,
  };
}

const legsOf = (s: string) => s.split(";").filter(Boolean).map((v) => {
  const [name, rest] = v.split("=");
  const [a, b] = rest.split(">");
  const pa = Number(a.split("@")[0]), pb = Number(b.split("@")[0]);
  return { name, move: (pb / pa - 1) * 100, endSec: Number(b.split("@")[1]) };
});

export function parseSettle(memo: string, sig: string, blockTime: number): SettleRow | null {
  const m = stripLen(memo);
  if (m.startsWith("flinch:v4|")) {
    // flinch:v4|vault|market|ASSET|move|thr=..%|win=a-b|median=..%|FLINCH|venue=p@s>p@s;...
    const p = m.split("|");
    const venues = legsOf(p[9] || "");
    return {
      kind: "bet", vault: p[1], market: p[2], asset: p[3], thrPct: parseFloat((p[5] || "").replace("thr=", "")),
      medianMove: parseFloat((p[7] || "").replace("median=", "")), outcome: p[8] === "FLINCH" ? "flinch" : "freeze",
      venues: venues.map(({ name, move }) => ({ name, move })), endSec: Number((/-(\d+)$/.exec(p[6] || "") || [])[1] || 0), sig, blockTime,
    };
  }
  if (!m.startsWith("flinch:v2|") && !m.startsWith("flinch:v3|")) return null;
  const p = m.split("|");
  const v3 = p[0] === "flinch:v3";
  const off = v3 ? 1 : 0;
  const asset = p[1 + off];
  const thrPct = parseFloat((p[2 + off] || "").replace("thr=", ""));
  const medianMove = parseFloat((p[3 + off] || "").replace("median_move=", ""));
  const outcome = p[4 + off] === "FLINCH" ? "flinch" : "freeze";
  const venues = (p[5 + off] || "").split(";").filter(Boolean).map((v) => {
    const [name, rest] = v.split("=");
    const [a, b] = rest.split(">");
    const pa = Number(a.split("@")[0]), pb = Number(b.split("@")[0]);
    return { name, move: (pb / pa - 1) * 100, endSec: Number(b.split("@")[1]) };
  });
  const endSec = Math.max(...venues.map((v) => v.endSec), 0);
  return { kind: "round", market: v3 ? p[1] : null, asset, thrPct, medianMove, outcome, venues: venues.map(({ name, move }) => ({ name, move })), endSec, sig, blockTime };
}

/** Walk the keeper's history newest-first, up to `pages` × 1000 transactions. */
export async function keeperMemos(conn: Connection, pages = 4): Promise<{ ledgers: LedgerRow[]; settles: SettleRow[] }> {
  const ledgers: LedgerRow[] = [], settles: SettleRow[] = [];
  let before: string | undefined;
  for (let i = 0; i < pages; i++) {
    const rows: ConfirmedSignatureInfo[] = await conn.getSignaturesForAddress(KEEPER, { limit: 1000, before });
    for (const r of rows) {
      if (!r.memo || r.err) continue;
      const l = parseLedger(r.memo, r.signature);
      if (l) { ledgers.push(l); continue; }
      const s = parseSettle(r.memo, r.signature, r.blockTime || 0);
      if (s) settles.push(s);
    }
    if (rows.length < 1000) break;
    before = rows[rows.length - 1].signature;
  }
  // a round's ledger is final once published; keep the newest copy per market
  const seen = new Set<string>();
  return { ledgers: ledgers.filter((l) => (seen.has(l.market) ? false : (seen.add(l.market), true))), settles };
}
