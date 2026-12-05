// Solana Action (Blink) for a Flinch bet: GET describes the bet and its stake buttons, POST returns
// the unsigned stake transaction for the wallet that asked. Any Blink client (X via a Blink
// extension, dial.to, wallets) can take a side without opening the app.
//   GET/POST /api/actions/bet?b=<bet vault>[&side=flinch|freeze&amount=<USDC>]
import { ComputeBudgetProgram, Connection, PublicKey, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { createRequire } from "module";
// the SDK's ESM build imports a named export from a CommonJS module, which Node rejects; use its CJS build
const { PmAmmClient, decodeName, deriveBetPositionPda } = createRequire(import.meta.url)("@pm-amm/sdk");

const CLUSTER = process.env.CLUSTER || "devnet";
const RPC = process.env.RPC_URL || (CLUSTER === "mainnet" ? "https://api.mainnet-beta.solana.com" : "https://api.devnet.solana.com");
const CHAIN = CLUSTER === "mainnet" ? "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" : "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC = new PublicKey(CLUSTER === "mainnet" ? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" : "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const RESOLVER = new PublicKey("FrV3QZYeCZMLCrBLRAH5y9JM2fy29jx5VZ9nX8a3ZtX5");
const LABEL = CLUSTER === "mainnet" ? "USDC" : "mUSDC";
const FEE_BPS = 100;
const NAME_RE = /^Flinch (BTC|ETH|SOL) ([0-9]+(?:\.[0-9]+)?)% ([0-9]+)m$/;

const cors = (res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Action-Version, X-Blockchain-Ids");
  res.setHeader("Access-Control-Expose-Headers", "X-Action-Version, X-Blockchain-Ids");
  res.setHeader("X-Action-Version", "2.4");
  res.setHeader("X-Blockchain-Ids", CHAIN);
};
const fail = (res, code, message) => res.status(code).json({ message });
const usd = (raw) => (raw / 1e6).toFixed(2);
const fee = (raw) => Math.ceil((raw * FEE_BPS) / 10_000);

async function readBet(conn, key) {
  const c = PmAmmClient.readOnly(conn, PROGRAM_ID, USDC);
  const v = await c.program.account.betVault.fetchNullable(key);
  if (!v) return null;
  const m = NAME_RE.exec(decodeName(v.name));
  if (!m || !v.resolver.equals(RESOLVER)) return { foreign: true };
  return {
    c, v, asset: m[1], thr: Number(m[2]), minutes: Number(m[3]),
    yes: v.yesTotal.toNumber(), no: v.noTotal.toNumber(), commitEnd: v.commitEndTs.toNumber(),
    allowlist: v.allowlist.slice(0, v.allowlistLen).map((k) => k.toBase58()),
  };
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(200).end();
  const q = req.query || {};
  let key;
  try { key = new PublicKey(String(q.b || "")); } catch { return fail(res, 400, "Missing or invalid bet (?b=<vault>)."); }
  const origin = `https://${req.headers["x-forwarded-host"] || req.headers.host}`;
  const conn = new Connection(RPC, "confirmed");
  let bet;
  try { bet = await readBet(conn, key); } catch (e) { return fail(res, 502, `Could not read the bet: ${String(e.message || e).slice(0, 120)}`); }
  if (!bet) return fail(res, 404, "No such bet.");
  if (bet.foreign) return fail(res, 400, "This vault is not a Flinch bet.");
  const now = Math.floor(Date.now() / 1000);
  const open = !bet.v.launched && !bet.v.refunding && !bet.v.voided && now < bet.commitEnd - 5;
  const question = `Will ${bet.asset} move ${bet.thr.toFixed(3)}% either way within ${bet.minutes} minutes?`;

  if (req.method === "GET") {
    const pot = bet.yes + bet.no;
    const mult = (side) => { const s = side === "flinch" ? bet.yes : bet.no; return s ? `×${(pot / s).toFixed(2)} now` : "first on this side"; };
    const mins = Math.max(0, Math.round((bet.commitEnd - now) / 60));
    const desc = [
      `Flinch wins if ${bet.asset} moves ${bet.thr.toFixed(3)}% or more, up or down, in the ${bet.minutes} minutes after the start; Freeze wins if it stays inside.`,
      `Pot ${usd(pot)} ${LABEL}: Flinch ${usd(bet.yes)} (${mult("flinch")}), Freeze ${usd(bet.no)} (${mult("freeze")}).`,
      open ? `Staking closes in ${mins < 1 ? "under a minute" : `${mins} min`}. Winners split the pot; 1% fee on stakes. If nobody takes the other side, every stake is refunded.` : "",
      bet.allowlist.length ? "This is a 1v1 challenge: only the invited wallet can take it." : "",
      `Settled on the median move of Binance, OKX, Coinbase and Kraken, with every price written on-chain. ${origin}/b/${key.toBase58()}`,
    ].filter(Boolean).join(" ");
    const href = (side, amt) => `/api/actions/bet?b=${key.toBase58()}&side=${side}&amount=${amt}`;
    const body = {
      type: "action",
      icon: `${origin}/og.png`,
      title: question,
      description: desc,
      label: open ? "Take a side" : "Staking closed",
      ...(open ? {} : { disabled: true, error: { message: bet.v.settled ? "This bet is settled. See the result on Flinch." : "Staking has closed for this bet." } }),
      links: {
        actions: [
          { type: "transaction", label: `Flinch 5 ${LABEL}`, href: href("flinch", 5) },
          { type: "transaction", label: `Freeze 5 ${LABEL}`, href: href("freeze", 5) },
          {
            type: "transaction", label: "Stake", href: `/api/actions/bet?b=${key.toBase58()}&side={side}&amount={amount}`,
            parameters: [
              { type: "radio", name: "side", label: "Side", required: true, options: [{ label: "Flinch: it moves", value: "flinch" }, { label: "Freeze: it stays inside", value: "freeze" }] },
              { type: "number", name: "amount", label: `Amount in ${LABEL} (min 1)`, required: true, min: 1 },
            ],
          },
        ],
      },
    };
    res.setHeader("cache-control", "public, s-maxage=5");
    return res.status(200).json(body);
  }

  if (req.method !== "POST") return fail(res, 405, "Use GET or POST.");
  let account;
  try { account = new PublicKey(String((req.body && req.body.account) || "")); } catch { return fail(res, 400, "Missing account."); }
  const side = q.side === "freeze" ? "freeze" : q.side === "flinch" ? "flinch" : null;
  const amount = Math.floor(Number(q.amount) * 1e6);
  if (!side) return fail(res, 400, "Pick Flinch or Freeze.");
  if (!(amount >= 1e6) || amount > 1e12) return fail(res, 400, `Stake at least 1 ${LABEL}.`);
  if (!open) return fail(res, 400, "Staking has closed for this bet.");
  if (bet.allowlist.length && !bet.allowlist.includes(account.toBase58())) return fail(res, 403, "This 1v1 challenge is for another wallet.");
  const ata = (o) => getAssociatedTokenAddressSync(USDC, o, true);
  try {
    const bal = await conn.getTokenAccountBalance(ata(account)).then((r) => Number(r.value.amount)).catch(() => 0);
    if (bal < amount + fee(amount)) return fail(res, 400, `Not enough ${LABEL}: you need ${usd(amount + fee(amount))}.${CLUSTER === "devnet" ? " Get test mUSDC on the Flinch app." : ""}`);
    const tx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
      await bet.c.ix.betCommit({ signer: account, betVault: key, side: side === "flinch" ? "yes" : "no", amount }),
      createAssociatedTokenAccountIdempotentInstruction(account, ata(RESOLVER), RESOLVER, USDC),
      createTransferCheckedInstruction(ata(account), USDC, ata(RESOLVER), account, fee(amount), 6),
    );
    tx.feePayer = account;
    tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
    const already = await conn.getAccountInfo(deriveBetPositionPda(PROGRAM_ID, key, account)).then((a) => !!a).catch(() => false);
    return res.status(200).json({
      type: "transaction",
      transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
      message: `${already ? "Added" : "Staked"} ${usd(amount)} ${LABEL} on ${side === "flinch" ? "Flinch" : "Freeze"} (+${usd(fee(amount))} fee). Follow it at ${origin}/b/${key.toBase58()}`,
    });
  } catch (e) {
    return fail(res, 500, `Could not build the transaction: ${String(e.message || e).slice(0, 160)}`);
  }
}
