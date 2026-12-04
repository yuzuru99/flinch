import { useEffect, useRef } from "react";
import type { Tick } from "./lib/data";

/** Live price trace with the ±threshold band around the round's start price. */
export default function Seismo(props: { ticks: Tick[]; startTs: number | null; endTs: number | null; startPx: number | null; thr: number | null; now: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const cv = ref.current, wrap = box.current;
    if (!cv || !wrap) return;
    const css = getComputedStyle(document.documentElement);
    const col = (n: string) => css.getPropertyValue(n).trim();
    const W = wrap.clientWidth, H = wrap.clientHeight, dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    cv.style.width = `${W}px`; cv.style.height = `${H}px`;
    const g = cv.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    const { ticks, startTs, endTs, startPx, thr, now } = props;
    const t1 = endTs ?? now + 60;
    const t0 = startTs != null ? startTs - 45 : now - 300;
    const vis = ticks.filter((x) => x.t >= t0 && x.t <= Math.min(now, t1) + 1);
    if (!vis.length) {
      g.fillStyle = col("--muted"); g.font = "14px var(--sans)";
      g.fillText("Waiting for prices…", 16, H / 2);
      return;
    }
    const ref0 = startPx ?? vis[0].p;
    let lo = Math.min(...vis.map((x) => x.p)), hi = Math.max(...vis.map((x) => x.p));
    if (startPx && thr) { lo = Math.min(lo, startPx * (1 - thr * 1.6)); hi = Math.max(hi, startPx * (1 + thr * 1.6)); }
    const pad = (hi - lo) * 0.08 || ref0 * 0.0005;
    lo -= pad; hi += pad;
    const L = 8, R = 8, T = 10, B = 10;
    const X = (t: number) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
    const Y = (p: number) => T + (1 - (p - lo) / (hi - lo)) * (H - T - B);

    // band
    if (startPx && thr && startTs != null) {
      const yU = Y(startPx * (1 + thr)), yD = Y(startPx * (1 - thr));
      g.fillStyle = col("--band");
      g.fillRect(X(startTs), yU, X(t1) - X(startTs), yD - yU);
      g.strokeStyle = col("--flinch"); g.lineWidth = 1; g.setLineDash([5, 5]);
      for (const y of [yU, yD]) { g.beginPath(); g.moveTo(X(startTs), y); g.lineTo(X(t1), y); g.stroke(); }
      g.setLineDash([]);
      g.strokeStyle = col("--line-strong"); g.beginPath(); g.moveTo(X(startTs), Y(startPx)); g.lineTo(X(t1), Y(startPx)); g.stroke();
      g.fillStyle = col("--muted"); g.font = "12px var(--sans)";
      g.fillText(`+${(thr * 100).toFixed(3)}%`, X(t1) - 62, yU - 6);
      g.fillText(`−${(thr * 100).toFixed(3)}%`, X(t1) - 62, yD + 15);
      // start marker
      g.strokeStyle = col("--line"); g.beginPath(); g.moveTo(X(startTs), T); g.lineTo(X(startTs), H - B); g.stroke();
    }
    // now marker
    if (now < t1) {
      g.strokeStyle = col("--line"); g.setLineDash([2, 4]);
      g.beginPath(); g.moveTo(X(now), T); g.lineTo(X(now), H - B); g.stroke(); g.setLineDash([]);
    }
    // trace: coloured by whether it sits outside the band
    g.lineWidth = 2.2; g.lineJoin = "round"; g.lineCap = "round";
    for (let i = 1; i < vis.length; i++) {
      const a = vis[i - 1], b = vis[i];
      const out = !!(startPx && thr && startTs != null && b.t > startTs && Math.abs(b.p / startPx - 1) >= thr);
      const pre = startTs != null && b.t <= startTs;
      g.strokeStyle = pre ? col("--muted") : out ? col("--flinch") : col("--ink");
      g.beginPath(); g.moveTo(X(a.t), Y(a.p)); g.lineTo(X(b.t), Y(b.p)); g.stroke();
    }
    const last = vis[vis.length - 1];
    g.fillStyle = col("--ink");
    g.beginPath(); g.arc(X(last.t), Y(last.p), 3.5, 0, Math.PI * 2); g.fill();
  });

  return (
    <div className="seismo" ref={box}>
      <canvas ref={ref} role="img" aria-label="Live price with the round's threshold band" />
    </div>
  );
}
