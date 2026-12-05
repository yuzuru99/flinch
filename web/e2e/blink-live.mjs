// Stake through the deployed Solana Action exactly as a Blink client does: GET, then POST {account},
// sign the returned transaction with the wallet and send it.
//   node e2e/blink-live.mjs <vault> [flinch|freeze] [amount] [keyfile]
import fs from "fs";
const web3 = await import("../node_modules/@solana/web3.js/lib/index.cjs.js").then((m) => m.default || m);
const [vault, side = "freeze", amount = "1", keyfile = new URL("../../keeper/secrets/devnet-player2.json", import.meta.url).pathname] = process.argv.slice(2);
const BASE = process.env.URL || "https://flinch-taupe.vercel.app";
const kp = web3.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keyfile))));
const map = await (await fetch(`${BASE}/actions.json`)).json();
console.log("actions.json rules:", map.rules.length);
const g = await fetch(`${BASE}/api/actions/bet?b=${vault}`);
console.log("GET", g.status, g.headers.get("x-blockchain-ids"), g.headers.get("access-control-allow-origin"));
const a = await g.json(); console.log(" ", a.title, "|", a.links?.actions?.map((x) => x.label).join(" / "));
const p = await fetch(`${BASE}/api/actions/bet?b=${vault}&side=${side}&amount=${amount}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account: kp.publicKey.toBase58() }) });
const pj = await p.json(); console.log("POST", p.status, pj.message);
if (!pj.transaction) process.exit(1);
const tx = web3.Transaction.from(Buffer.from(pj.transaction, "base64")); tx.partialSign(kp);
const conn = new web3.Connection("https://api.devnet.solana.com", "confirmed");
const sig = await conn.sendRawTransaction(tx.serialize()); await conn.confirmTransaction(sig, "confirmed");
console.log("sent", sig);
const g2 = await (await fetch(`${BASE}/api/actions/bet?b=${vault}`)).json(); console.log("after:", g2.description.split(". ")[1]);
