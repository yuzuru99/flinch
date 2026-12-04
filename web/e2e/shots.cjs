const fs = require("fs"), path = require("path");
const { chromium } = require("playwright");
const { Keypair, VersionedTransaction } = require(path.join(__dirname, "../node_modules/@solana/web3.js"));
const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(__dirname, "../../keeper/secrets/devnet-tester.json")))));
(async () => {
  const b = await chromium.launch();
  for (const [name, vp, scheme, connect] of [["desk", { width: 1366, height: 900 }, "light", true], ["dark", { width: 1366, height: 900 }, "dark", false], ["mob", { width: 390, height: 844 }, "light", true]]) {
    const ctx = await b.newContext({ viewport: vp, colorScheme: scheme });
    await ctx.exposeFunction("__flinchSign", (b64) => { const tx = VersionedTransaction.deserialize(Buffer.from(b64, "base64")); tx.sign([kp]); return Buffer.from(tx.serialize()).toString("base64"); });
    await ctx.addInitScript(`window.__flinchDemoAddr=${JSON.stringify(kp.publicKey.toBase58())};window.__flinchDemoPk=${JSON.stringify(Array.from(kp.publicKey.toBytes()))};`);
    await ctx.addInitScript({ path: path.join(__dirname, "demo-wallet.js") });
    const p = await ctx.newPage(); const errs = [];
    p.on("pageerror", (e) => errs.push(e.message));
    await p.goto(process.env.URL || "http://localhost:4173/", { waitUntil: "networkidle" });
    await p.waitForTimeout(2500);
    if (connect) { await p.getByRole("button", { name: /Select Wallet/i }).first().click(); await p.getByText("Flinch Demo Wallet").click(); }
    await p.waitForTimeout(8000);
    await p.screenshot({ path: `/tmp/f2-${name}.png`, fullPage: true });
    const over = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    console.log(name, "overflow", over, "errors", errs.slice(0, 3));
    await ctx.close();
  }
  await b.close();
})();
