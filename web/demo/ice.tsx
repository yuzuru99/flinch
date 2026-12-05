// Dev-only prototype: a simulated BTC round at 8x speed (not part of the production build).
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import IceChart from "../src/IceChart";
import "../src/index.css";
import { stamp as stampSfx, renderTrack } from "../src/lib/sfx";
(window as unknown as { renderTrack: typeof renderTrack }).renderTrack = renderTrack;

const SPEED = Number(new URLSearchParams(location.search).get("speed") || 8);
const DUR = 300, THR = 0.0026, P0 = 97000;
const T0 = 1_800_000_000;
// scripted path of the move (fraction of thr) over the round: calm, drift up, creak at the edge, break, fall back
const KEYS: [number, number][] = [[-60, 0.05], [0, 0], [40, 0.15], [90, -0.2], [130, 0.35], [165, 0.78], [185, 0.93], [200, 0.88], [212, 1.18], [235, 1.32], [260, 0.9], [285, 1.08], [300, 1.12]];
function path(t: number) {
  for (let i = 1; i < KEYS.length; i++) if (t <= KEYS[i][0]) {
    const [a, va] = KEYS[i - 1], [b, vb] = KEYS[i];
    return va + (vb - va) * (t - a) / (b - a);
  }
  return KEYS[KEYS.length - 1][1];
}
let seed = 7; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5);
const ALL = Array.from({ length: 420 }, (_, i) => {
  const t = T0 - 60 + i;
  return { t, p: P0 * (1 + THR * (path(t - T0) + rnd() * 0.06)) };
});

function App() {
  const [now, setNow] = useState(T0 - 50);
  useEffect(() => {
    const start = performance.now();
    const id = setInterval(() => setNow(T0 - 50 + ((performance.now() - start) / 1000) * SPEED), 100);
    return () => clearInterval(id);
  }, []);
  const ended = now >= T0 + DUR + 2;
  useEffect(() => { if (ended) stampSfx("flinch"); }, [ended]);
  const ticks = ALL.filter((k) => k.t <= Math.min(now, T0 + DUR));
  const left = Math.max(0, T0 + DUR - now);
  const last = ticks[ticks.length - 1];
  const move = last ? last.p / P0 - 1 : 0;
  return (
    <main style={{ maxWidth: 1100, margin: "24px auto", padding: "0 16px" }}>
      <section className="recorder">
        <div className="qrow">
          <h1>{ended ? "Round 412 flinched. Next round in a few seconds." : `Will BTC move ${(THR * 100).toFixed(3)}% either way before 14:35?`}</h1>
          <div className="counter"><span>{ended ? "0:00" : `${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, "0")}`}</span></div>
        </div>
        <div className="strip">
          <IceChart ticks={ticks} startTs={T0} endTs={T0 + DUR} startPx={P0} thr={THR} now={Math.min(now, T0 + DUR + 1)} />
          {ended && <div className="verdict flinch">Flinched</div>}
        </div>
        <dl className="readout">
          <div><dt>start</dt><dd>${P0.toLocaleString()}</dd></div>
          <div><dt>last</dt><dd>{last ? `$${last.p.toFixed(0)}` : "–"}</dd></div>
          <div className={Math.abs(move) >= THR ? "fl" : "fz"}><dt>move</dt><dd>{`${move >= 0 ? "+" : "−"}${Math.abs(move * 100).toFixed(3)}%`}</dd></div>
        </dl>
      </section>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
