// Per-round ledger built from each market's own transaction history (no indexer needed).
// For every round we read the transactions that touched the market account and net the USDC
// moved per wallet. Rounds that ended more than an hour ago are cached in the browser: their
// history no longer changes except for late winner claims, which we pick up on the next refresh.
import { Connection, PublicKey, type ParsedTransactionWithMeta } from "@solana/web3.js";
import { KEEPER, USDC_MINT } from "../config";
import type { FlinchMarket } from "./data";

export interface RoundLedger {
  key: string;
  asset: string;
  endTs: number;
  thrPct: number;
  winner: "flinch" | "freeze" | null;
  /** net USDC per wallet over the round's whole life (negative = paid in) */
  net: Record<string, number>;
  /** swaps by wallets other than the keeper */
  trades: number;
  /** USDC traded by wallets other than the keeper (buys + sells) */
  volume: number;
  /** USDC the keeper's price keeper traded */
  keeperVolume: number;
  final: boolean;
}

const CACHE_KEY = "flinch.ledger.v1";
const keeper = KEEPER.toBase58();
const usdc = USDC_MINT.toBase58();

function loadCache(): Record<string, RoundLedger> {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"); } catch { return {}; }
}
function saveCache(c: Record<string, RoundLedger>) {
  try {
    const entries = Object.entries(c).sort((a, b) => b[1].endTs - a[1].endTs).slice(0, 600);
    localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* storage full or blocked: work from memory */ }
}

function kind(tx: ParsedTransactionWithMeta): string {
  const logs = tx.meta?.logMessages || [];
  for (const l of logs) {
    const m = /Instruction: (\w+)/.exec(l);
    if (m && m[1] !== "TransferChecked" && m[1] !== "Transfer" && m[1] !== "MintTo" && m[1] !== "Burn" && m[1] !== "InitializeAccount3" && m[1] !== "GetAccountDataSize" && m[1] !== "InitializeImmutableOwner" && m[1] !== "CreateIdempotent") return m[1];
  }
  return "";
}

function usdcDeltas(tx: ParsedTransactionWithMeta): Record<string, number> {
  const out: Record<string, number> = {};
  const pre = tx.meta?.preTokenBalances || [], post = tx.meta?.postTokenBalances || [];
  const at = (arr: typeof pre, i: number) => arr.find((b) => b.accountIndex === i);
  const idx = new Set([...pre, ...post].filter((b) => b.mint === usdc).map((b) => b.accountIndex));
  for (const i of idx) {
    const a = at(pre, i), b = at(post, i);
    const owner = (b || a)?.owner;
    if (!owner) continue;
    const d = Number(b?.uiTokenAmount.uiAmount || 0) - Number(a?.uiTokenAmount.uiAmount || 0);
    if (d) out[owner] = (out[owner] || 0) + d;
  }
  return out;
}

async function buildOne(conn: Connection, m: FlinchMarket, now: number): Promise<RoundLedger> {
  const sigs = await conn.getSignaturesForAddress(m.pda, { limit: 200 });
  const ok = sigs.filter((s) => !s.err).map((s) => s.signature);
  const txs: (ParsedTransactionWithMeta | null)[] = [];
  for (let i = 0; i < ok.length; i += 25) txs.push(...(await conn.getParsedTransactions(ok.slice(i, i + 25), { maxSupportedTransactionVersion: 0 })));
  const net: Record<string, number> = {};
  let trades = 0, volume = 0, keeperVolume = 0;
  for (const tx of txs) {
    if (!tx || tx.meta?.err) continue;
    const d = usdcDeltas(tx);
    for (const [o, v] of Object.entries(d)) net[o] = (net[o] || 0) + v;
    if (kind(tx) === "Swap") {
      const signer = tx.transaction.message.accountKeys.find((k) => k.signer)?.pubkey.toBase58();
      const amt = Math.abs(signer && d[signer] ? d[signer] : 0);
      if (signer === keeper) keeperVolume += amt;
      else { trades++; volume += amt; }
    }
  }
  // the market's own vault shows up as an "owner" (a PDA); keep only wallets
  for (const o of Object.keys(net)) if (!PublicKey.isOnCurve(new PublicKey(o).toBytes())) delete net[o];
  return { key: m.key, asset: m.asset, endTs: m.endTs, thrPct: m.thrPct, winner: m.winner, net, trades, volume, keeperVolume, final: m.resolved && now - m.endTs > 3600 };
}

/** Ledgers for the given finished rounds; cached ones are reused, the rest fetched 3 at a time. */
export async function buildLedgers(conn: Connection, rounds: FlinchMarket[], onProgress?: (done: number, total: number) => void): Promise<RoundLedger[]> {
  const cache = loadCache();
  const now = Math.floor(Date.now() / 1000);
  const todo = rounds.filter((r) => !cache[r.key]?.final);
  let done = rounds.length - todo.length;
  onProgress?.(done, rounds.length);
  const queue = [...todo];
  const worker = async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      try { cache[r.key] = await buildOne(conn, r, now); } catch { /* skip this round for now */ }
      onProgress?.(++done, rounds.length);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  saveCache(cache);
  return rounds.map((r) => cache[r.key]).filter((x): x is RoundLedger => !!x);
}

export const KEEPER_ADDR = keeper;
