// GET /api/rounds?asset=BTC&limit=50  — recently settled Flinch rounds, read from the keeper's
// on-chain settlement memos: threshold, per-exchange moves, median move and outcome, plus the
// transaction signature that proves it. Optional &cluster=devnet (default).
const KEEPER = "FrV3QZYeCZMLCrBLRAH5y9JM2fy29jx5VZ9nX8a3ZtX5";
const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";

function parse(memo) {
  const m = memo.replace(/^\[\d+\]\s*/, "");
  if (!m.startsWith("flinch:v2|") && !m.startsWith("flinch:v3|")) return null;
  const p = m.split("|");
  const v3 = p[0] === "flinch:v3", o = v3 ? 1 : 0;
  const venues = (p[5 + o] || "").split(";").filter(Boolean).map((v) => {
    const [name, rest] = v.split("="); const [a, b] = rest.split(">");
    const [pa, sa] = a.split("@"), [pb, sb] = b.split("@");
    return { name, start: Number(pa), startSec: Number(sa), end: Number(pb), endSec: Number(sb), movePct: +((Number(pb) / Number(pa) - 1) * 100).toFixed(4) };
  });
  return {
    market: v3 ? p[1] : null,
    asset: p[1 + o],
    thresholdPct: parseFloat(p[2 + o].replace("thr=", "")),
    medianMovePct: parseFloat(p[3 + o].replace("median_move=", "")),
    outcome: p[4 + o] === "FLINCH" ? "flinch" : "freeze",
    venues,
  };
}

export default async function handler(req, res) {
  try {
    const q = req.query || {};
    const asset = q.asset ? String(q.asset).toUpperCase() : null;
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const out = [];
    let before;
    for (let page = 0; page < 3 && out.length < limit; page++) {
      const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSignaturesForAddress", params: [KEEPER, { limit: 1000, before }] }) });
      const j = await r.json();
      const rows = j.result || [];
      for (const s of rows) {
        if (!s.memo || s.err) continue;
        const x = parse(s.memo);
        if (!x || (asset && x.asset !== asset)) continue;
        out.push({ ...x, signature: s.signature, settledAt: s.blockTime });
        if (out.length >= limit) break;
      }
      if (rows.length < 1000) break;
      before = rows[rows.length - 1].signature;
    }
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("cache-control", "public, s-maxage=15, stale-while-revalidate=30");
    res.status(200).json({ keeper: KEEPER, cluster: "devnet", count: out.length, rounds: out });
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
}
