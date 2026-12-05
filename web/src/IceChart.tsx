import { useEffect, useRef } from "react";
import type { Tick } from "./lib/data";
import { creak, shatter } from "./lib/sfx";

/**
 * "Thin ice": the band between the two lines is a sheet of ice. The price is a crack running
 * through it; branches grow as the move gets bigger, frost thickens as the clock runs, the edge
 * creaks when the price gets close, and the sheet shatters where the price breaks through.
 * Runs at display rate with a locally interpolated clock so the pen glides instead of stepping.
 */
type Props = { ticks: Tick[]; startTs: number | null; endTs: number | null; closeTs?: number | null; startPx: number | null; thr: number | null; now: number };

type Shard = { x: number; y: number; vx: number; vy: number; r: number; a: number; va: number; born: number; pts: number[] };
type Impact = { x: number; y: number; up: boolean; born: number; t: number };

// small deterministic PRNG so cracks and frost don't flicker between frames
function rng(seed: number) {
  let s = (seed >>> 0) || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}
const easeOut = (x: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);

export default function IceChart(props: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const live = useRef(props);
  live.current = props;

  useEffect(() => {
    const cv = ref.current, wrap = box.current;
    if (!cv || !wrap) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf = 0;
    const frost = document.createElement("canvas");
    let frostKey = "";
    let shards: Shard[] = [];
    let impacts: Impact[] = [];
    let round: number | null | undefined = undefined;
    let shakeAt = -1e9, nextCreak = 0, lastBoom = -1e9;
    // clock interpolation between prop updates
    let propNow = live.current.now, propAt = performance.now(), speed = 1;
    // tail interpolation: the newest tick slides in from the previous one
    let tailKey = -1, tailFrom = { t: 0, p: 0 }, tailAt = 0;
    // smoothed y-range
    let yLo = NaN, yHi = NaN;
    let cssAt = -1e9, css = getComputedStyle(document.documentElement);

    const draw = (ts: number) => {
      raf = requestAnimationFrame(draw);
      const { ticks, startTs, endTs, closeTs, startPx, thr } = live.current;
      if (live.current.now !== propNow) {
        const d = live.current.now - propNow, dt = (ts - propAt) / 1000;
        if (d > 0 && dt > 0.05 && d < 30) speed = speed * 0.6 + Math.min(40, d / dt) * 0.4;
        propNow = live.current.now; propAt = ts;
      }
      const now = propNow + Math.min(((ts - propAt) / 1000) * speed, Math.max(1, speed * 0.6));

      if (ts - cssAt > 1000) { css = getComputedStyle(document.documentElement); cssAt = ts; }
      const col = (n: string) => css.getPropertyValue(n).trim();
      const dark = (matchMedia("(prefers-color-scheme: dark)").matches && document.documentElement.dataset.theme !== "light") || document.documentElement.dataset.theme === "dark";
      const W = wrap.clientWidth, H = wrap.clientHeight, dpr = window.devicePixelRatio || 1;
      if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
        cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
        cv.style.width = `${W}px`; cv.style.height = `${H}px`;
      }
      const g = cv.getContext("2d")!;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);

      // paper
      const step = 12;
      g.lineWidth = 1;
      for (let i = 0, x = 0; x <= W; i++, x += step) { g.strokeStyle = i % 5 ? col("--grid") : col("--grid-major"); g.beginPath(); g.moveTo(Math.round(x) + 0.5, 0); g.lineTo(Math.round(x) + 0.5, H); g.stroke(); }
      for (let i = 0, y = H; y >= 0; i++, y -= step) { g.strokeStyle = i % 5 ? col("--grid") : col("--grid-major"); g.beginPath(); g.moveTo(0, Math.round(y) + 0.5); g.lineTo(W, Math.round(y) + 0.5); g.stroke(); }

      const t1 = endTs ?? now + 60;
      const t0 = startTs != null ? startTs - 45 : now - 300;
      const tNow = Math.min(now, t1);
      const raw = ticks.filter((x) => x.t >= t0 && x.t <= t1 + 1);
      if (!raw.length) {
        g.fillStyle = col("--muted"); g.font = "14px Archivo, sans-serif"; g.fillText("Waiting for prices…", 16, H / 2);
        return;
      }
      if (round !== startTs) { round = startTs; impacts = []; shards = []; yLo = NaN; tailKey = -1; }

      // slide the newest tick in
      const lastRaw = raw[raw.length - 1];
      if (lastRaw.t !== tailKey) {
        const prev = raw.length > 1 ? raw[raw.length - 2] : lastRaw;
        tailFrom = tailKey < 0 ? lastRaw : { t: prev.t, p: prev.p };
        tailKey = lastRaw.t; tailAt = ts;
      }
      const k = reduce ? 1 : easeOut((ts - tailAt) / 450);
      const vis = raw.slice(0, -1).concat([{ t: tailFrom.t + (lastRaw.t - tailFrom.t) * k, p: tailFrom.p + (lastRaw.p - tailFrom.p) * k }]);

      const ref0 = startPx ?? vis[0].p;
      let lo = Math.min(...vis.map((x) => x.p)), hi = Math.max(...vis.map((x) => x.p));
      if (startPx && thr) { lo = Math.min(lo, startPx * (1 - thr * 1.25)); hi = Math.max(hi, startPx * (1 + thr * 1.25)); }
      const pad = (hi - lo) * 0.08 || ref0 * 0.0005;
      lo -= pad; hi += pad;
      if (Number.isNaN(yLo) || reduce) { yLo = lo; yHi = hi; } else { yLo += (lo - yLo) * 0.12; yHi += (hi - yHi) * 0.12; }
      const L = 8, R = 8, T = 10, B = 10;
      const X = (t: number) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
      const Y = (p: number) => T + (1 - (p - yLo) / (yHi - yLo)) * (H - T - B);

      const hasBand = !!(startPx && thr && startTs != null);
      const yU = hasBand ? Y(startPx! * (1 + thr!)) : 0, yD = hasBand ? Y(startPx! * (1 - thr!)) : 0;
      const x0 = hasBand ? X(startTs!) : 0, x1 = X(t1);
      const inRound = vis.filter((x) => startTs != null && x.t > startTs);
      const moveOf = (p: number) => (startPx ? p / startPx - 1 : 0);
      const last = vis[vis.length - 1];
      const prox = hasBand && inRound.length ? Math.abs(moveOf(last.p)) / thr! : 0;
      const progress = hasBand ? Math.min(1, Math.max(0, (tNow - startTs!) / Math.max(1, t1 - startTs!))) : 0;
      const running = hasBand && now < t1;
      const iceScale = hasBand ? Math.max(0.45, Math.min(1, (yD - yU) / 240, (x1 - x0) / 700)) : 1;

      // where the price got out of the band: the ice breaks there (positions follow the y-range)
      if (hasBand) {
        let wasOut = false, n = 0;
        for (const kk of inRound) {
          const out = Math.abs(moveOf(kk.p)) >= thr!;
          if (out && !wasOut) {
            const up = moveOf(kk.p) > 0;
            if (n < impacts.length) { impacts[n].x = X(kk.t); impacts[n].y = up ? yU : yD; }
            else {
              // only a break that just happened explodes; older ones (page opened mid-round) are drawn settled
              const fresh = now - kk.t < 3;
              impacts.push({ x: X(kk.t), y: up ? yU : yD, up, born: fresh ? ts : -1e9, t: kk.t });
              // price chattering on the line: draw every break, but only explode once in a while
              if (fresh && ts - lastBoom > 1200) {
                lastBoom = ts;
                shakeAt = ts;
                shatter();
                if (!reduce) {
                  const r = rng(Math.round(kk.t * 7));
                  for (let i = 0; i < 46; i++) {
                    const ang = (up ? -1 : 1) * (Math.PI / 2) + (r() - 0.5) * 2.6;
                    const sp = 2 + r() * 7;
                    const sz = 3 + r() * 11, pts: number[] = [];
                    const sides = 3 + Math.floor(r() * 3);
                    for (let s = 0; s < sides; s++) { const a = (s / sides) * Math.PI * 2 + r() * 0.8; const rr = sz * (0.5 + r() * 0.6); pts.push(Math.cos(a) * rr, Math.sin(a) * rr); }
                    shards.push({ x: X(kk.t) + (r() - 0.5) * 16, y: up ? yU : yD, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, r: sz, a: r() * 6, va: (r() - 0.5) * 0.35, born: ts, pts });
                  }
                }
              }
            }
            n++;
          }
          wasOut = out;
        }
      }

      // creak: the sheet trembles and sings when the price is close to the edge (and still inside)
      const near = running && prox > 0.7 && prox < 1;
      if (near && ts > nextCreak) {
        creak((prox - 0.7) / 0.3);
        nextCreak = ts + 1700 - 1300 * ((prox - 0.7) / 0.3) + Math.random() * 500;
      }
      const sinceShake = (ts - shakeAt) / 1000;
      let jx = 0, jy = 0;
      if (!reduce) {
        if (near) { const a = (prox - 0.7) * 8; jx += Math.sin(ts / 21) * a; jy += Math.cos(ts / 29) * a * 0.5; }
        if (sinceShake < 0.45) { const a = 9 * (1 - sinceShake / 0.45); jx += Math.sin(ts / 9) * a; jy += Math.cos(ts / 13) * a * 0.6; }
      }
      wrap.style.transform = jx || jy ? `translate(${jx.toFixed(2)}px, ${jy.toFixed(2)}px)` : "";

      if (hasBand) {
        const w = x1 - x0, h = yD - yU;
        // the ice slab: a bluish sheet with a bevelled edge so it reads as a solid object
        const ice = g.createLinearGradient(0, yU, 0, yD);
        if (dark) { ice.addColorStop(0, "rgba(110,200,220,0.42)"); ice.addColorStop(0.18, "rgba(70,150,175,0.26)"); ice.addColorStop(0.82, "rgba(70,150,175,0.26)"); ice.addColorStop(1, "rgba(110,200,220,0.42)"); }
        else { ice.addColorStop(0, "rgba(150,212,232,1)"); ice.addColorStop(0.16, "rgba(196,232,244,1)"); ice.addColorStop(0.84, "rgba(196,232,244,1)"); ice.addColorStop(1, "rgba(150,212,232,1)"); }
        g.fillStyle = ice;
        g.fillRect(x0, yU, w, h);

        g.save();
        g.beginPath(); g.rect(x0, yU, w, h); g.clip();
        // moving glints
        if (!reduce) {
          const sheen = dark ? 0.09 : 0.45;
          for (let i = 0; i < 3; i++) {
            const span = w + h + 200;
            const sx = x0 - h - 100 + ((ts / (38 + i * 17) + i * span / 3) % span);
            const bw = 26 + i * 22;
            const gr = g.createLinearGradient(sx, 0, sx + bw, 0);
            gr.addColorStop(0, "rgba(255,255,255,0)"); gr.addColorStop(0.5, `rgba(255,255,255,${sheen})`); gr.addColorStop(1, "rgba(255,255,255,0)");
            g.fillStyle = gr;
            g.beginPath(); g.moveTo(sx, yU); g.lineTo(sx + bw, yU); g.lineTo(sx + bw - h * 0.6, yD); g.lineTo(sx - h * 0.6, yD); g.closePath(); g.fill();
          }
        }

        // frost + trapped bubbles, cached until the slab moves
        const key = `${Math.round(x0)}|${Math.round(x1)}|${Math.round(yU)}|${Math.round(yD)}|${startTs}|${dark}|${W}|${H}`;
        if (key !== frostKey) {
          frostKey = key;
          frost.width = Math.max(1, Math.round(W * dpr)); frost.height = Math.max(1, Math.round(H * dpr));
          const f = frost.getContext("2d")!;
          f.setTransform(dpr, 0, 0, dpr, 0, 0);
          f.clearRect(0, 0, W, H);
          const r = rng((startTs || 1) * 13);
          f.strokeStyle = dark ? "rgba(215,245,252,0.75)" : "rgba(255,255,255,1)";
          f.lineWidth = 1;
          const feather = (x: number, y: number, ang: number, len: number, depth: number) => {
            const x2 = x + Math.cos(ang) * len, y2 = y + Math.sin(ang) * len;
            f.beginPath(); f.moveTo(x, y); f.lineTo(x2, y2); f.stroke();
            if (depth > 0) for (let i = 1; i <= 3; i++) {
              const px = x + (x2 - x) * (i / 4), py = y + (y2 - y) * (i / 4);
              feather(px, py, ang + 0.8, len * 0.4, depth - 1);
              feather(px, py, ang - 0.8, len * 0.4, depth - 1);
            }
          };
          const n = Math.round(w / 11);
          for (let i = 0; i < n; i++) {
            const x = x0 + r() * w;
            feather(x, yU + 1, Math.PI / 2 + (r() - 0.5) * 1.0, 12 + r() * h * 0.22, 2);
            feather(x, yD - 1, -Math.PI / 2 + (r() - 0.5) * 1.0, 12 + r() * h * 0.22, 2);
          }
          f.fillStyle = dark ? "rgba(220,248,255,0.35)" : "rgba(255,255,255,0.85)";
          f.strokeStyle = dark ? "rgba(150,210,225,0.4)" : "rgba(110,175,195,0.45)";
          for (let i = 0; i < Math.round(w / 9); i++) {
            const x = x0 + r() * w, y = yU + h * (0.2 + r() * 0.6), rr = 0.8 + r() * r() * 3.2;
            f.beginPath(); f.arc(x, y, rr, 0, Math.PI * 2); f.fill(); if (rr > 2) f.stroke();
          }
        }
        g.globalAlpha = 0.3 + 0.7 * progress;
        g.drawImage(frost, 0, 0, W, H);
        g.globalAlpha = 1;
        g.restore();

        // bevel: bright top lip, shaded bottom lip
        g.fillStyle = dark ? "rgba(200,240,250,0.35)" : "rgba(255,255,255,0.95)";
        g.fillRect(x0, yU + 1, w, 3);
        g.fillStyle = dark ? "rgba(0,0,0,0.35)" : "rgba(70,140,165,0.35)";
        g.fillRect(x0, yD - 4, w, 3);

        // edges: the ice's rim in red ink, broken where the price got out
        for (const [y, up] of [[yU, true], [yD, false]] as const) {
          const gaps = impacts.filter((e) => e.up === up).map((e) => e.x).sort((a, b) => a - b);
          g.strokeStyle = col("--flinch"); g.lineWidth = 2.5;
          g.beginPath();
          let x = x0;
          for (const gx of gaps) { g.moveTo(x, y); g.lineTo(Math.max(x, gx - 16), y); x = gx + 16; }
          g.moveTo(Math.min(x, x1), y); g.lineTo(x1, y); g.stroke();
        }

        // hairline cracks spreading from the rim nearest the price when it gets close
        if (near && inRound.length) {
          const up = moveOf(last.p) > 0, y = up ? yU : yD, cx = X(last.t);
          const r = rng(Math.floor(now) * 31 + (up ? 1 : 2));
          g.strokeStyle = dark ? "rgba(230,250,255,0.85)" : "rgba(25,80,98,0.7)"; g.lineWidth = 1.1;
          const n = Math.round((prox - 0.7) * 34);
          const grow = easeOut((now % 1));
          for (let i = 0; i < n; i++) {
            let x = cx - 50 + r() * 70, yy = y;
            g.beginPath(); g.moveTo(x, yy);
            for (let s = 0; s < 5; s++) { x += (r() - 0.5) * 12; yy += (up ? 1 : -1) * (3 + r() * 7) * prox * (s < 4 ? 1 : grow); g.lineTo(x, yy); }
            g.stroke();
          }
        }
      }

      // before the round: plain ink on paper
      g.lineJoin = "round"; g.lineCap = "round";
      g.strokeStyle = col("--muted"); g.lineWidth = 1.6;
      g.beginPath();
      vis.filter((kk) => startTs == null || kk.t <= startTs + 1).forEach((kk, i) => (i ? g.lineTo(X(kk.t), Y(kk.p)) : g.moveTo(X(kk.t), Y(kk.p))));
      g.stroke();

      // the crack: the price's path through the ice, with branches that spread out over time
      if (inRound.length > 1) {
        if (hasBand) {
          g.save();
          g.beginPath(); g.rect(x0, yU, x1 - x0, yD - yU); g.clip();
          for (let i = 3; i < inRound.length; i += 4) {
            const kk = inRound[i];
            const m = Math.abs(moveOf(kk.p)) / thr!;
            if (m >= 1) continue;
            const r = rng(Math.round(kk.t * 97));
            const grow = reduce ? 1 : easeOut((now - kk.t) / 2.5);
            const len = (10 + 70 * Math.pow(m, 1.4)) * grow * iceScale;
            const dir = moveOf(kk.p) >= 0 ? -1 : 1;
            const branch = (x: number, y: number, ang: number, len: number, wdt: number, depth: number) => {
              g.lineWidth = wdt; g.beginPath(); g.moveTo(x, y);
              for (let s = 0; s < 4; s++) {
                x += Math.cos(ang) * (len / 4); y += Math.sin(ang) * (len / 4);
                g.lineTo(x, y); ang += (r() - 0.5) * 0.8;
                if (depth > 0 && s === 1 && r() < 0.7) { g.stroke(); branch(x, y, ang + (r() < 0.5 ? 0.7 : -0.7), len * 0.5, wdt * 0.7, depth - 1); g.lineWidth = wdt; g.beginPath(); g.moveTo(x, y); }
              }
              g.stroke();
            };
            g.strokeStyle = dark ? "rgba(225,248,255,0.75)" : "rgba(20,75,92,0.62)";
            branch(X(kk.t), Y(kk.p), dir * (Math.PI / 2) + (r() - 0.5) * 1.6, len, 1.3, 1);
            g.strokeStyle = dark ? "rgba(225,248,255,0.45)" : "rgba(20,75,92,0.35)";
            branch(X(kk.t), Y(kk.p), -dir * (Math.PI / 2) + (r() - 0.5) * 1.6, len * 0.4, 0.9, 0);
          }
          g.restore();
        }
        const path = () => { g.beginPath(); inRound.forEach((kk, i) => (i ? g.lineTo(X(kk.t), Y(kk.p)) : g.moveTo(X(kk.t), Y(kk.p)))); };
        g.strokeStyle = dark ? "rgba(0,0,0,0.6)" : "rgba(15,60,75,0.4)"; g.lineWidth = 6; path(); g.stroke();
        for (let i = 1; i < inRound.length; i++) {
          const a = inRound[i - 1], b = inRound[i];
          const out = hasBand && Math.abs(moveOf(b.p)) >= thr!;
          g.strokeStyle = out ? col("--flinch") : col("--freeze"); g.lineWidth = 2.6;
          g.beginPath(); g.moveTo(X(a.t), Y(a.p)); g.lineTo(X(b.t), Y(b.p)); g.stroke();
        }
        g.strokeStyle = dark ? "rgba(235,252,255,0.6)" : "rgba(255,255,255,0.95)"; g.lineWidth = 0.9;
        g.save(); g.translate(0, -1.5); path(); g.stroke(); g.restore();
      }

      // impacts: a hole punched in the rim, a flash, and a star of cracks that runs into the sheet
      // a big star only for breaks at least 20 s apart on the same side; the rest just tear the rim
      const lastStar = { up: -1e12, down: -1e12 };
      let lastTear = -1e12;
      const lastStarX: Record<string, number> = {};
      if (hasBand) for (const e of impacts) {
        const side = e.up ? "up" : "down";
        const star = e.t - lastStar[side] >= 20 && e.x - (lastStarX[side] ?? -1e9) >= 110;
        if (star) { lastStar[side] = e.t; lastStarX[side] = e.x; }
        if (!star && e.x - lastTear < 14) continue;
        lastTear = e.x;
        const age = (ts - e.born) / 1000;
        const gr = reduce ? 1 : easeOut(age / 0.5);
        const r = rng(Math.round(e.t) * 7 + (e.up ? 7 : 9));
        const inward = e.up ? 1 : -1;
        if (age < 0.6 && !reduce) {
          const fl = g.createRadialGradient(e.x, e.y, 0, e.x, e.y, 30 + 160 * gr);
          fl.addColorStop(0, `rgba(255,255,255,${0.95 * (1 - age / 0.6)})`);
          fl.addColorStop(1, "rgba(255,255,255,0)");
          g.fillStyle = fl; g.fillRect(e.x - 200, e.y - 200, 400, 400);
        }
        if (star) {
        g.save();
        g.beginPath(); g.rect(x0, yU, x1 - x0, yD - yU); g.clip();
        // dark chipped hole
        g.fillStyle = dark ? "rgba(8,12,10,0.9)" : "rgba(40,95,115,0.55)";
        g.beginPath(); g.moveTo(e.x - 18, e.y);
        for (let s = 0; s <= 8; s++) g.lineTo(e.x - 18 + s * 4.5, e.y + inward * (s % 2 ? 6 + r() * 12 : 2 + r() * 4) * gr);
        g.closePath(); g.fill();
        // radial cracks
        for (let i = 0; i < 12; i++) {
          let a = inward * (Math.PI / 2) + (i / 11 - 0.5) * 2.9 + (r() - 0.5) * 0.25;
          let x = e.x, y = e.y;
          const len = (35 + r() * 85) * gr * iceScale;
          g.strokeStyle = dark ? "rgba(235,252,255,0.7)" : "rgba(15,65,82,0.75)";
          g.lineWidth = i % 3 ? 1 : 1.8;
          g.beginPath(); g.moveTo(x, y);
          for (let s = 0; s < 6; s++) { x += Math.cos(a) * (len / 6); y += Math.sin(a) * (len / 6); g.lineTo(x, y); a += (r() - 0.5) * 0.6; }
          g.stroke();
        }
        // fracture rings
        g.lineWidth = 0.9; g.strokeStyle = dark ? "rgba(235,252,255,0.6)" : "rgba(15,65,82,0.5)";
        for (const rad of [24, 52]) {
          g.beginPath();
          for (let s = 0; s <= 14; s++) {
            const a = inward * (Math.PI / 2) + (s / 14 - 0.5) * 2.9, rr = (rad + r() * 8) * gr * iceScale;
            const x = e.x + Math.cos(a) * rr, y = e.y + Math.sin(a) * rr;
            s ? g.lineTo(x, y) : g.moveTo(x, y);
          }
          g.stroke();
        }
        g.restore();
        }
        // jagged red tear in the rim
        g.strokeStyle = col("--flinch"); g.lineWidth = 2;
        g.beginPath(); g.moveTo(e.x - 16, e.y);
        for (let s = 1; s <= 6; s++) g.lineTo(e.x - 16 + s * (32 / 6), e.y + (s % 2 ? inward * 7 : -inward * 3) * gr);
        g.stroke();
      }

      if (hasBand) {
        g.fillStyle = col("--flinch"); g.font = "700 15px 'Big Shoulders Display', sans-serif";
        g.fillText(`+${(thr! * 100).toFixed(3)}%`, x1 - 66, yU - 7);
        g.fillText(`−${(thr! * 100).toFixed(3)}%`, x1 - 66, yD + 18);
        g.strokeStyle = col("--ink"); g.lineWidth = 1.5; g.beginPath(); g.moveTo(x0, T); g.lineTo(x0, H - B); g.stroke();
        g.fillStyle = col("--muted"); g.font = "13px Archivo, sans-serif"; g.fillText("start", x0 + 5, H - B - 4);
        // entry cutoff: the last stretch of the round is locked (no buying or selling)
        if (closeTs != null && closeTs < t1) {
          const xc = X(closeTs);
          g.save();
          g.beginPath(); g.rect(xc, yU, x1 - xc, yD - yU); g.clip();
          g.fillStyle = dark ? "rgba(0,0,0,0.22)" : "rgba(27,31,25,0.06)"; g.fillRect(xc, yU, x1 - xc, yD - yU);
          g.strokeStyle = dark ? "rgba(227,233,223,0.13)" : "rgba(27,31,25,0.14)"; g.lineWidth = 1;
          for (let x = xc - (yD - yU); x < x1; x += 9) { g.beginPath(); g.moveTo(x, yD); g.lineTo(x + (yD - yU), yU); g.stroke(); }
          g.restore();
          g.strokeStyle = col("--ink"); g.lineWidth = 1.5; g.setLineDash([5, 4]);
          g.beginPath(); g.moveTo(xc + 0.5, T); g.lineTo(xc + 0.5, H - B); g.stroke(); g.setLineDash([]);
          g.fillStyle = col("--muted"); g.font = "13px Archivo, sans-serif";
          const lbl = now >= closeTs ? "entries closed" : "entries close";
          const w = g.measureText(lbl).width;
          g.fillText(lbl, xc - w - 5 > x0 + 50 ? xc - w - 5 : xc + 5, H - B - 4);
        }
      }

      // pen arm + tip
      if (now < t1) { g.strokeStyle = col("--muted"); g.lineWidth = 1; g.beginPath(); g.moveTo(X(now) + 0.5, 0); g.lineTo(X(now) + 0.5, H); g.stroke(); }
      const px = X(last.t), py = Y(last.p);
      if (running && !reduce) {
        const pulse = 4 + 3 * Math.sin(ts / 160);
        g.fillStyle = prox >= 1 ? "rgba(211,52,31,0.22)" : dark ? "rgba(120,220,230,0.25)" : "rgba(23,112,124,0.2)";
        g.beginPath(); g.arc(px, py, 6 + pulse, 0, Math.PI * 2); g.fill();
      }
      g.fillStyle = col("--flinch");
      g.beginPath(); g.moveTo(px, py); g.lineTo(px + 10, py - 6); g.lineTo(px + 10, py + 6); g.closePath(); g.fill();

      // flying shards from a fresh break
      if (shards.length) {
        const alive: Shard[] = [];
        for (const s of shards) {
          const age = (ts - s.born) / 1000;
          if (age > 1.6) continue;
          s.x += s.vx; s.y += s.vy; s.vy += 0.28; s.vx *= 0.985; s.a += s.va;
          g.save(); g.translate(s.x, s.y); g.rotate(s.a); g.globalAlpha = Math.max(0, 1 - Math.pow(age / 1.6, 2));
          const sg = g.createLinearGradient(-s.r, -s.r, s.r, s.r);
          sg.addColorStop(0, dark ? "rgba(235,252,255,0.95)" : "rgba(255,255,255,1)");
          sg.addColorStop(1, dark ? "rgba(110,190,210,0.8)" : "rgba(150,210,230,0.95)");
          g.fillStyle = sg; g.strokeStyle = dark ? "rgba(255,255,255,0.8)" : "rgba(40,100,120,0.8)"; g.lineWidth = 1;
          g.beginPath(); for (let i = 0; i < s.pts.length; i += 2) (i ? g.lineTo(s.pts[i], s.pts[i + 1]) : g.moveTo(s.pts[i], s.pts[i + 1])); g.closePath(); g.fill(); g.stroke();
          g.restore();
          alive.push(s);
        }
        shards = alive;
      }
    };
    raf = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(raf); wrap.style.transform = ""; };
  }, []);

  return (
    <div className="seismo" ref={box}>
      <canvas ref={ref} role="img" aria-label="Live price as a crack through a sheet of ice between the two lines" />
    </div>
  );
}
