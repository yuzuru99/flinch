// Films a real 1v1 bet on the live site for the demo video: A (desktop) opens a challenge for B,
// B (phone) takes it from the /b/ link, the window runs, Flinch settles, both claim, A verifies.
// JPEG frames go to $OUT; nothing is faked.
const fs = require("fs"), path = require("path");
const { chromium } = require("playwright");
const { Keypair, VersionedTransaction, Transaction } = require(path.join(__dirname, "../node_modules/@solana/web3.js"));
const SEC = path.join(__dirname, "../../keeper/secrets");
const URL = process.env.URL || "https://flinch-taupe.vercel.app/";
const OUT = process.env.OUT || "/tmp/claude-0/film/shots";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const key = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(SEC, f)))));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
async function open(b, kp, opts) {
  const ctx = await b.newContext(opts);
  await ctx.exposeFunction("__flinchSign", (b64) => {
    const buf = Buffer.from(b64, "base64");
    try { const tx = VersionedTransaction.deserialize(buf); tx.sign([kp]); return Buffer.from(tx.serialize()).toString("base64"); }
    catch { const tx = Transaction.from(buf); tx.partialSign(kp); return tx.serialize({ requireAllSignatures: false }).toString("base64"); }
  });
  await ctx.addInitScript(`window.__flinchDemoAddr=${JSON.stringify(kp.publicKey.toBase58())};window.__flinchDemoPk=${JSON.stringify(Array.from(kp.publicKey.toBytes()))};`);
  await ctx.addInitScript({ path: path.join(__dirname, "demo-wallet.js") });
  const p = await ctx.newPage();
  p.lastToast = "";
  p.toast = async () => { await p.waitForFunction((prev) => { const t = document.querySelector(".toast.ok, .toast.err"); return t && t.textContent !== prev; }, p.lastToast, { timeout: 120000 }); p.lastToast = await p.textContent(".toast"); return p.lastToast; };
  p.shot = (n, o = {}) => p.screenshot({ path: `${OUT}/${n}.jpg`, type: "jpeg", quality: 92, ...o });
  return p;
}
async function connect(p, url) {
  await p.goto(url, { waitUntil: "domcontentloaded" });
  await p.getByRole("button", { name: /Select Wallet/i }).first().click();
  await p.getByText("Flinch Demo Wallet").click();
  await p.waitForSelector(".bal", { timeout: 45000 });
}
const seg = (p, legend, text) => p.locator(`fieldset:has(legend:text-is("${legend}")) button`, { hasText: text }).first().click();
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const ka = key("devnet-tester.json"), kb = key("devnet-player2.json");
  const b = await chromium.launch();
  const A = await open(b, ka, { viewport: { width: 1440, height: 810 }, deviceScaleFactor: 4 / 3 });
  const B = await open(b, kb, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "dark", isMobile: true, hasTouch: true });

  await connect(A, URL);
  await sleep(3000); await A.shot("01-home");
  await seg(A, "Coin", "BTC"); await seg(A, "Window", "5 min"); await seg(A, "Starts in", "2 min");
  await A.waitForFunction(() => (document.querySelector(".create .inp input")?.value || "") !== "", null, { timeout: 30000 });
  await A.click(".create .pick .key.flinch"); await A.fill(".create .amt input", "25");
  await seg(A, "Who can take the other side", "One wallet"); await A.fill(".opp", kb.publicKey.toBase58());
  await A.locator(".create").scrollIntoViewIfNeeded(); await sleep(800);
  await A.evaluate(() => window.scrollTo(0, document.querySelector(".create").getBoundingClientRect().top + window.scrollY - 20));
  await sleep(500); await A.shot("02-create");
  await A.click(".create .cta"); log("create:", await A.toast());
  await A.waitForFunction(() => location.hash.startsWith("#b/"), null, { timeout: 20000 });
  const bet = (await A.evaluate(() => location.hash)).slice(3);
  log("bet", bet);
  await sleep(5000); await A.evaluate(() => window.scrollTo(0, 0)); await A.shot("03-bet-staking");
  await A.locator(".share").scrollIntoViewIfNeeded(); await sleep(500); await A.shot("04-share");

  await connect(B, URL + "b/" + bet);
  await B.waitForSelector(".join .cta", { timeout: 45000 }); await sleep(2000);
  await B.shot("05-phone-bet");
  await B.locator(".join").scrollIntoViewIfNeeded(); await sleep(500); await B.shot("06-phone-join");
  await B.click(".join .cta"); log("join:", await B.toast()); await sleep(800); await B.shot("07-phone-joined");
  await sleep(6000); await B.evaluate(() => window.scrollTo(0, 0)); await B.shot("08-phone-staked");

  // live window: a frame every 2 s
  await A.goto(URL + "#b/" + bet, { waitUntil: "domcontentloaded" });
  await A.waitForFunction(() => /Window runs until/.test(document.querySelector(".status")?.textContent || ""), null, { timeout: 300000 });
  log("live");
  let i = 0;
  while (await A.evaluate(() => /Window runs until/.test(document.querySelector(".status")?.textContent || ""))) {
    await A.shot(`live-${String(i++).padStart(3, "0")}`); await sleep(2000);
    if (i > 200) break;
  }
  log("window over, frames", i);
  await A.waitForSelector(".mystake button", { timeout: 600000 });
  // the verdict stamp animates in: catch it
  for (let k = 0; k < 6; k++) { await A.shot(`09-verdict-${k}`); await sleep(150); }
  await sleep(2500); await A.shot("10-settled");
  log("status:", await A.textContent(".status"));
  await B.reload({ waitUntil: "domcontentloaded" }); await B.waitForSelector(".mystake button", { timeout: 60000 }); await sleep(3000); await B.shot("11-phone-settled");
  for (const [n, p] of [["A", A], ["B", B]]) {
    const label = (await p.textContent(".mystake button")).trim();
    await p.click(".mystake button"); log(n, label, await p.toast()); await sleep(800);
    await p.shot(`12-${n}-claimed`);
  }
  await A.locator(".proof").scrollIntoViewIfNeeded(); await sleep(800); await A.shot("13-proof");
  await A.click(".verify button"); await A.waitForSelector(".verify.done", { timeout: 60000 }); await sleep(500);
  await A.locator(".verify.done").scrollIntoViewIfNeeded(); await sleep(500); await A.shot("14-verified");
  log("verify:", (await A.textContent(".verify.done p")).trim());

  await A.goto(URL + "#stats", { waitUntil: "domcontentloaded" }); await sleep(15000); await A.shot("15-stats");
  await A.evaluate(() => window.scrollTo(0, 520)); await sleep(800); await A.shot("16-stats-2");
  await A.goto(URL + "#api", { waitUntil: "domcontentloaded" }); await sleep(6000);
  await A.locator("h2:text('Use Flinch as your resolver')").scrollIntoViewIfNeeded(); await A.evaluate(() => window.scrollBy(0, -20)); await sleep(500); await A.shot("17-api");
  const j = await (await fetch(`${URL}api/actions/bet?b=${bet}`)).json().catch(() => null);
  fs.writeFileSync(`${OUT}/action.json`, JSON.stringify(j, null, 2));
  log("done");
  await b.close();
})().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
