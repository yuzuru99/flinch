// temporary: reports whether web3.js loads in this function runtime
export default async function handler(req, res) {
  const out = { node: process.version };
  try { const m = await import("@solana/web3.js"); out.web3 = typeof m.PublicKey; } catch (e) { out.web3err = String(e.stack || e).slice(0, 600); }
  try { const m = await import("./actions/bet.js"); out.bet = typeof m.default; } catch (e) { out.beterr = String(e.stack || e).slice(0, 600); }
  res.status(200).json(out);
}
