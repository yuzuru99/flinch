// local check of the Action handler: GET metadata, POST tx, then sign with player2 and send for real
import fs from "fs";
const { default: h } = await import("../api/actions/bet.js");
const { Keypair, Transaction, Connection } = await import("../node_modules/@solana/web3.js/lib/index.cjs.js").then(m=>m.default||m);
const call = (method, query, body) => new Promise((r) => { const res = { hd: {}, setHeader(k, v) { this.hd[k] = v; }, status(c) { this.c = c; return this; }, json(j) { r({ c: this.c, j, hd: this.hd }); }, end() { r({ c: this.c }); } }; h({ method, query, body, headers: { host: "flinch-taupe.vercel.app" } }, res); });
const b = process.argv[2];
const g = await call("GET", { b }); console.log(g.c, JSON.stringify(g.j, null, 1).slice(0, 1500));
const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(new URL("../../keeper/secrets/devnet-player2.json", import.meta.url)))));
const p = await call("POST", { b, side: process.argv[4] || "freeze", amount: process.argv[5] || "1" }, { account: kp.publicKey.toBase58() }); console.log(p.c, p.j.message);
if (p.j.transaction && process.argv[3] === "send") {
  const tx = Transaction.from(Buffer.from(p.j.transaction, "base64")); tx.partialSign(kp);
  const conn = new Connection("https://api.devnet.solana.com", "confirmed");
  const sig = await conn.sendRawTransaction(tx.serialize()); await conn.confirmTransaction(sig, "confirmed"); console.log("sent", sig);
}
