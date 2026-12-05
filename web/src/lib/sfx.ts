// Synthesised sound effects for the ice chart (no audio files). On by default; the choice is
// remembered per browser. Browsers only allow audio after a tap, so the context starts on the toggle.
let ctx: BaseAudioContext | null = null;
let master: GainNode | null = null;
let noiseBuf: AudioBuffer | null = null;
let on = true;
const KEY = "flinch.sfx";
const listeners = new Set<(v: boolean) => void>();
try { on = localStorage.getItem(KEY) !== "0"; } catch { /* storage blocked */ }

function ensure(): BaseAudioContext | null {
  if (!ctx) {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = 0.7;
    const comp = ctx.createDynamicsCompressor();
    master.connect(comp).connect(ctx.destination);
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  if (ctx.state === "suspended") void (ctx as AudioContext).resume();
  return ctx;
}
// browsers keep audio locked until the visitor interacts with the page: unlock on the first tap, click or key
if (typeof window !== "undefined") {
  const unlock = () => {
    if (!on) return;
    const c = ensure();
    if (c && c.state === "running") ["pointerdown", "keydown", "touchend"].forEach((ev) => window.removeEventListener(ev, unlock));
  };
  ["pointerdown", "keydown", "touchend"].forEach((ev) => window.addEventListener(ev, unlock));
}

export const sfxOn = () => on;
export function setSfx(v: boolean) {
  on = v;
  try { localStorage.setItem(KEY, v ? "1" : "0"); } catch { /* ignore */ }
  if (v) { ensure(); creak(0.8); }
  listeners.forEach((f) => f(v));
}
export function onSfx(f: (v: boolean) => void) { listeners.add(f); return () => { listeners.delete(f); }; }

function ready() { return on && ctx && ctx.state === "running" && master ? ctx : null; }
type W = Window & { __sfxLog?: { kind: string; arg: unknown; at: number }[] };
const log = (kind: string, arg: unknown) => { const w = window as W; if (w.__sfxLog) w.__sfxLog.push({ kind, arg, at: Date.now() }); };

function env(c: BaseAudioContext, t: number, peak: number, attack: number, decay: number) {
  const gn = c.createGain();
  gn.gain.setValueAtTime(0.0001, t);
  gn.gain.exponentialRampToValueAtTime(peak, t + attack);
  gn.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  return gn;
}
function noise(c: BaseAudioContext, t: number, dur: number, type: BiquadFilterType, freq: number, q: number, peak: number) {
  const src = c.createBufferSource(); src.buffer = noiseBuf; src.loop = true;
  const f = c.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
  src.connect(f).connect(env(c, t, peak, 0.004, dur)).connect(master!);
  src.start(t, Math.random() * 0.5); src.stop(t + dur + 0.05);
}
function chirp(c: BaseAudioContext, t: number, f0: number, f1: number, dur: number, peak: number, type: OscillatorType = "sine") {
  const o = c.createOscillator(); o.type = type;
  o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur);
  o.connect(env(c, t, peak, 0.006, dur)).connect(master!);
  o.start(t); o.stop(t + dur + 0.05);
}

/** Lake ice "singing": a falling ping plus a dry crackle; louder and brighter as the price nears the edge. */
export function creak(intensity: number) {
  log("creak", intensity);
  const c = ready(); if (c) creakAt(c, c.currentTime + 0.01, intensity);
}
function creakAt(c: BaseAudioContext, t: number, intensity: number) {
  const k = Math.max(0.2, Math.min(1, intensity));
  chirp(c, t, 1400 + Math.random() * 1600, 160 + Math.random() * 80, 0.28 + Math.random() * 0.2, 0.09 * k);
  for (let i = 0; i < 3 + Math.round(k * 5); i++) noise(c, t + Math.random() * 0.25, 0.02 + Math.random() * 0.03, "highpass", 2500 + Math.random() * 3000, 0.7, 0.05 * k);
}

/** The sheet breaks: a sharp crack, a low thump, a laser-like ping and falling shards. */
export function shatter() {
  log("shatter", null);
  const c = ready(); if (c) shatterAt(c, c.currentTime + 0.01);
}
function shatterAt(c: BaseAudioContext, t: number) {
  noise(c, t, 0.32, "bandpass", 1800, 0.8, 0.55);
  noise(c, t, 0.08, "highpass", 4000, 0.5, 0.4);
  chirp(c, t, 140, 38, 0.35, 0.6);
  chirp(c, t + 0.02, 3200, 220, 0.5, 0.12);
  for (let i = 0; i < 12; i++) {
    const tt = t + 0.08 + Math.random() * 0.8;
    chirp(c, tt, 2500 + Math.random() * 4500, 2200 + Math.random() * 3800, 0.12 + Math.random() * 0.15, 0.025 + Math.random() * 0.03, "triangle");
  }
}

/** The result stamp hits the paper; Froze also rings like frost. */
export function stamp(kind: "flinch" | "freeze") {
  log("stamp", kind);
  const c = ready(); if (c) stampAt(c, c.currentTime + 0.3, kind); // lands with the CSS slam
}
function stampAt(c: BaseAudioContext, t: number, kind: "flinch" | "freeze") {
  chirp(c, t, 95, 42, 0.32, 0.7);
  noise(c, t, 0.12, "lowpass", 600, 0.7, 0.35);
  if (kind === "freeze") {
    [1318, 1760, 2093, 2637].forEach((f, i) => chirp(c, t + 0.05 + i * 0.06, f, f * 0.995, 1.3, 0.035, "sine"));
  } else {
    noise(c, t, 0.25, "bandpass", 1600, 1, 0.2);
  }
}

/** Demo tooling: render logged events (seconds from the start) to a WAV, for recording videos with sound. */
export async function renderTrack(events: { kind: string; arg: unknown; sec: number }[], seconds: number): Promise<Blob> {
  const rate = 44100;
  const off = new OfflineAudioContext(1, Math.ceil(seconds * rate), rate);
  const prev = { ctx, master, noiseBuf };
  ctx = off; master = off.createGain(); master.gain.value = 0.7;
  master.connect(off.createDynamicsCompressor()).connect(off.destination);
  noiseBuf = off.createBuffer(1, rate, rate);
  const d = noiseBuf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  for (const e of events) {
    if (e.kind === "creak") creakAt(off, e.sec, e.arg as number);
    else if (e.kind === "shatter") shatterAt(off, e.sec);
    else if (e.kind === "stamp") stampAt(off, e.sec + 0.3, e.arg as "flinch" | "freeze");
  }
  const buf = await off.startRendering();
  ctx = prev.ctx; master = prev.master; noiseBuf = prev.noiseBuf;
  const pcm = buf.getChannelData(0), out = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const str = (o: number, t: string) => { for (let i = 0; i < t.length; i++) out.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); out.setUint32(4, 36 + pcm.length * 2, true); str(8, "WAVE"); str(12, "fmt ");
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true); out.setUint32(24, rate, true);
  out.setUint32(28, rate * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true); str(36, "data"); out.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) out.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 32767, true);
  return new Blob([out], { type: "audio/wav" });
}
