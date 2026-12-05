// UI end-to-end for v2 bets against the deployed site and the live resolver:
//  A opens a 1v1 BTC bet for B, B takes it through the link, Flinch launches/resolves/settles it,
//  the winner claims and the loser closes; A also opens a SOL bet nobody takes and gets refunded.
const fs = require("fs"), path = require("path");
const { chromium } = require("playwright");
const { Keypair, VersionedTransaction, Transaction } = require(path.join(__dirname, "../node_modules/@solana/web3.js"));
const SEC = path.join(__dirname, "../../keeper/secrets");
const URL = process.env.URL || "https://flinch-taupe.vercel.app/";
const OUT = process.env.OUT || "/tmp/claude-0/e2e";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const key = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(SEC, f)))));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function open(b, kp, name, viewport) {
  const ctx = await b.newContext({ viewport, colorScheme: name === "B" ? "dark" : "light" });
  await ctx.exposeFunction("__flinchSign", (b64) => {
    const buf = Buffer.from(b64, "base64");
    try { const tx = VersionedTransaction.deserialize(buf); tx.sign([kp]); return Buffer.from(tx.serialize()).toString("base64"); }
    catch { const tx = Transaction.from(buf); tx.partialSign(kp); return tx.serialize({ requireAllSignatures: false }).toString("base64"); }
  });
  await ctx.addInitScript(`window.__flinchDemoAddr=${JSON.stringify(kp.publicKey.toBase58())};window.__flinchDemoPk=${JSON.stringify(Array.from(kp.publicKey.toBytes()))};`);
  await ctx.addInitScript({ path: path.join(__dirname, "demo-wallet.js") });
  const p = await ctx.newPage();
  p.errs = [];
  p.on("pageerror", (e) => p.errs.push(e.message));
  p.lastToast = "";
  p.toast = async () => {
    await p.waitForFunction((prev) => { const t = document.querySelector(".toast.ok, .toast.err"); return t && t.textContent !== prev; }, p.lastToast, { timeout: 120000 });
    p.lastToast = await p.textContent(".toast"); return p.lastToast;
  };
  p.shot = (n) => p.screenshot({ path: `${OUT}/${name}-${n}.png`, fullPage: true });
  return p;
}
async function connect(p, url) {
  await p.goto(url, { waitUntil: "domcontentloaded" });
  await p.getByRole("button", { name: /Select Wallet/i }).first().click();
  await p.getByText("Flinch Demo Wallet").click();
  await p.waitForSelector(".bal", { timeout: 45000 });
}
const seg = (p, legend, text) => p.locator(`fieldset:has(legend:text-is("${legend}")) button`, { hasText: text }).first().click();
async function createBet(p, o) {
  await p.goto(URL + "#", { waitUntil: "domcontentloaded" }); await sleep(1500);
  await seg(p, "Coin", o.asset); await seg(p, "Window", `${o.minutes} min`); await seg(p, "Starts in", o.starts);
  await p.waitForFunction(() => (document.querySelector(".create .inp input")?.value || "") !== "", null, { timeout: 30000 });
  await p.click(`.create .pick .key.${o.side}`);
  await p.fill(".create .amt input", String(o.amount));
  if (o.opponent) { await seg(p, "Who can take the other side", "One wallet"); await p.fill(".opp", o.opponent); }
  await sleep(500);
  const cost = (await p.textContent(".create .cost")).trim();
  await p.click(".create .cta");
  const t = await p.toast();
  await p.waitForFunction(() => location.hash.startsWith("#b/"), null, { timeout: 20000 });
  return { key: (await p.evaluate(() => location.hash)).slice(3), toast: t, cost, line: await p.textContent(".qrow h1").catch(() => "") };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const ka = key("devnet-tester.json"), kb = key("devnet-player2.json");
  const b = await chromium.launch();
  const A = await open(b, ka, "A", { width: 1280, height: 1000 });
  const B = await open(b, kb, "B", { width: 390, height: 844 });
  await connect(A, URL); log("A connected", (await A.textContent(".bal")).trim());

  const duel = await createBet(A, { asset: "BTC", minutes: 5, starts: "2 min", side: "flinch", amount: 5, opponent: kb.publicKey.toBase58() });
  log("A opened 1v1", duel.key, "|", duel.toast, "|", duel.cost);
  await sleep(4000); await A.shot("1-duel-staking");

  const lone = await createBet(A, { asset: "SOL", minutes: 5, starts: "2 min", side: "freeze", amount: 2 });
  log("A opened open bet", lone.key, "|", lone.toast);

  await connect(B, URL + "#b/" + duel.key);
  await B.waitForSelector(".join .cta", { timeout: 45000 });
  log("B sees:", (await B.textContent(".qrow h1")).trim(), "| join:", (await B.textContent(".join .cost")).trim());
  await B.shot("1-join");
  await B.click(".join .cta"); log("B stake:", await B.toast());
  await sleep(6000); await B.shot("2-joined");

  // home lists on A
  await A.goto(URL + "#", { waitUntil: "domcontentloaded" }); await sleep(8000);
  log("A your bets:", await A.$$eval(".bets.mine li", (els) => els.map((e) => e.innerText.replace(/\n/g, " | "))));
  await A.shot("2-home");

  // the duel launches, runs, settles
  await A.goto(URL + "#b/" + duel.key, { waitUntil: "domcontentloaded" });
  await A.waitForFunction(() => /Window runs until/.test(document.querySelector(".status")?.textContent || ""), null, { timeout: 300000 });
  log("live:", (await A.textContent(".status")).trim()); await sleep(60000); await A.shot("3-live");
  await A.waitForSelector(".mystake button", { timeout: 900000 });
  await sleep(4000);
  log("settled:", (await A.textContent(".status")).trim());
  await A.waitForSelector(".proof table", { timeout: 60000 }).catch(() => {});
  log("proof:", (await A.textContent(".proof p").catch(() => "none")).trim());
  await A.shot("4-settled");
  await B.reload({ waitUntil: "domcontentloaded" }); await B.waitForSelector(".mystake button", { timeout: 60000 }); await sleep(3000); await B.shot("3-settled");
  for (const [n, p] of [["A", A], ["B", B]]) {
    const before = (await p.textContent(".bal")).trim();
    const label = (await p.textContent(".mystake button")).trim();
    await p.click(".mystake button"); const t = await p.toast();
    await sleep(8000);
    log(n, label, "→", t, "| balance", before, "→", (await p.textContent(".bal")).trim());
  }

  // the lone bet: nobody took it, so it never starts and both the stake and the deposit come back
  await A.goto(URL + "#b/" + lone.key, { waitUntil: "domcontentloaded" });
  await A.waitForSelector(".mystake button", { timeout: 120000 });
  log("lone:", (await A.textContent(".status")).trim(), "| button:", (await A.textContent(".mystake button")).trim());
  await A.click(".mystake button"); log("refund:", await A.toast());
  await sleep(5000); await A.shot("5-refunded");
  log("page errors:", A.errs, B.errs);
  await b.close();
})().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
