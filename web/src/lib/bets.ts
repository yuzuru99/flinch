// Bets: pm-AMM Bet Vaults whose resolver is Flinch. Players create and fund them; Flinch launches,
// resolves (median move of four exchanges) and settles them. Nothing here holds or moves money
// except transactions the connected wallet signs.
import { ComputeBudgetProgram, LAMPORTS_PER_SOL, PublicKey, SystemProgram, type Connection, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { decodeName, deriveBetPositionPda, deriveBetVaultPda, randomU48, type PmAmmClient } from "@pm-amm/sdk";
import bs58 from "bs58";
import { APP_FEE_BPS, ASSETS, LAUNCH_DEPOSIT_SOL, PROGRAM_ID, RESOLVER, USDC_MINT, type Asset } from "../config";

export type Side = "flinch" | "freeze";

export interface Bet {
  pda: PublicKey;
  key: string;
  creator: string;
  asset: Asset;
  thrPct: number;
  minutes: number;
  /** Staking closes and the measurement starts (when Flinch launches it). */
  commitEnd: number;
  marketEnd: number;
  yes: number; // raw 6dp staked on Flinch
  no: number;
  minTotal: number;
  launched: boolean;
  market: string | null;
  settled: boolean;
  winner: Side | null;
  payoutPool: number;
  refunding: boolean;
  voided: boolean;
  voidGrace: number;
  /** Wallets allowed to stake (empty = anyone). */
  allowlist: string[];
}

const NAME_RE = /^Flinch (BTC|ETH|SOL) ([0-9]+(?:\.[0-9]+)?)% ([0-9]+)m$/;
export function betName(asset: Asset, thrPct: number, minutes: number) {
  return `Flinch ${asset} ${thrPct.toFixed(3)}% ${minutes}m`;
}

type Raw = {
  authority: PublicKey; name: number[]; commitEndTs: { toNumber(): number }; marketEndTs: { toNumber(): number };
  yesTotal: { toNumber(): number }; noTotal: { toNumber(): number }; minTotal: { toNumber(): number };
  launched: boolean; market: PublicKey; settled: boolean; winningSide: number; payoutPool: { toNumber(): number };
  refunding: boolean; voided: boolean; voidGraceSecs: { toNumber(): number }; allowlistLen: number; allowlist: PublicKey[]; lpBps: number;
};

function toBet(pda: PublicKey, v: Raw): Bet | null {
  const m = NAME_RE.exec(decodeName(v.name));
  // Flinch bets keep the pot whole (lp_bps 0); the resolver refuses anything else
  if (!m || !(ASSETS as readonly string[]).includes(m[1]) || v.lpBps !== 0) return null;
  return {
    pda, key: pda.toBase58(), creator: v.authority.toBase58(), asset: m[1] as Asset, thrPct: Number(m[2]), minutes: Number(m[3]),
    commitEnd: v.commitEndTs.toNumber(), marketEnd: v.marketEndTs.toNumber(),
    yes: v.yesTotal.toNumber(), no: v.noTotal.toNumber(), minTotal: v.minTotal.toNumber(),
    launched: v.launched, market: v.launched ? v.market.toBase58() : null, settled: v.settled,
    winner: v.settled ? (v.winningSide === 1 ? "flinch" : v.winningSide === 2 ? "freeze" : null) : null,
    payoutPool: v.payoutPool.toNumber(), refunding: v.refunding, voided: v.voided, voidGrace: v.voidGraceSecs.toNumber(),
    allowlist: v.allowlist.slice(0, v.allowlistLen).map((k) => k.toBase58()),
  };
}

type Ns = {
  betVault: { all(f: unknown[]): Promise<{ publicKey: PublicKey; account: Raw }[]>; fetchMultiple(a: PublicKey[]): Promise<(Raw | null)[]> };
  betPosition: { fetchMultiple(a: PublicKey[]): Promise<({ yesAmount: { toNumber(): number }; noAmount: { toNumber(): number } } | null)[]> };
  market: { fetchMultiple(a: PublicKey[]): Promise<({ startTs: { toNumber(): number }; endTs: { toNumber(): number }; resolved: boolean } | null)[]> };
};
const ns = (c: PmAmmClient) => c.program.account as unknown as Ns;

/** commit_end_ts sits at offset 176; its top 6 bytes pick a 65,536-second block. */
function block(b: number) {
  const x = new Uint8Array(8);
  new DataView(x.buffer).setBigInt64(0, BigInt(b) * 65536n, true);
  return { memcmp: { offset: 178, bytes: bs58.encode(x.subarray(2)) } };
}

/** Bets resolved by Flinch whose staking closes within roughly the last day and the next two. */
export async function scanBets(c: PmAmmClient): Promise<Bet[]> {
  const disc = c.program.coder.accounts.memcmp("betVault") as { offset: number; bytes: string };
  const blk = Math.floor(Date.now() / 1000 / 65536);
  const out = new Map<string, Bet>();
  for (const b of [blk - 1, blk, blk + 1, blk + 2]) {
    for (const { publicKey, account } of await ns(c).betVault.all([{ memcmp: disc }, { memcmp: { offset: 40, bytes: RESOLVER.toBase58() } }, block(b)])) {
      const bet = toBet(publicKey, account);
      if (bet) out.set(bet.key, bet);
    }
  }
  return [...out.values()];
}

export async function fetchBets(c: PmAmmClient, keys: PublicKey[]): Promise<Bet[]> {
  if (!keys.length) return [];
  const raw = await ns(c).betVault.fetchMultiple(keys);
  return raw.map((r, i) => (r ? toBet(keys[i], r) : null)).filter((x): x is Bet => !!x);
}

export interface MarketTimes { start: number; end: number; resolved: boolean }
export async function marketTimes(c: PmAmmClient, bets: Bet[]): Promise<Record<string, MarketTimes>> {
  const withMk = bets.filter((b) => b.market);
  const out: Record<string, MarketTimes> = {};
  for (let i = 0; i < withMk.length; i += 100) {
    const chunk = withMk.slice(i, i + 100);
    const accs = await ns(c).market.fetchMultiple(chunk.map((b) => new PublicKey(b.market!)));
    accs.forEach((a, j) => { if (a) out[chunk[j].key] = { start: a.startTs.toNumber(), end: a.endTs.toNumber(), resolved: a.resolved }; });
  }
  return out;
}

export interface Stake { bet: Bet; flinch: number; freeze: number } // raw 6dp
export async function fetchStakes(c: PmAmmClient, owner: PublicKey, bets: Bet[]): Promise<Stake[]> {
  const out: Stake[] = [];
  for (let i = 0; i < bets.length; i += 100) {
    const chunk = bets.slice(i, i + 100);
    const pos = await ns(c).betPosition.fetchMultiple(chunk.map((b) => deriveBetPositionPda(PROGRAM_ID, b.pda, owner)));
    pos.forEach((p, j) => { if (p && (p.yesAmount.toNumber() > 0 || p.noAmount.toNumber() > 0)) out.push({ bet: chunk[j], flinch: p.yesAmount.toNumber(), freeze: p.noAmount.toNumber() }); });
  }
  return out;
}

/** What a stake pays if its side wins: the winners split the pot (frozen at settlement). */
export function payout(b: Bet, side: Side, stake: number, extra = 0) {
  const sideTotal = (side === "flinch" ? b.yes : b.no) + extra;
  const pot = b.settled ? b.payoutPool : b.yes + b.no + extra;
  return sideTotal > 0 ? (pot * stake) / sideTotal : 0;
}

export type Phase = "staking" | "starting" | "live" | "settling" | "settled" | "refund" | "void";
export function phaseOf(b: Bet, now: number, mt?: MarketTimes): Phase {
  if (b.voided) return "void";
  if (b.settled) return "settled";
  if (!b.launched) {
    if (b.refunding) return "refund";
    if (now < b.commitEnd) return "staking";
    // one side empty, or too late for the program to launch it (it needs 300 s of market left):
    // it can never start, so stakes are refundable
    if (b.yes === 0 || b.no === 0 || b.yes + b.no < b.minTotal || now > b.marketEnd - 300) return "refund";
    return "starting";
  }
  if (mt && now < mt.start + b.minutes * 60) return "live";
  return "settling";
}

/** Seconds after staking closes during which a bet can still be launched: Flinch launches within
 * seconds; if it hasn't after CREATOR_LAUNCH_AFTER, the creator can start it from the bet page. */
export const LAUNCH_SLACK_SECS = 60;
export const CREATOR_LAUNCH_AFTER = 20;

export const fee = (raw: number) => Math.ceil((raw * APP_FEE_BPS) / 10_000);
const ata = (owner: PublicKey) => getAssociatedTokenAddressSync(USDC_MINT, owner, true);

/** One transaction: open the bet (resolver = Flinch), stake on a side, pay the app fee and the launch deposit. */
export async function createIxs(c: PmAmmClient, me: PublicKey, p: { asset: Asset; thrPct: number; minutes: number; startsInSecs: number; side: Side; amount: number; opponent?: PublicKey }) {
  const vaultId = randomU48();
  const pda = deriveBetVaultPda(PROGRAM_ID, vaultId);
  const ixs: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    await c.ix.initializeBetVault({
      authority: me, vaultId, name: betName(p.asset, p.thrPct, p.minutes),
      commitDurationSecs: p.startsInSecs, marketDurationSecs: p.minutes * 60 + LAUNCH_SLACK_SECS,
      minTotal: 1_000_000, lpBps: 0, resolver: RESOLVER, voidGraceSecs: 3600,
      allowlist: p.opponent ? [me, p.opponent] : [],
    }),
    await c.ix.betCommit({ signer: me, betVault: pda, side: p.side === "flinch" ? "yes" : "no", amount: p.amount }),
    createAssociatedTokenAccountIdempotentInstruction(me, ata(RESOLVER), RESOLVER, USDC_MINT),
    createTransferCheckedInstruction(ata(me), USDC_MINT, ata(RESOLVER), me, fee(p.amount), 6),
    SystemProgram.transfer({ fromPubkey: me, toPubkey: RESOLVER, lamports: Math.round(LAUNCH_DEPOSIT_SOL * LAMPORTS_PER_SOL) }),
  ];
  return { pda, ixs };
}

/** In a 1v1 challenge the invited player pays the creator half the launch deposit, once, so the
 * bet's rent is split evenly between the two. */
export const splitsDeposit = (b: Bet, me: string, alreadyStaked: boolean, side: Side) => {
  const creatorSide: Side | null = b.yes > 0 && b.no === 0 ? "flinch" : b.no > 0 && b.yes === 0 ? "freeze" : null;
  return b.allowlist.length > 0 && me !== b.creator && !alreadyStaked && creatorSide != null && side !== creatorSide;
};
export const DEPOSIT_SHARE_SOL = LAUNCH_DEPOSIT_SOL / 2;

/** Stake on an existing bet, with the app fee (and, for the invited 1v1 player, half the deposit). */
export async function joinIxs(c: PmAmmClient, me: PublicKey, b: Bet, side: Side, amount: number, alreadyStaked = false) {
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
    await c.ix.betCommit({ signer: me, betVault: b.pda, side: side === "flinch" ? "yes" : "no", amount }),
    createAssociatedTokenAccountIdempotentInstruction(me, ata(RESOLVER), RESOLVER, USDC_MINT),
    createTransferCheckedInstruction(ata(me), USDC_MINT, ata(RESOLVER), me, fee(amount), 6),
  ];
  if (splitsDeposit(b, me.toBase58(), alreadyStaked, side)) {
    ixs.push(SystemProgram.transfer({ fromPubkey: me, toPubkey: new PublicKey(b.creator), lamports: Math.round(DEPOSIT_SHARE_SOL * LAMPORTS_PER_SOL) }));
  }
  return ixs;
}

// ---------- proof: the resolve transaction's memo ----------
export interface Leg { venue: string; p0: number; s0: number; p1: number; s1: number }
export interface Proof { sig: string; medianPct: number; outcome: Side; start: number; end: number; legs: Leg[] }
export async function fetchProof(conn: Connection, b: Bet): Promise<Proof | null> {
  const sigs = await conn.getSignaturesForAddress(b.pda, { limit: 50 });
  for (const s of sigs) {
    const i = s.memo ? s.memo.indexOf("flinch:v4|") : -1;
    if (i < 0) continue;
    const parts = s.memo!.slice(i).split("|");
    // flinch:v4|vault|market|ASSET|move|thr=..%|win=a-b|median=..%|FLINCH|venue=p@s>p@s;...
    const win = /win=(\d+)-(\d+)/.exec(parts[6] || ""), med = /median=(-?[0-9.]+)%/.exec(parts[7] || "");
    const legs = (parts[9] || "").split(";").map((x) => {
      const m = /^(\w+)=([0-9.]+)@(\d+)>([0-9.]+)@(\d+)$/.exec(x);
      return m ? { venue: m[1], p0: +m[2], s0: +m[3], p1: +m[4], s1: +m[5] } : null;
    }).filter((x): x is Leg => !!x);
    if (!win || !med) continue;
    return { sig: s.signature, medianPct: +med[1], outcome: parts[8] === "FLINCH" ? "flinch" : "freeze", start: +win[1], end: +win[2], legs };
  }
  return null;
}
