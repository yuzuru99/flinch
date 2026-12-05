// Solana Action (Blink) for a Flinch bet: GET describes the bet and its stake buttons, POST returns
// the unsigned stake transaction for the wallet that asked. Any Blink client (X via a Blink
// extension, dial.to, wallets) can take a side without opening the app.
//   GET/POST /api/actions/bet?b=<bet vault>[&side=flinch|freeze&amount=<USDC>]
import { ComputeBudgetProgram, Connection, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";

// SPL token helpers, written out so the function depends on web3.js alone
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const getAssociatedTokenAddressSync = (mint, owner) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()], ATA_PROGRAM_ID)[0];
const createAssociatedTokenAccountIdempotentInstruction = (payer, ata, owner, mint) => new TransactionInstruction({
  programId: ATA_PROGRAM_ID, data: Buffer.from([1]),
  keys: [
    { pubkey: payer, isSigner: true, isWritable: true }, { pubkey: ata, isSigner: false, isWritable: true },
    { pubkey: owner, isSigner: false, isWritable: false }, { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ],
});
const createTransferCheckedInstruction = (source, mint, dest, owner, amount, decimals) => {
  const data = Buffer.alloc(10); data[0] = 12; data.writeBigUInt64LE(BigInt(amount), 1); data[9] = decimals;
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID, data,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true }, { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: dest, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: true, isWritable: false },
    ],
  });
};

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

// pm-AMM BetVault layout (after the 8-byte discriminator), read directly so this function needs
// only web3.js: authority@8 resolver@40 name@112 commit_end@176 yes@192 no@200 allowlist_len@224
// allowlist@225 launched@481 settled@517 refunding@542 voided@551
const BET_COMMIT = Buffer.from([235, 172, 63, 85, 225, 13, 148, 42]);
async function readBet(conn, key) {
  const a = await conn.getAccountInfo(key);
  if (!a) return null;
  if (!a.owner.equals(PROGRAM_ID) || a.data.length < 553) return { foreign: true };
  const d = a.data, pk = (o) => new PublicKey(d.subarray(o, o + 32)), u64 = (o) => Number(d.readBigUInt64LE(o));
  const name = Buffer.from(d.subarray(112, 176)).toString("utf8").replace(/\0+$/, "");
  const m = NAME_RE.exec(name);
  if (!m || !pk(40).equals(RESOLVER) || d.readUInt16LE(220) !== 0) return { foreign: true }; // lp_bps must be 0
  const n = d[224];
  return {
    creator: pk(8),
    asset: m[1], thr: Number(m[2]), minutes: Number(m[3]),
    commitEnd: Number(d.readBigInt64LE(176)), yes: u64(192), no: u64(200),
    allowlist: Array.from({ length: n }, (_, i) => pk(225 + 32 * i).toBase58()),
    launched: d[481] === 1, settled: d[517] === 1, refunding: d[542] === 1, voided: d[551] === 1,
  };
}
const positionPda = (vault, owner) => PublicKey.findProgramAddressSync([Buffer.from("bet_position"), vault.toBuffer(), owner.toBuffer()], PROGRAM_ID)[0];
function betCommitIx(vault, signer, side, amount) {
  const data = Buffer.alloc(17);
  BET_COMMIT.copy(data, 0); data[8] = side === "flinch" ? 0 : 1; data.writeBigUInt64LE(BigInt(amount), 9);
  return new TransactionInstruction({
    programId: PROGRAM_ID, data,
    keys: [
      { pubkey: signer, isSigner: true, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(USDC, vault), isSigner: false, isWritable: true },
      { pubkey: getAssociatedTokenAddressSync(USDC, signer), isSigner: false, isWritable: true },
      { pubkey: positionPda(vault, signer), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
  });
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
  const open = !bet.launched && !bet.refunding && !bet.voided && now < bet.commitEnd - 5;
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
      ...(open ? {} : { disabled: true, error: { message: bet.settled ? "This bet is settled. See the result on Flinch." : "Staking has closed for this bet." } }),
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
  const ata = (o) => getAssociatedTokenAddressSync(USDC, o);
  try {
    const bal = await conn.getTokenAccountBalance(ata(account)).then((r) => Number(r.value.amount)).catch(() => 0);
    if (bal < amount + fee(amount)) return fail(res, 400, `Not enough ${LABEL}: you need ${usd(amount + fee(amount))}.${CLUSTER === "devnet" ? " Get test mUSDC on the Flinch app." : ""}`);
    const tx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
      betCommitIx(key, account, side, amount),
      createAssociatedTokenAccountIdempotentInstruction(account, ata(RESOLVER), RESOLVER, USDC),
      createTransferCheckedInstruction(ata(account), USDC, ata(RESOLVER), account, fee(amount), 6),
    );
    // 1v1: the invited player pays the creator half the launch deposit on first joining the other side
    const already = await conn.getAccountInfo(positionPda(key, account)).then((a) => !!a).catch(() => false);
    const creatorSide = bet.yes > 0 && bet.no === 0 ? "flinch" : bet.no > 0 && bet.yes === 0 ? "freeze" : null;
    const split = bet.allowlist.length > 0 && !account.equals(bet.creator) && !already && creatorSide != null && side !== creatorSide;
    if (split) tx.add(SystemProgram.transfer({ fromPubkey: account, toPubkey: bet.creator, lamports: 15_000_000 }));
    tx.feePayer = account;
    tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
    return res.status(200).json({
      type: "transaction",
      transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
      message: `${already ? "Added" : "Staked"} ${usd(amount)} ${LABEL} on ${side === "flinch" ? "Flinch" : "Freeze"} (+${usd(fee(amount))} fee${split ? ", +0.015 SOL to the creator: your half of the bet's rent" : ""}). Follow it at ${origin}/b/${key.toBase58()}`,
    });
  } catch (e) {
    return fail(res, 500, `Could not build the transaction: ${String(e.message || e).slice(0, 160)}`);
  }
}
