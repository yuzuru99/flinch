// pm-AMM pool math used by the keeper's price keeper (mirrors the program's curve).
// x = L(uΦ(u)+φ(u)−u), y = L(uΦ(u)+φ(u)), u = (y−x)/L, price(YES) = Φ(u), L = L0·√(T−t).
const { capitalPhi, phi, i80f48ToNumber } = require("@pm-amm/sdk/math");

const FEE = 0.02;
const base = (u) => u * capitalPhi(u) + phi(u);

function state(m, now) {
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const x = i80f48ToNumber(m.reserveYes) * scale;
  const y = i80f48ToNumber(m.reserveNo) * scale;
  return { x, y, L: lEff, price: lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5, secondsLeft: Math.max(endTs - now, 0) };
}

function invPhi(p) {
  let lo = -8, hi = 8;
  for (let i = 0; i < 100; i++) { const mid = (lo + hi) / 2; if (capitalPhi(mid) < p) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

/**
 * USDC (raw, fee included) to spend so the YES price moves to `target`, and the direction; also the
 * equivalent fee-free token swap (YES→NO or NO→YES) and how many tokens it takes.
 * Buying YES adds NO to the pool: y' = L·base(u*). Buying NO adds YES: x' = L·(base(u*) − u*).
 */
function tradeToPrice(s, target) {
  const u = invPhi(target);
  if (target > s.price) {
    const d = Math.max(0, s.L * base(u) - s.y);
    // same move with tokens: NO in for YES out (fee-free), d NO tokens
    return { dir: "usdcToYes", amount: Math.ceil(d / (1 - FEE)), tokenDir: "noToYes", tokens: Math.ceil(d) };
  }
  const d = Math.max(0, s.L * (base(u) - u) - s.x);
  return { dir: "usdcToNo", amount: Math.ceil(d / (1 - FEE)), tokenDir: "yesToNo", tokens: Math.ceil(d) };
}

const normCdf = (z) => capitalPhi(z);

/**
 * Fair probability that |final move| >= thr, given the move so far and seconds left.
 * Volatility is the one implied by the round's own threshold (thr was set as the median absolute
 * 5-minute move), so a fresh round is exactly 50% and the model never disagrees with the opener.
 */
function fairFlinch(move, thr, secondsLeft, duration = 300) {
  if (secondsLeft <= 0) return Math.abs(move) >= thr ? 1 : 0;
  const sd = (thr / 0.6745) * Math.sqrt(secondsLeft / duration);
  return normCdf((-thr - move) / sd) + 1 - normCdf((thr - move) / sd);
}

module.exports = { state, invPhi, tradeToPrice, fairFlinch, FEE };
