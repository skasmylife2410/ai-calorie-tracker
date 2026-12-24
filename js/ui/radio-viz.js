// radio-viz.js — the visualisers on the radio's full screen: a display of dots that moves while
// a song is on. Four styles, changed with a tap: bars (an equaliser), a wave, rings spreading
// from the middle, and rain.
//
// They do not hear the music. YouTube plays the song in its own frame and no app may read its
// sound, so each style moves to its own rhythm: it runs while the radio plays, stands still
// while the group has it paused, and shows a still picture for people who asked for less motion.
// All of it is one canvas of lamps in three states (off, dim, on), like the rest of the radio.

export const VIZ_STYLES = ["bars", "wave", "rings", "rain"];
export const VIZ_COLS = 36;
export const VIZ_ROWS = 9;
const KEY = "snapcal.radioViz";
const FPS = 24;
const COLORS = ["#2E2E30", "#8E8E93", "#F2F2F2"]; // off, dim, on

// a steady, repeatable "random" per column, so a style looks the same every time
const rnd = (n) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };

/**
 * How bright the lamp at (col, row) is at `t` seconds: 0 off, 1 dim, 2 on. Row 0 is the top.
 * Pure, so it can be checked without a screen.
 */
export function vizLamp(style, col, row, t, cols = VIZ_COLS, rows = VIZ_ROWS) {
  const up = rows - 1 - row; // 0 at the bottom
  if (style === "wave") {
    const mid = (rows - 1) / 2;
    const y = mid + Math.sin(col * 0.42 - t * 3.1) * mid * 0.62 + Math.sin(col * 0.17 + t * 1.7) * mid * 0.3;
    const d = Math.abs(row - y);
    return d < 0.55 ? 2 : d < 1.45 ? 1 : 0;
  }
  if (style === "rings") {
    // rings spreading from the middle; the grid is wider than tall, so columns count for less
    const dx = (col - (cols - 1) / 2) * 0.5;
    const dy = row - (rows - 1) / 2;
    const d = Math.hypot(dx, dy);
    const v = Math.sin(d * 1.25 - t * 4.2);
    const fade = 1 - Math.min(1, d / (cols * 0.27));
    return v * fade > 0.52 ? 2 : v * fade > 0.18 ? 1 : 0;
  }
  if (style === "rain") {
    const speed = 5 + rnd(col) * 7;
    const span = rows + 5;
    const head = ((t * speed + rnd(col + 50) * span) % span) - 1;
    const d = head - row; // how far the drop's head is below this lamp
    return d >= 0 && d < 0.9 ? 2 : d >= 0.9 && d < 3.2 ? 1 : 0;
  }
  // bars: each column rises and falls at its own pace, and all of them lean into a shared beat
  const beat = Math.pow(Math.max(0, Math.sin(t * 6.4)), 3);
  const own = 0.5 + 0.5 * Math.sin(t * (2.2 + rnd(col) * 3.4) + rnd(col + 9) * 6.28);
  const shape = 0.55 + 0.45 * Math.sin(col * 0.34 + t * 0.6); // a slow swell across the display
  const h = Math.min(1, (own * 0.62 + beat * 0.38) * shape + 0.1) * rows;
  return up < h - 1 ? 1 : up < h ? 2 : 0;
}

export function savedVizStyle(storage = globalThis.localStorage) {
  try { const s = storage?.getItem(KEY); return VIZ_STYLES.includes(s) ? s : VIZ_STYLES[0]; } catch { return VIZ_STYLES[0]; }
}

/** The style after `style`, going round. */
export const nextVizStyle = (style) => VIZ_STYLES[(VIZ_STYLES.indexOf(style) + 1) % VIZ_STYLES.length];

/**
 * Runs the display on `canvas`. `active()` says whether it is on screen (it rests when the
 * radio is shrunk or the app is in the background); `playing()` whether a song is on and not
 * paused (otherwise it holds the picture it had). Returns { next, stop }.
 */
export function startViz(canvas, { active = () => true, playing = () => true } = {}) {
  let style = savedVizStyle();
  let stopped = false;
  let t = 0;          // the display's own clock: it only advances while a song plays
  let last = 0;
  let timer = null;
  let frame = null;
  const still = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  const ctx = canvas.getContext("2d");

  const draw = () => {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h || !ctx) return;
    const ratio = Math.min(3, globalThis.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, w, h);
    // a square grid of lamps: as many columns as fit at the rows' spacing
    const py = h / VIZ_ROWS;
    const cols = Math.max(12, Math.round(w / py));
    const px = w / cols;
    const r = Math.max(1, py * 0.32);
    // one pass per colour: three fills instead of one per lamp
    for (let level = 0; level < 3; level += 1) {
      ctx.beginPath();
      for (let c = 0; c < cols; c += 1) {
        for (let row = 0; row < VIZ_ROWS; row += 1) {
          if (vizLamp(style, c, row, t, cols) !== level) continue;
          const x = px * (c + 0.5);
          const y = py * (row + 0.5);
          ctx.moveTo(x + r, y);
          ctx.arc(x, y, r, 0, Math.PI * 2);
        }
      }
      ctx.fillStyle = COLORS[level];
      ctx.fill();
    }
  };

  const loop = (now) => {
    frame = null;
    if (stopped) return;
    if (!active()) { timer = setTimeout(() => { timer = null; schedule(); }, 500); return; } // resting: look again in a while
    if (!last) last = now;
    const dt = Math.min(0.1, (now - last) / 1000);
    if (now - last >= 1000 / FPS - 2) {
      last = now;
      if (playing() && !still) t += dt;
      draw();
    }
    // a still picture needs no more frames until something changes
    if (still || !playing()) { timer = setTimeout(() => { timer = null; last = 0; schedule(); }, 400); return; }
    schedule();
  };
  function schedule() {
    if (stopped || frame !== null || timer !== null) return;
    frame = requestAnimationFrame(loop);
  }

  t = still ? 1.7 : 0; // a moment that shows the style well
  draw();
  schedule();

  return {
    /** Switches to the next style and remembers it. */
    next() {
      style = nextVizStyle(style);
      try { localStorage.setItem(KEY, style); } catch { /* private mode */ }
      draw();
      return style;
    },
    style: () => style,
    stop() {
      stopped = true;
      if (frame !== null) cancelAnimationFrame(frame);
      clearTimeout(timer);
    },
  };
}
