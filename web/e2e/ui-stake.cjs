// UI end-to-end for bet rounds: stake both sides on the next round, see the round launch from the pot,
// buy through the ticket (with the 1% app fee), wait for settlement, then claim the pot share.
const fs = require("fs"), path = require("path");
const { chromium } = require("playwright");
const { Keypair, VersionedTransaction } = require(path.join(__dirname, "../node_modules/@solana/web3.js"));
const KEY = process.env.DEMO_KEY || path.join(__dirname, "../../keeper/secrets/devnet-keeper.json");
const URL = process.env.URL || "http://localhost:4173/";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEY))));
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1280, height: 1000 } });
  await ctx.exposeFunction("__flinchSign", (b64) => { const tx = VersionedTransaction.deserialize(Buffer.from(b64, "base64")); tx.sign([kp]); return Buffer.from(tx.serialize()).toString("base64"); });
  await ctx.addInitScript(`window.__flinchDemoAddr=${JSON.stringify(kp.publicKey.toBase58())};window.__flinchDemoPk=${JSON.stringify(Array.from(kp.publicKey.toBytes()))};`);
  await ctx.addInitScript({ path: path.join(__dirname, "demo-wallet.js") });
  const p = await ctx.newPage();
  const errs = [];
  p.on("pageerror", (e) => errs.push(e.message));
  p.on("console", (m) => { if (m.type() === "error") errs.push(m.text().slice(0, 200)); });
  let lastToast = "";
  const toast = async () => {
    await p.waitForFunction((prev) => { const t = document.querySelector(".toast.ok, .toast.err"); return t && t.textContent !== prev; }, lastToast, { timeout: 90000 });
    lastToast = await p.textContent(".toast"); return lastToast;
  };
  await p.goto(URL, { waitUntil: "networkidle" });
  await p.getByRole("button", { name: /Select Wallet/i }).first().click();
  await p.getByText("Flinch Demo Wallet").click();
  await p.waitForSelector(".bal", { timeout: 30000 });
  console.log("balance:", await p.textContent(".bal"));
  // wait until staking is open with > 40 s left
  for (let i = 0; i < 60; i++) {
    const w = await p.textContent(".nextround .when").catch(() => "");
    const m = /(\d+):(\d\d)/.exec(w || "");
    if (m && Number(m[1]) * 60 + Number(m[2]) > 40) break;
    await sleep(5000);
  }
  console.log("next round:", (await p.textContent(".nextround .nhead")).trim());
  await p.fill(".stakeform input", "5"); await p.click(".stake.flinch"); console.log("stake flinch:", await toast());
  await p.fill(".stakeform input", "3"); await p.click(".stake.freeze"); console.log("stake freeze:", await toast());
  await sleep(6000);
  console.log("pot:", (await p.textContent(".potnums")).trim());
  await p.screenshot({ path: "/tmp/stake-1.png", fullPage: true });
  // the round launches from the pot when staking closes
  await p.waitForFunction(() => !/No live round/.test(document.querySelector(".console")?.innerText || "No live round"), null, { timeout: 400000 });
  await sleep(8000);
  console.log("live:", (await p.textContent(".qrow h1")).trim());
  await p.click(".key.freeze"); await p.fill("#amt", "2"); await sleep(1500);
  console.log("ticket:", (await p.textContent(".console .slip")).trim());
  await p.click("button.cta"); console.log("buy:", await toast());
  await sleep(12000);
  await p.screenshot({ path: "/tmp/stake-2.png", fullPage: true });
  console.log("slips:", await p.$$eval(".pos li", (els) => els.map((e) => e.innerText.replace(/\n/g, " | "))));
  // settlement, then claim the pot share (or close the losing stake)
  await p.waitForSelector(".pos li button.claim, .pos li button.exit:text('Close')", { timeout: 900000 });
  await sleep(5000);
  console.log("after settle:", await p.$$eval(".pos li", (els) => els.map((e) => e.innerText.replace(/\n/g, " | "))));
  const before = await p.textContent(".bal");
  const btn = await p.$(".pos li.won button.claim") || await p.$(".pos li button.exit:text('Close')");
  await btn.click(); console.log("claim:", await toast());
  await sleep(15000);
  console.log("balance", before, "->", await p.textContent(".bal"));
  await p.screenshot({ path: "/tmp/stake-3.png", fullPage: true });
  console.log("errors:", errs.slice(0, 6));
  await b.close();
})().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
