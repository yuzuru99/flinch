// UI end-to-end: connect the demo wallet, buy Flinch through the real page, check the position appears.
const fs = require("fs"), path = require("path");
const { chromium } = require("playwright");
const { Keypair, VersionedTransaction } = require(path.join(__dirname, "../node_modules/@solana/web3.js"));
const KEY = process.env.DEMO_KEY || path.join(__dirname, "../../keeper/secrets/devnet-tester.json");
const URL = process.env.URL || "http://localhost:4173/";
(async () => {
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEY))));
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.exposeFunction("__flinchSign", (b64) => {
    const tx = VersionedTransaction.deserialize(Buffer.from(b64, "base64"));
    tx.sign([kp]);
    return Buffer.from(tx.serialize()).toString("base64");
  });
  await ctx.addInitScript(`window.__flinchDemoAddr=${JSON.stringify(kp.publicKey.toBase58())};window.__flinchDemoPk=${JSON.stringify(Array.from(kp.publicKey.toBytes()))};`);
  await ctx.addInitScript({ path: path.join(__dirname, "demo-wallet.js") });
  const p = await ctx.newPage();
  const errs = [];
  p.on("pageerror", (e) => errs.push(e.message));
  p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
  await p.goto(URL, { waitUntil: "networkidle" });
  await p.waitForTimeout(3000);
  await p.getByRole("button", { name: /Select Wallet/i }).first().click();
  await p.getByText("Flinch Demo Wallet").click();
  await p.waitForSelector(".bal", { timeout: 20000 });
  console.log("balance shown:", await p.textContent(".bal"));
  if (process.argv[2] === "claim") {
    await p.waitForSelector(".pos li.won button.claim", { timeout: 120000 });
    console.log("won row:", (await p.textContent(".pos li.won")).trim());
    await p.click(".pos li.won button.claim");
    await p.waitForSelector(".toast.ok, .toast.err", { timeout: 60000 });
    console.log("toast:", await p.textContent(".toast"));
    await p.waitForTimeout(15000);
    console.log("balance after:", await p.textContent(".bal"), "won rows left:", (await p.$$(".pos li.won")).length);
    console.log("errors:", errs.slice(0, 5));
    await b.close(); return;
  }
  await p.fill("#amt", "10");
  await p.waitForTimeout(1500);
  console.log("quote:", (await p.textContent(".slip")).trim());
  await p.click("button.cta");
  await p.waitForSelector(".toast.ok, .toast.err", { timeout: 60000 });
  console.log("toast:", await p.textContent(".toast"));
  await p.waitForTimeout(16000);
  const pos = await p.$$eval(".pos li", (els) => els.map((e) => e.innerText.replace(/\n/g, " | ")));
  console.log("positions:", pos);
  await p.screenshot({ path: "/tmp/ui-trade.png", fullPage: true });
  if (process.argv[2] === "exit") {
    // the slip shows profit/loss next to "Exit for $X"; exiting sells the whole slip back to the pool
    await p.waitForSelector(".pos li .pl", { timeout: 40000 }).catch(() => {});
    console.log("slip before exit:", (await p.$$eval(".pos li", (els) => els.map((e) => e.innerText.replace(/\n/g, " | ")))));
    await p.screenshot({ path: "/tmp/ui-exit-before.png" , clip: await p.locator(".slips").boundingBox() });
    const before = await p.textContent(".bal");
    await p.click(".pos li button.exit");
    await p.waitForSelector(".toast.ok, .toast.err", { timeout: 60000 });
    console.log("toast:", await p.textContent(".toast"));
    await p.waitForTimeout(16000);
    console.log("balance", before, "->", await p.textContent(".bal"), "open slips left:", (await p.$$(".pos li button.exit")).length);
  }
  console.log("errors:", errs.slice(0, 5));
  await b.close();
})().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
