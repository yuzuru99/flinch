// UI end-to-end for the fallbacks when the resolver is absent: a both-sided bet whose resolver never
// shows up. The creator starts it from the bet page ("Start it now"), nobody resolves it, so after
// end + grace the creator cancels it ("Cancel and refund") and both players get their stakes back.
const fs = require("fs"), path = require("path");
const K = path.join(__dirname, "../../keeper");
const { chromium } = require("playwright");
const { Connection, Keypair, PublicKey, VersionedTransaction, Transaction } = require(K + "/node_modules/@solana/web3.js");
const { AnchorProvider, Wallet } = require(K + "/node_modules/@anchor-lang/core");
const { PmAmmClient } = require(K + "/node_modules/@pm-amm/sdk");
const URL = process.env.URL || "https://flinch-taupe.vercel.app/";
const OUT = process.env.OUT || "/tmp/claude-0/e2e";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"), USDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const conn = new Connection("https://api.devnet.solana.com", "confirmed");
const load = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(K, "secrets", f)))));
const cl = (kp) => PmAmmClient.fromProvider(new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }), PROGRAM_ID, USDC);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function open(b, kp, name, viewport) {
  const ctx = await b.newContext({ viewport });
  await ctx.exposeFunction("__flinchSign", (b64) => {
    const buf = Buffer.from(b64, "base64");
    try { const tx = VersionedTransaction.deserialize(buf); tx.sign([kp]); return Buffer.from(tx.serialize()).toString("base64"); }
    catch { const tx = Transaction.from(buf); tx.partialSign(kp); return tx.serialize({ requireAllSignatures: false }).toString("base64"); }
  });
  await ctx.addInitScript(`window.__flinchDemoAddr=${JSON.stringify(kp.publicKey.toBase58())};window.__flinchDemoPk=${JSON.stringify(Array.from(kp.publicKey.toBytes()))};`);
  await ctx.addInitScript({ path: path.join(__dirname, "demo-wallet.js") });
  const p = await ctx.newPage();
  p.lastToast = "";
  p.toast = async () => {
    await p.waitForFunction((prev) => { const t = document.querySelector(".toast.ok, .toast.err"); return t && t.textContent !== prev; }, p.lastToast, { timeout: 120000 });
    p.lastToast = await p.textContent(".toast"); return p.lastToast;
  };
  p.shot = (n) => p.screenshot({ path: `${OUT}/${name}-${n}.png`, fullPage: true });
  return p;
}
async function press(p, re, n) {
  await p.waitForFunction((src) => [...document.querySelectorAll(".mystake button")].some((b) => new RegExp(src).test(b.textContent)), re.source, { timeout: 1200000 });
  await p.shot(n);
  const label = (await p.textContent(".mystake button")).trim();
  await p.click(".mystake button");
  return `${label} → ${await p.toast()}`;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const A = load("devnet-tester.json"), B = load("devnet-player2.json");
  const nobody = Keypair.generate().publicKey; // a resolver that never runs
  const v = await cl(A).send.createBetVault({ name: "Flinch BTC 0.150% 5m", commitDurationSecs: 60, marketDurationSecs: 360, minTotal: 2, lpBps: 0, voidGraceSecs: 300, resolver: nobody });
  const bv = new PublicKey(v.betVaultPda);
  await cl(A).send.betCommit(bv, "yes", 2); await cl(B).send.betCommit(bv, "no", 2);
  log("vault", bv.toBase58(), "A 2 on Flinch, B 2 on Freeze, resolver", nobody.toBase58().slice(0, 8), "(offline)");

  const b = await chromium.launch();
  const pa = await open(b, A, "FA", { width: 1280, height: 1000 });
  await pa.goto(URL + "#b/" + bv.toBase58(), { waitUntil: "domcontentloaded" });
  await pa.getByRole("button", { name: /Select Wallet/i }).first().click();
  await pa.getByText("Flinch Demo Wallet").click();
  await pa.waitForSelector(".bal", { timeout: 45000 });
  log("A:", await press(pa, /Start it now/, "1-start"));
  await sleep(8000);
  log("status:", (await pa.textContent(".status")).trim());
  log("A:", await press(pa, /Cancel and refund/, "2-cancel"));
  await sleep(8000);
  const before = (await pa.textContent(".bal")).trim();
  log("A:", await press(pa, /^Refund$/, "3-refund"));
  await sleep(10000);
  log("A balance", before, "→", (await pa.textContent(".bal")).trim(), "| status:", (await pa.textContent(".status")).trim());

  const pb = await open(b, B, "FB", { width: 390, height: 844 });
  await pb.goto(URL + "#b/" + bv.toBase58(), { waitUntil: "domcontentloaded" });
  await pb.getByRole("button", { name: /Select Wallet/i }).first().click();
  await pb.getByText("Flinch Demo Wallet").click();
  await pb.waitForSelector(".bal", { timeout: 45000 });
  const bb = (await pb.textContent(".bal")).trim();
  log("B:", await press(pb, /^Refund$/, "1-refund"));
  await sleep(10000);
  log("B balance", bb, "→", (await pb.textContent(".bal")).trim());
  await b.close();
})().catch((e) => { console.error("FAIL", String(e.message || e).slice(0, 300)); process.exit(1); });
