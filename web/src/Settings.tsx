import { useEffect, useRef, useState } from "react";
import { onSfx, setSfx, sfxOn } from "./lib/sfx";

type Theme = "system" | "light" | "dark";
const THEME_KEY = "flinch.theme";

function readTheme(): Theme {
  try { const t = localStorage.getItem(THEME_KEY); return t === "light" || t === "dark" ? t : "system"; } catch { return "system"; }
}
function applyTheme(t: Theme) {
  if (t === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  try { localStorage.setItem(THEME_KEY, t); } catch { /* storage blocked */ }
}

/** Header settings menu: sound effects and colour theme, both remembered per browser. */
export default function Settings() {
  const [open, setOpen] = useState(false);
  const [sound, setSound] = useState(sfxOn());
  const [theme, setTheme] = useState<Theme>(readTheme());
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => onSfx(setSound), []);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", esc); };
  }, [open]);

  return (
    <div className="settings" ref={box}>
      <button type="button" className="gear" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)} title="Settings">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path fill="currentColor" d="M19.4 13a7.6 7.6 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-1.7-1L15 3.5h-4l-.4 2.5a7.5 7.5 0 0 0-1.7 1l-2.4-1-2 3.4L6.6 11a7.6 7.6 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7.5 7.5 0 0 0 1.7-1l2.4 1 2-3.4zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z" transform="translate(-1 0)" />
        </svg>
        <span className="lbl">Settings</span>
      </button>
      {open && (
        <div className="panel" role="dialog" aria-label="Settings">
          <div className="row">
            <div>
              <b>Sound effects</b>
              <small>Ice creaks near the line, cracks on a breakout, a thud on the result.</small>
            </div>
            <button type="button" role="switch" aria-checked={sound} className="switch" onClick={() => setSfx(!sound)}>
              <span />
              <span className="sr">Sound effects</span>
            </button>
          </div>
          <div className="row col">
            <b>Theme</b>
            <div className="seg" role="radiogroup" aria-label="Theme">
              {(["system", "light", "dark"] as Theme[]).map((t) => (
                <button key={t} type="button" role="radio" aria-checked={theme === t} onClick={() => { setTheme(t); applyTheme(t); }}>
                  {t === "system" ? "Match device" : t === "light" ? "Light" : "Dark"}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
