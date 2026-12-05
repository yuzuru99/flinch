// If a launched bet's pot were opened for trading (lp_bps > 0), what happens to the stakers' pot?
// Monte Carlo: the price follows a random walk whose volatility makes the line a coin flip; every
// second a trader who sees the live price moves the pm-AMM pool to the fair Flinch probability
// whenever the edge beats the 2% fee. The pot is the pool's liquidity provider. All fees are
// credited to the pot (optimistic: on the pm-AMM part of the fee goes elsewhere).
// Run: node research/pot_as_liquidity.cjs
const Phi = (z) => 0.5 * (1 + erf(z / Math.SQRT2)), phi = (z) => Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI);
function erf(x) { const s = Math.sign(x); x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x); return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)); }
const invPhi = (p) => { let lo = -9, hi = 9; for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2; Phi(m) < p ? (lo = m) : (hi = m); } return (lo + hi) / 2; };
const base = (u) => u * Phi(u) + phi(u);
const FEE = 0.02;
function fair(move, thr, left, dur) { if (left <= 0) return Math.abs(move) >= thr ? 1 : 0; const sd = (thr / 0.6745) * Math.sqrt(left / dur); return Phi((-thr - move) / sd) + 1 - Phi((thr - move) / sd); }

function run(dur, lockSecs, N = 4000) {
  const thr = 1, sd1 = (thr / 0.6745) / Math.sqrt(dur); // per-second move so |move over dur| has median thr
  let total = 0, worst = 0;
  for (let n = 0; n < N; n++) {
    const P = 1; // pot
    const L0 = P / (phi(0) * Math.sqrt(dur)); // pool worth P at 50%: value = L·φ(u)
    let u = 0, move = 0, released = 0, fees = 0;
    for (let t = 0; t < dur; t++) {
      const left = dur - t, L = L0 * Math.sqrt(left), Lnext = L0 * Math.sqrt(Math.max(left - 1, 0));
      const q = fair(move, thr, left, dur);
      if (t < dur - lockSecs) {
        const p = Phi(u);
        const target = Math.min(Math.max(q, 1e-6), 1 - 1e-6);
        // move the pool to target if the trader's edge beats the fee
        const x = L * (base(u) - u), y = L * base(u);
        const u2 = invPhi(target), x2 = L * (base(u2) - u2), y2 = L * base(u2);
        const lpBefore = x * q + y * (1 - q), lpAfter = x2 * q + y2 * (1 - q);
        const notional = Math.abs(y2 - y) + Math.abs(x2 - x);
        const edge = lpBefore - lpAfter;
        if (Math.abs(target - p) > 1e-9 && edge > FEE * notional / 2) { u = u2; fees += FEE * notional / 2; }
      }
      // liquidity released to the pot as L shrinks, valued at the fair price (a martingale)
      const x = L * (base(u) - u), y = L * base(u), k = 1 - Lnext / L;
      released += k * (x * q + y * (1 - q));
      move += sd1 * gauss();
    }
    const v = released + fees;
    total += v; worst = Math.min(worst, v - 1);
  }
  return total / N;
}
let spare = null; function gauss() { if (spare != null) { const s = spare; spare = null; return s; } let a, b, s; do { a = Math.random() * 2 - 1; b = Math.random() * 2 - 1; s = a * a + b * b; } while (!s || s >= 1); const m = Math.sqrt(-2 * Math.log(s) / s); spare = b * m; return a * m; }

console.log(`control, no trading: pot ends at ${(run(300, 300, 3000) * 100).toFixed(1)}%`);
for (const [dur, lock] of [[300, 0], [300, 60], [900, 60], [3600, 60]]) {
  const v = run(dur, lock, dur > 1000 ? 600 : 3000);
  console.log(`${dur / 60} min window, trading closes ${lock}s early: pot ends at ${(v * 100).toFixed(1)}% of what stakers put in (${((v - 1) * 100).toFixed(1)}%)`);
}
