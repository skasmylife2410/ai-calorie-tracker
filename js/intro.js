// intro.js — the opening: liquid chrome (black and silver) with the Boca0 flame,
// then it dissolves into the app.
//
// The paper cover and wordmark are plain markup in index.html, so they're on screen before any
// script runs; this module only adds the moving picture and decides when to leave. It never
// holds the app back: the app boots underneath the whole time, and the intro leaves once both
// a short minimum has passed and the app has drawn something (or a hard cap, whichever first).
// The picture is drawn by fluid-bg (MIT, vendor/fluid-bg) from the design made in the Fluid
// studio; phones without WebGL simply keep the plain paper cover.

export const INTRO_HASH = "#p=2.5,1.55,1.7,0.195,1,15,0,8,25.15,0.05,0.55,0.5625,0,0,1,0,-0.014,0.066,0,0,0,4473924,12632256,16777215";

const MIN_MS = 1700;       // long enough to read the wordmark
const REDUCED_MIN_MS = 700;
const MAX_MS = 4000;       // never trap anyone behind it
const EXIT_MS = 700;       // matches .intro-leaving in index.html
const SHOWN_MS = 1200;     // once the picture appears, let it be seen for at least this long
// Opened again the same day: the mark on black for a moment, then the app. The moving picture
// is for the first open of the day; nobody needs to sit through it the tenth time.
const QUICK_MIN_MS = 250;  // long enough not to flicker
const QUICK_EXIT_MS = 250; // matches .intro-quick in index.html
const DAY_KEY = "snapcal.introDay";

/** This phone's calendar day, e.g. "2026-12-26". */
export function dayOf(date = new Date()) {
  const two = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** Whether this start deserves the full intro (not after a silent auto-update reload). */
export function shouldPlay(storage = globalThis.sessionStorage) {
  try {
    return storage?.getItem("snapcal.justUpdated") !== "1";
  } catch {
    return true;
  }
}

/**
 * Which opening this start gets: "none" after a silent auto-update, "full" the first time the
 * app is opened on a day (or when that can't be told), "quick" every time after that.
 */
export function introKind({ session = globalThis.sessionStorage, local = globalThis.localStorage, today = dayOf() } = {}) {
  if (!shouldPlay(session)) return "none";
  try {
    return local?.getItem(DAY_KEY) === today ? "quick" : "full";
  } catch {
    return "full";
  }
}

function start() {
  const intro = document.getElementById("intro");
  if (!intro) return;
  const kind = introKind();
  if (kind === "none") return intro.remove();
  const quick = kind === "quick";
  if (!quick) { try { localStorage.setItem(DAY_KEY, dayOf()); } catch { /* private mode: it plays in full each time */ } }

  const reduced = matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  const minMs = quick ? QUICK_MIN_MS : reduced ? REDUCED_MIN_MS : MIN_MS;
  intro.classList.add(quick ? "intro-quick" : "intro-playing");

  let mount = null;
  let shownAt = null; // when the moving picture appeared
  const began = performance.now();
  if (quick) shownAt = began - SHOWN_MS; // no moving picture to wait for
  else import("/vendor/fluid-bg/core.js")
    .then(({ mountNative }) => {
      if (!intro.isConnected) return;
      mount = mountNative(intro.querySelector(".intro-fluid"), INTRO_HASH);
      // a timer, not requestAnimationFrame: the fade must start even where frames are throttled
      setTimeout(() => {
        intro.classList.add("intro-fluid-in");
        shownAt = performance.now();
        setTimeout(maybeLeave, SHOWN_MS);
      }, 30);
    })
    .catch(() => { /* no WebGL: the paper cover and wordmark still work */ })
    .finally(() => { if (!mount) shownAt = began - SHOWN_MS; }); // nothing to wait for
  const appRoot = document.getElementById("app-root");
  let appDrawn = Boolean(appRoot?.children.length);
  let left = false;

  const leave = () => {
    if (left) return;
    left = true;
    observer.disconnect();
    intro.classList.add("intro-leaving");
    setTimeout(() => {
      try { mount?.destroy(); } catch { /* already gone */ }
      intro.remove();
    }, quick ? QUICK_EXIT_MS : EXIT_MS);
  };
  const maybeLeave = () => {
    const now = performance.now();
    if (!appDrawn || now - began < minMs) return;
    if (!reduced && !quick && (shownAt === null || now - shownAt < SHOWN_MS)) return;
    leave();
  };

  const observer = new MutationObserver(() => {
    if (appRoot.children.length) { appDrawn = true; maybeLeave(); }
  });
  if (appRoot) observer.observe(appRoot, { childList: true });
  else appDrawn = true;

  setTimeout(maybeLeave, minMs);
  setTimeout(leave, MAX_MS);
  intro.addEventListener("click", () => { if (appDrawn) leave(); }); // impatient tap skips it
}

if (typeof document !== "undefined") start();
