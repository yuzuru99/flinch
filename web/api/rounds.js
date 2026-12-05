// GET /api/rounds?asset=BTC&limit=50&kind=bet  — recently settled Flinch bets (and the retired
// house rounds), read from the resolver's on-chain settlement memos: line, window, per-exchange
// prices and seconds, median move and outcome, plus the transaction signature that proves it.
const KEEPER = "FrV3QZYeCZMLCrBLRAH5y9JM2fy29jx5VZ9nX8a3ZtX5";
const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";

const legs = (s) => (s || "").split(";").filter(Boolean).map((v) => {
  const [name, rest] = v.split("="); const [a, b] = rest.split(">");
  const [pa, sa] = a.split("@"), [pb, sb] = b.split("@");
  return { name, start: Number(pa), startSec: Number(sa), end: Number(pb), endSec: Number(sb), movePct: +((Number(pb) / Number(pa) - 1) * 100).toFixed(4) };
});

function parse(memo) {
  const m = memo.replace(/^\[\d+\]\s*/, "");
  if (m.startsWith("flinch:v4|")) {
    // flinch:v4|vault|market|ASSET|move|thr=X%|win=start-end|median=Y%|FLINCH|venue=p@s>p@s;...
    const p = m.split("|");
    const w = /win=(\d+)-(\d+)/.exec(p[6] || "") || [];
    return {
      kind: "bet", vault: p[1], market: p[2], asset: p[3], type: p[4],
      thresholdPct: parseFloat((p[5] || "").replace("thr=", "")),
      windowStart: Number(w[1]) || null, windowEnd: Number(w[2]) || null,
      medianMovePct: parseFloat((p[7] || "").replace("median=", "")),
      outcome: p[8] === "FLINCH" ? "flinch" : "freeze",
      venues: legs(p[9]),
    };
  }
  if (!m.startsWith("flinch:v2|") && !m.startsWith("flinch:v3|")) return null;
  const p = m.split("|");
  const v3 = p[0] === "flinch:v3", o = v3 ? 1 : 0;
  const venues = (p[5 + o] || "").split(";").filter(Boolean).map((v) => {
    const [name, rest] = v.split("="); const [a, b] = rest.split(">");
    const [pa, sa] = a.split("@"), [pb, sb] = b.split("@");
    return { name, start: Number(pa), startSec: Number(sa), end: Number(pb), endSec: Number(sb), movePct: +((Number(pb) / Number(pa) - 1) * 100).toFixed(4) };
  });
  return {
    kind: "round",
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
    const kind = q.kind === "bet" || q.kind === "round" ? q.kind : null;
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
        if (!x || (asset && x.asset !== asset) || (kind && x.kind !== kind)) continue;
        out.push({ ...x, signature: s.signature, settledAt: s.blockTime });
        if (out.length >= limit) break;
      }
      if (rows.length < 1000) break;
      before = rows[rows.length - 1].signature;
    }
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("cache-control", "public, s-maxage=15, stale-while-revalidate=30");
    res.status(200).json({ resolver: KEEPER, keeper: KEEPER, cluster: "devnet", count: out.length, rounds: out });
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
}
