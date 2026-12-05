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
    // engineering paper: minor squares every 12 px, a heavier line every fifth
    const step = 12;
    for (let i = 0, x = 0; x <= W; i++, x += step) {
      g.strokeStyle = i % 5 === 0 ? col("--grid-major") : col("--grid");
      g.lineWidth = 1; g.beginPath(); g.moveTo(Math.round(x) + 0.5, 0); g.lineTo(Math.round(x) + 0.5, H); g.stroke();
    }
    for (let i = 0, y = H; y >= 0; i++, y -= step) {
      g.strokeStyle = i % 5 === 0 ? col("--grid-major") : col("--grid");
      g.beginPath(); g.moveTo(0, Math.round(y) + 0.5); g.lineTo(W, Math.round(y) + 0.5); g.stroke();
    }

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
    if (startPx && thr) { lo = Math.min(lo, startPx * (1 - thr * 1.2)); hi = Math.max(hi, startPx * (1 + thr * 1.2)); }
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
      g.strokeStyle = col("--flinch"); g.lineWidth = 1.5;
      for (const y of [yU, yD]) { g.beginPath(); g.moveTo(X(startTs), y); g.lineTo(X(t1), y); g.stroke(); }
      g.strokeStyle = col("--muted"); g.lineWidth = 1; g.setLineDash([2, 4]);
      g.beginPath(); g.moveTo(X(startTs), Y(startPx)); g.lineTo(X(t1), Y(startPx)); g.stroke(); g.setLineDash([]);
      g.fillStyle = col("--flinch"); g.font = "700 15px 'Big Shoulders Display', sans-serif";
      g.fillText(`+${(thr * 100).toFixed(3)}%`, X(t1) - 66, yU - 6);
      g.fillText(`−${(thr * 100).toFixed(3)}%`, X(t1) - 66, yD + 17);
      g.strokeStyle = col("--ink"); g.lineWidth = 1.5; g.beginPath(); g.moveTo(X(startTs), T); g.lineTo(X(startTs), H - B); g.stroke();
      g.fillStyle = col("--muted"); g.font = "13px Archivo, sans-serif"; g.fillText("start", X(startTs) + 5, H - B - 4);
    }
    // the pen arm
    if (now < t1) {
      g.strokeStyle = col("--muted"); g.lineWidth = 1;
      g.beginPath(); g.moveTo(X(now) + 0.5, 0); g.lineTo(X(now) + 0.5, H); g.stroke();
    }
    // trace: coloured by whether it sits outside the band
    g.lineWidth = 2.2; g.lineJoin = "round"; g.lineCap = "round";
    for (let i = 1; i < vis.length; i++) {
      const a = vis[i - 1], b = vis[i];
      const out = !!(startPx && thr && startTs != null && b.t > startTs && Math.abs(b.p / startPx - 1) >= thr);
      const pre = startTs != null && b.t <= startTs;
      g.strokeStyle = pre ? col("--muted") : out ? col("--flinch") : col("--freeze");
      g.beginPath(); g.moveTo(X(a.t), Y(a.p)); g.lineTo(X(b.t), Y(b.p)); g.stroke();
    }
    const last = vis[vis.length - 1];
    // pen tip
    const px = X(last.t), py = Y(last.p);
    g.fillStyle = col("--flinch");
    g.beginPath(); g.moveTo(px, py); g.lineTo(px + 9, py - 5); g.lineTo(px + 9, py + 5); g.closePath(); g.fill();
  });

  return (
    <div className="seismo" ref={box}>
      <canvas ref={ref} role="img" aria-label="Live price with the round's threshold band" />
    </div>
  );
}
