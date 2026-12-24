// radio.js — the group radio: everyone in a group hears the same song at the same second while
// they train. Anyone looks a song up by name, right here (the server asks YouTube; a pasted
// YouTube link works too), and adds it; songs play in order. The server keeps the queue and when
// each song started (api/_radio.js); this plays it: in YouTube's own player by default, or in
// the person's Spotify (radio-spotify.js).
//
// Nothing happens outside the app except signing in: YouTube's sign-in (a YouTube Premium member
// signed in to YouTube in this browser gets no ads) and Spotify's permission screen.
//
// The radio isn't a card in a tab: it floats over the whole app, where it can be dragged to
// either side and closed, and only while there is music. Not tuned in and your group has music
// on, a card arrives with the song and a dot display dancing to it, then folds into one small
// dot; in silence nothing floats (the way in is the Radio link on Us). Tuned in, it's the radio
// itself: full screen, or shrunk to a floating player, so the music carries on while you log a
// meal or look at Us (shrunk, it steps away in silence and returns with the music). The YouTube
// player never moves in the page (moving an iframe restarts it); only CSS and its position do.
// The small player has three sizes (LOOKS): the video, a small picture beside the song's name,
// or little more than the name. The picture is always the live video, only smaller: a song may
// play only while its video shows, so it is never swapped for a still or hidden.
// An iPhone stops a YouTube player the moment it is locked or another app is in front (an Android
// phone carries on); there only Spotify plays on. So on an iPhone the radio has a lock of its own
// (setPocket): the screen goes black and deaf to touches, the video still shows, the music goes on.

import { apiFetch } from "../net.js";
import { enterLayer, isAppleTouch } from "../back.js";
import { t } from "../i18n.js";
import { icon } from "./icons.js";

const POLL_MS = 4000;          // tuned in: how soon a pause, a skip or a new song reaches this phone
const CARD_POLL_MS = 45000;
const TICK_MS = 500;
const DRIFT_S = 2.5;          // further off than this and the player jumps to where the radio is
const DOTS = 32;              // the progress row: a line of dots that fills, like a dot-matrix bar
const MAX_FACES = 5;
const SOURCE_KEY = "snapcal.radioSource";
const YT_API = "https://www.youtube.com/iframe_api";
const SPOTIFY_ERRORS = ["signIn", "noMatch", "noDevice", "premium", "notAllowed", "other"];
// Ads are YouTube's, and only YouTube can leave them out: it does for a YouTube Premium member
// who is signed in to YouTube in this browser. The app can't sign anyone in or check that they
// are (the player tells it nothing about the account), so it explains once and offers the way in.
const ADS_SEEN_KEY = "snapcal.radioAdsSeen";
const YT_SIGN_IN = "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F";
const YT_SWITCH = "https://accounts.google.com/AccountChooser?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F";
const YT_SIGN_OUT = "https://www.youtube.com/logout";
const adsSeen = () => { try { return localStorage.getItem(ADS_SEEN_KEY) === "1"; } catch { return true; } };
const rememberAdsSeen = () => { try { localStorage.setItem(ADS_SEEN_KEY, "1"); } catch { /* private mode */ } };

// The radio's own lock, for the phones whose real lock stops the music (see setPocket).
const POCKET_SEEN_KEY = "snapcal.radioPocketSeen";
const pocketSeen = () => { try { return localStorage.getItem(POCKET_SEEN_KEY) === "1"; } catch { return true; } };
const rememberPocketSeen = () => { try { localStorage.setItem(POCKET_SEEN_KEY, "1"); } catch { /* private mode */ } };
// How much room the small player takes, on this phone: the video, a small picture, or the name.
const LOOK_KEY = "snapcal.radioLook";
export const LOOKS = Object.freeze(["video", "still", "title"]);
const UNLOCK_AT = 0.85; // how far along its track the knob has to be let go to unlock

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(body) {
  try {
    const res = await apiFetch("/api/groups", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return await res.json();
  } catch {
    return { ok: false, errorType: "network" };
  }
}

/** "3:07" */
export function clock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * Seconds into `track` at `now` (server time, ms); 0 before it starts. While the group has it
 * paused the clock stands where it was stopped, on every phone.
 */
export function offsetAt(track, now) {
  return track?.startedAt ? Math.max(0, ((track.pausedAt ?? now) - track.startedAt) / 1000) : 0;
}

/**
 * Whether a pause that just happened in YouTube's own player was the person's doing, and so
 * should pause the radio for everyone. Not when the phone did it: the app went to the background
 * (phones stop a hidden video), we had just asked the player for sound (a phone that refuses
 * pauses instead), or the pause is one we asked for ourselves.
 */
export function pauseIsTheirs({ visible, sinceHidden, sinceUnmute, ours }) {
  return Boolean(visible) && !ours && sinceHidden > 2500 && sinceUnmute > 3000;
}

/**
 * The station a moment later, without asking the server: when the song on air has run its length
 * the next in the queue starts where it ended. (The server does the same; this keeps the music
 * gapless between polls.)
 */
export function advance(state, now) {
  let { current, queue } = state;
  queue = [...(queue ?? [])];
  while (current && !current.pausedAt && current.duration && current.startedAt + current.duration * 1000 <= now) {
    const ended = current.startedAt + current.duration * 1000;
    const next = queue.shift();
    current = next ? { ...next, startedAt: ended } : null;
  }
  return { ...state, current, queue };
}

/** Looks like a YouTube link or video id (so it's added straight away, not searched for). */
/**
 * Whether the radio offers its own lock: only where the phone's lock would stop the music
 * (an iPhone or iPad playing YouTube), and only while a song is on.
 */
export function pocketOffered({ apple, source, song }) {
  return Boolean(apple) && source === "youtube" && Boolean(song);
}

/** A stored look, or the video when nothing (or nonsense) is stored. */
export const savedLook = (stored) => (LOOKS.includes(stored) ? stored : "video");

/** The size button steps down a size at a time, and from the smallest back to the video. */
export const nextLook = (look) => LOOKS[(LOOKS.indexOf(savedLook(look)) + 1) % LOOKS.length];

/**
 * What the small player looks like right now. In the smaller looks the video takes no touches
 * (a stray tap would pause the whole group), so a song that needs a tap to get its sound is
 * shown as the video until it has had one.
 */
export const lookNow = ({ pref, needsTap }) => (needsTap ? "video" : savedLook(pref));

/** Sliding the unlock knob `dx` px along a track `max` px long: where it sits, and whether letting go there unlocks. */
export function unlockStep(dx, max) {
  const reach = Math.max(0, Number(max) || 0);
  const x = Math.max(0, Math.min(reach, Number(dx) || 0));
  return { x, open: reach > 0 && x >= reach * UNLOCK_AT };
}

export const looksLikeLink = (s) => /youtu\.?be|^[A-Za-z0-9_-]{11}$/.test(String(s).trim());

/** The picture YouTube keeps for a video: the song's cover in the queue, the results and the card. */
export const thumbOf = (yt, big = false) => `https://i.ytimg.com/vi/${encodeURIComponent(String(yt ?? ""))}/${big ? "hq720" : "mqdefault"}.jpg`;

/** How many of the progress row's `n` dots are lit `pos` seconds into a song `duration` long. */
export function dotsOn(pos, duration, n = DOTS) {
  return duration > 0 ? Math.max(0, Math.min(n, Math.round((pos / duration) * n))) : 0;
}

/**
 * A YouTube title as a song: "KAROL G - PROVENZA (Official Video)" on the channel "KAROL G" is
 * the song PROVENZA by KAROL G. Drops the "(Official Video)", "[Letra]", "| 4K" kind of extras
 * (a "(Remix)", "(Live)" or "(feat. …)" stays: that's part of which song it is); a title with no
 * "Artist - Song" in it gets its artist from the channel.
 */
export function songOf(title, channel = "") {
  const raw = String(title ?? "").trim();
  const s = raw
    .replace(/[([{][^)\]}]*(official|oficial|video|v[ií]deo|audio|lyrics?|letra|visuali[sz]er|videoclip|remaster(ed)?|\bhd\b|\bhq\b|\b4k\b|\bmv\b)[^)\]}]*[)\]}]/gi, " ")
    .replace(/\s*\|.*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const fromChannel = String(channel ?? "").replace(/\s*-\s*Topic$/i, "").replace(/VEVO$/i, "").trim();
  const [first, ...rest] = s.split(/\s+[-–—]\s+/);
  const name = rest.join(" - ").trim();
  if (name && first.trim()) return { name, artist: first.trim() };
  return { name: s || raw, artist: fromChannel };
}

const myName = () => { try { return (localStorage.getItem("snapcal.username") || "").toLowerCase(); } catch { return ""; } };

/** The letter in a listener's circle. */
export const initialOf = (name) => (String(name ?? "").trim()[0] ?? "?").toUpperCase();

/** What went wrong, in the app's language (the server answers in English). */
function errText(out) {
  const key = `radio.err.${out?.errorType}`;
  const said = t(key);
  return said !== key ? said : out?.message || t("radio.failed");
}

// innerHTML only when it changed: covers aren't fetched and drawn again on every poll
const lastHtml = new WeakMap();
function setHtml(el, html) {
  if (lastHtml.get(el) === html) return;
  lastHtml.set(el, html);
  el.innerHTML = html;
}

// --- the floating radio -----------------------------------------------------------------------

const GLANCE_MS = 60000;    // how often the app asks what's on, while you're not tuned in
const POS_KEY = "snapcal.radioPos";
const EDGE = 12;            // px from the side it rests against
const TOP_CLEAR = 56;       // it stays below the status bar…
const BOTTOM_CLEAR = 112;   // …and above the tab bar
const DEFAULT_POS = Object.freeze({ right: true, y: 0.78 }); // low on the right, clear of the bars at the bottom
// While the group has music on and you're not tuned in, the radio is a small dot against the side
// of the screen. It arrives as a card and folds into the dot, which rests higher than the
// floating player does: measured over four phone sizes, two languages and every tab, this is the
// height where a dot this size covers the fewest things to tap.
export const DOT = Object.freeze({ w: 56, h: 56 });
export const CARD = Object.freeze({ w: 280, h: 168 });
const DOT_Y = 0.36;
const FOLD_MS = 8000;       // the card steps back into the dot after this long untouched
const TAG_MS = 3200;        // how long the dot shows a new song's name
const EQ_ROWS = 5;

/** Where a widget `size` big rests for a remembered position ({ right, y: 0–1 }) on a `view` screen. */
export function placeWidget(pos, size, view) {
  const travel = Math.max(0, view.h - BOTTOM_CLEAR - TOP_CLEAR - size.h);
  const y = Math.min(1, Math.max(0, Number(pos?.y ?? (size.h <= DOT.h ? DOT_Y : DEFAULT_POS.y))));
  return { left: pos?.right === false ? EDGE : Math.max(EDGE, view.w - size.w - EDGE), top: TOP_CLEAR + travel * y };
}

/**
 * Where the card opens for a dot resting at `pos`: against the same side, its top where the
 * dot's top is (so it unfolds from the dot and folds back into it), moved up only as far as it
 * takes to stay above the tab bar. On a narrow phone the card is as wide as fits.
 */
export function placeCard(pos, view, card = CARD) {
  const dot = placeWidget(pos, DOT, view);
  const w = Math.min(card.w, Math.max(DOT.w, view.w - EDGE * 2));
  const top = Math.max(TOP_CLEAR, Math.min(dot.top, view.h - BOTTOM_CLEAR - card.h));
  return { left: pos?.right === false ? EDGE : Math.max(EDGE, view.w - w - EDGE), top, w, h: card.h };
}

/** What to remember for a widget let go at (left, top): the nearer side, and how far down it was. */
export function snapWidget(at, size, view) {
  const travel = Math.max(1, view.h - BOTTOM_CLEAR - TOP_CLEAR - size.h);
  return { right: at.left + size.w / 2 >= view.w / 2, y: Math.min(1, Math.max(0, (at.top - TOP_CLEAR) / travel)) };
}

/**
 * Whether the floating radio shows. Only while there is music ("on"): in silence nothing floats,
 * and the way in is the Radio link on Us. Closed by hand while music was on (`closedIn` "on"), it
 * stays away for that music; the silence that follows clears that, so the next music shows it again.
 */
export function widgetShows(closedIn, mode) {
  if (mode !== "on") return { show: false, closedIn: null };
  return { show: closedIn !== "on", closedIn: closedIn === "on" ? "on" : null };
}

/**
 * Where the radio shows while the group has music on: floating over the app ("float"), as a
 * strip in Home ("dock") once it has been put away, or nowhere ("none": silence, or you're
 * tuned in and the radio itself is on screen). Put away by hand it stays in Home, on this phone,
 * until it is taken out again; left by stopping listening, it waits there for that music only.
 */
export function radioPlace({ on, tunedIn, docked, closedIn }) {
  if (!on || tunedIn) return "none";
  return docked || closedIn === "on" ? "dock" : "float";
}

/**
 * What a tuned-in radio that has been shrunk does about silence. The small player is only there
 * while there is music: a moment after the last song ends it steps away ("sleep") but stays tuned
 * in, so the next song someone adds starts by itself; after a long silence it leaves ("leave").
 */
export const QUIET_GRACE_MS = 3000;
export const QUIET_LEAVE_MS = 10 * 60 * 1000;
export function quietStep({ float, quietFor }) {
  if (!float || quietFor === null || quietFor < QUIET_GRACE_MS) return "show";
  return quietFor >= QUIET_LEAVE_MS ? "leave" : "sleep";
}

/** The levels (1–5 dots) a still dot display shows, column by column: a frozen wave. */
export function eqLevels(cols, rows = EQ_ROWS, seed = 1.3) {
  return Array.from({ length: cols }, (_, c) => Math.max(1, Math.min(rows, Math.round((Math.sin(c * 0.55 + seed) * 0.5 + 0.5) * (Math.sin(c * 1.7 + seed * 2.3) * 0.35 + 0.65) * rows + 0.6))));
}

function savedPos() {
  try {
    const p = JSON.parse(localStorage.getItem(POS_KEY) || "null");
    if (p && typeof p.y === "number") return { right: p.right !== false, y: p.y };
  } catch { /* private mode */ }
  return null; // never moved: each shape rests at its own usual spot (placeWidget)
}
const viewNow = () => ({ w: globalThis.innerWidth, h: globalThis.innerHeight });

/** Puts `el` where it rests (gliding there after a drag). */
function rest(el, { glide = false } = {}) {
  const pos = savedPos();
  let at;
  if (el.classList.contains("rdw")) {
    // the dot, or the card that unfolds from it: sized here, so folding is one move
    const card = el.classList.contains("is-card");
    at = card ? placeCard(pos, viewNow()) : { ...placeWidget(pos, DOT, viewNow()), w: DOT.w, h: DOT.h };
    el.style.width = `${Math.round(at.w)}px`;
    el.style.height = `${Math.round(at.h)}px`;
    el.style.setProperty("--card-w", `${Math.round(placeCard(pos, viewNow()).w)}px`);
    el.classList.toggle("is-left", pos?.right === false);
  } else {
    if (el.classList.contains("is-docked")) return; // in Home's slot: placePlayer puts it there
    const r = el.getBoundingClientRect();
    // never moved: the player's own usual spot whatever its size (a low one isn't the dot)
    at = placeWidget(pos ?? DEFAULT_POS, { w: r.width, h: r.height }, viewNow());
  }
  el.classList.toggle("is-gliding", glide);
  el.style.left = `${Math.round(at.left)}px`;
  el.style.top = `${Math.round(at.top)}px`;
  if (glide) setTimeout(() => el.classList.remove("is-gliding"), 320);
}

/** Lets `el` be dragged by `handle` (itself by default); let go, it rests against the nearer side. */
function makeMovable(el, { handle = el, enabled = () => true, dockable = false } = {}) {
  let drag = null;
  let target = null; // "Keep on Home", shown while a dockable widget is being dragged
  const overTarget = (x, y) => {
    if (!target) return false;
    const r = target.getBoundingClientRect();
    return x > r.left - 28 && x < r.right + 28 && y > r.top - 28 && y < r.bottom + 28;
  };
  handle.addEventListener("pointerdown", (e) => {
    if (!enabled() || e.button > 0) return;
    const r = el.getBoundingClientRect();
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height, moved: false };
  });
  handle.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 8) return; // a tap that wobbled
      drag.moved = true;
      try { handle.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone */ }
      el.classList.add("is-dragging");
      if (dockable) {
        target = document.createElement("div");
        target.className = "rd-dock-target";
        target.innerHTML = `${icon("trayDown", { size: 18 })}<span>${t("radio.dock")}</span>`;
        document.body.appendChild(target);
        const tg = target;
        requestAnimationFrame(() => tg.classList.add("is-in"));
      }
    }
    if (target) {
      const over = overTarget(e.clientX, e.clientY);
      target.classList.toggle("is-over", over);
      el.classList.toggle("is-over-dock", over);
    }
    const v = viewNow();
    el.style.left = `${Math.min(v.w - drag.w - 4, Math.max(4, drag.left + dx))}px`;
    el.style.top = `${Math.min(v.h - drag.h - 4, Math.max(4, drag.top + dy))}px`;
    e.preventDefault();
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { moved, w, h } = drag;
    drag = null;
    const dropped = Boolean(target) && e.type === "pointerup" && overTarget(e.clientX, e.clientY);
    if (target) { const tg = target; target = null; tg.classList.remove("is-in"); setTimeout(() => tg.remove(), 220); }
    el.classList.remove("is-over-dock");
    if (!moved) return;
    el.classList.remove("is-dragging");
    if (dropped) { setDocked(true, { tell: true }); return; } // let go on "Keep on Home"
    const r = el.getBoundingClientRect();
    // the dot and its card remember the dot's place: the card opens from wherever the dot is
    const as = el.classList.contains("rdw") ? DOT : { w, h };
    try { localStorage.setItem(POS_KEY, JSON.stringify(snapWidget({ left: r.left + (w - as.w) / 2, top: r.top }, as, viewNow()))); } catch { /* private mode */ }
    rest(el, { glide: true });
    // letting go isn't a tap on whatever is under the finger
    el.dataset.dragged = "1";
    setTimeout(() => { delete el.dataset.dragged; }, 350);
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  el.addEventListener("click", (e) => { if (el.dataset.dragged) { e.stopPropagation(); e.preventDefault(); } }, true);
}

let glance = null;       // the last answer to "what's on my group's radio"
let widget = null;       // what floats while you're not tuned in: a card, then a dot
let dismissed = null;    // "on": closed by hand while there was music (forgotten at the next silence, and when the app restarts)
let watching = false;
let pendingOpen = false;
let foldTimer = null;
let tagTimer = null;
let widgetSong;          // the song the widget last showed, to notice a new one
const DOCK_KEY = "snapcal.radioDock"; // "1": put away into Home on this phone
const prefDocked = () => { try { return localStorage.getItem(DOCK_KEY) === "1"; } catch { return false; } };

/** Opens the radio as soon as the app knows the group (from a notification, or back from Spotify). */
export function requestRadioOpen() {
  pendingOpen = true;
  dismissed = null;
  if (watching) checkRadio();
}

/** Opens the radio from the Radio link on Nosotros: the way in while there is no music. */
export function showRadio(group) {
  dismissed = null;
  if (group?.id) openRadio({ group });
  else requestRadioOpen();
}

/** Starts the floating radio: asks now and then what's on, while the app is on screen. */
export function watchRadio() {
  if (watching || typeof document === "undefined") return;
  watching = true;
  checkRadio();
  setInterval(checkRadio, GLANCE_MS);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkRadio(); });
  // Home is redrawn on every change to the log: the strip goes back into its (new, empty) slot
  const app = document.getElementById("app-root");
  if (app && typeof MutationObserver === "function") {
    new MutationObserver(() => {
      const slot = document.getElementById("home-radio");
      if (R) { if (Boolean(slot?.querySelector(".rdk-hold")) !== R.root.classList.contains("is-docked") || (slot && !slot.firstChild && prefDocked())) placePlayer(); return; }
      if (!slot || slot.firstChild || !glance) return;
      const on = Boolean(glance.group && (glance.current || glance.queue.length));
      if (radioPlace({ on, tunedIn: Boolean(R), docked: prefDocked(), closedIn: dismissed }) === "dock") drawDock(true);
    }).observe(app, { childList: true, subtree: true });
  }
  globalThis.addEventListener("resize", () => {
    if (widget) rest(widget);
    if (R?.root.classList.contains("is-float")) { rest(R.root); placePlayer(); }
  });
}

async function checkRadio() {
  if (document.visibilityState === "hidden") return;
  if (R) { drawWidget(); return; } // tuned in: the radio itself keeps up
  const out = await api({ op: "radio" }); // no group named: the server answers for the one with music on
  if (!out.ok || R) return;
  glance = out;
  if (pendingOpen && out.group) { pendingOpen = false; openRadio({ group: out.group }); return; }
  drawWidget();
}

function removeWidget({ fade = false } = {}) {
  const el = widget;
  widget = null;
  widgetSong = undefined;
  clearTimeout(foldTimer);
  clearTimeout(tagTimer);
  if (!el) return;
  if (!fade) { el.remove(); return; }
  // the music is over (or they closed it): the display goes dark and it's gone
  el.classList.add("is-leaving");
  el.classList.remove("is-in");
  setTimeout(() => el.remove(), 320);
}

/** A dot display: `cols` columns of five dots, each column dancing at its own pace. */
function eqHtml(cols) {
  const still = eqLevels(cols);
  return Array.from({ length: cols }, (_, c) => {
    // a different pattern, pace and starting point per column, the same every time
    const kind = "abcd"[(c * 7 + 3) % 4];
    const pace = 900 + ((c * 37) % 9) * 100;
    return `<i class="eq-${kind}" style="--i:${c};--s:${still[c]};--d:${pace}ms;--o:-${(c * 173) % pace}ms"></i>`;
  }).join("");
}

function foldSoon() {
  clearTimeout(foldTimer);
  foldTimer = setTimeout(() => setFolded(true), FOLD_MS);
}

/** The card steps back into the dot, or the dot opens into the card. */
function setFolded(folded) {
  if (!widget) return;
  clearTimeout(foldTimer);
  clearTimeout(tagTimer);
  widget.classList.remove("has-tag");
  widget.classList.toggle("is-dot", folded);
  widget.classList.toggle("is-card", !folded);
  rest(widget);
  if (!folded) foldSoon();
}

function buildWidget() {
  const el = document.createElement("div");
  el.className = "rdw is-card";
  el.innerHTML = `
    <div class="rdw-clip">
      <div class="rdw-card">
        <button type="button" class="rdw-main" data-rdw-open>
          <span class="rdw-head">
            <img class="rdw-art" data-rdw-art alt="" draggable="false" />
            <span class="rdw-text"><b data-rdw-title></b><small data-rdw-by></small></span>
          </span>
          <span class="rdw-eq" aria-hidden="true">${eqHtml(32)}</span>
          <span class="rdw-foot">
            <span class="rdw-count" data-rdw-count></span>
            <span class="rdw-cta">${icon("speaker", { size: 15 })}${t("radio.tuneIn")}</span>
          </span>
        </button>
        <button type="button" class="rdw-x" data-rdw-x aria-label="${esc(t("radio.dock"))}">${icon("trayDown", { size: 15 })}</button>
      </div>
    </div>
    <span class="rdw-tag" aria-hidden="true"><b data-rdw-tag-title></b><small data-rdw-tag-by></small></span>
    <button type="button" class="rdw-dot" data-rdw-unfold>
      <span class="rdw-eq is-small" aria-hidden="true">${eqHtml(5)}</span>
      <i class="rdw-live" aria-hidden="true"></i>
    </button>`;
  document.body.appendChild(el);
  makeMovable(el, { dockable: true });
  el.addEventListener("pointerdown", () => { if (el.classList.contains("is-card")) foldSoon(); });
  el.addEventListener("click", (e) => {
    if (e.target.closest("[data-rdw-x]")) { setDocked(true, { tell: true }); return; }
    if (e.target.closest("[data-rdw-unfold]") || e.target.closest(".rdw-tag")) { setFolded(false); return; }
    if (e.target.closest("[data-rdw-open]") && glance?.group) openRadio({ group: glance.group });
  });
  // a cover YouTube doesn't have is simply not shown (the dark tile stays)
  el.querySelector("[data-rdw-art]").addEventListener("error", (e) => { e.target.style.visibility = "hidden"; });
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add("is-in")));
  return el;
}

/** What the floating radio and the strip in Home both say about the song on air. */
function nowPlaying() {
  const track = glance.current ?? glance.queue[0];
  const song = songOf(track.title, track.channel);
  const n = glance.listeners.length;
  const still = !glance.current || Boolean(glance.current.pausedAt); // queued, or paused for everyone: the display holds still
  return {
    track, song, still,
    by: [song.artist, track.byName ? t("radio.addedBy", { name: track.byName }) : ""].filter(Boolean).join(" · ") || t("radio.title"),
    // the red light says "on air"; beside it, how many are listening (a dot-matrix number)
    countHtml: !glance.current ? esc(t("radio.waitingShort")) : glance.current.pausedAt ? esc(t("radio.paused"))
      : `<i class="lv-dot" aria-hidden="true"></i>${n > 0 ? esc(t("radio.listening", { n })).replace(String(n), `<b>${n}</b>`) : esc(t("radio.onAir"))}`,
    // the same, short, for the strip in Home: the light and the number
    shortHtml: !glance.current ? `<em>${esc(t("radio.waitingShort"))}</em>` : glance.current.pausedAt ? `<em>${esc(t("radio.paused"))}</em>`
      : `<i class="lv-dot" aria-hidden="true"></i>${n > 0 ? `<b>${n}</b>` : ""}`,
    name: [song.name, song.artist].filter(Boolean).join(", "),
  };
}

/** Puts the radio away into Home, or takes it out to float again. Remembered on this phone. */
function setDocked(docked, { tell = false } = {}) {
  try { if (docked) localStorage.setItem(DOCK_KEY, "1"); else localStorage.removeItem(DOCK_KEY); } catch { /* private mode */ }
  if (!docked) dismissed = null;
  drawWidget();
  placePlayer();
  if (docked && tell) tellDocked();
}

/**
 * Tuned in, shrunk and put away: on Home the player, video and all, sits in Home's slot at the
 * top of the page (the slot holds the page open under it) instead of floating over it. The
 * player element itself never moves in the page (moving YouTube's frame restarts the song): it
 * stays fixed and is only told where to be. On any other tab it floats as usual, because a song
 * may only play while its video can be seen.
 */
function placePlayer() {
  if (!R) return;
  const root = R.root;
  const slot = document.getElementById("home-radio");
  const inHome = Boolean(slot) && root.classList.contains("is-float") && !root.classList.contains("is-asleep") && prefDocked();
  const was = root.classList.contains("is-docked");
  root.classList.toggle("is-docked", inHome);
  const dockBtn = root.querySelector("[data-rd-dock]");
  if (dockBtn) {
    setHtml(dockBtn, icon(prefDocked() ? "popOut" : "trayDown", { size: 16 }));
    dockBtn.setAttribute("aria-label", t(prefDocked() ? "radio.undock" : "radio.dock"));
  }
  if (inHome) {
    let hold = slot.querySelector(".rdk-hold");
    if (!hold) { hold = document.createElement("div"); hold.className = "rdk-hold"; slot.replaceChildren(hold); }
    // where the slot is when Home is at its top: the player stays there while the page scrolls under it
    const content = document.getElementById("tab-content");
    const top = Math.max(8, Math.round(slot.getBoundingClientRect().top + (content?.scrollTop ?? 0)));
    root.style.left = "";
    root.style.top = `${top}px`;
    hold.style.height = `${Math.round(root.offsetHeight)}px`;
  } else {
    slot?.querySelector(".rdk-hold")?.remove();
    if (was && root.classList.contains("is-float")) rest(root);
  }
}

/** Says where the radio went, unless it is right there on screen (the strip, or the player lying in Home). */
function tellDocked() {
  const strip = document.querySelector("#home-radio .rdk");
  const shown = strip ?? (R?.root.classList.contains("is-docked") ? R.root : null);
  if (strip) { strip.classList.remove("is-new"); void strip.offsetWidth; strip.classList.add("is-new"); }
  if (shown && document.querySelector(".tab-btn.active")?.dataset.tab === "home") {
    const r = shown.getBoundingClientRect();
    if (r.bottom > 20 && r.top < globalThis.innerHeight - 140) return; // in plain sight
  }
  document.getElementById("undo-toast")?.remove();
  const el = document.createElement("div");
  el.id = "undo-toast";
  el.className = "undo-toast";
  el.setAttribute("role", "status");
  el.innerHTML = `<span class="undo-text"></span><button type="button" class="undo-btn"></button>`;
  el.querySelector(".undo-text").textContent = t("radio.docked");
  el.querySelector(".undo-btn").textContent = t("radio.see");
  el.querySelector(".undo-btn").addEventListener("click", () => {
    el.remove();
    if (document.querySelector(".tab-btn.active")?.dataset.tab !== "home" || !document.getElementById("home-radio")) globalThis.snapcalGoTo?.("home");
    setTimeout(() => document.getElementById("tab-content")?.scrollTo({ top: 0, behavior: "smooth" }), 60);
  });
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

/** The radio as a strip in Home (the slot is in js/ui/today.js), while it is put away. */
function drawDock(show) {
  const slot = document.getElementById("home-radio");
  if (!slot) return;
  if (!show) { slot.querySelector(".rdk")?.remove(); return; }
  let el = slot.querySelector(".rdk");
  if (!el) {
    el = document.createElement("div");
    el.className = "rdk";
    el.innerHTML = `
      <button type="button" class="rdk-main" data-rdk-open>
        <span class="rdk-glyph" aria-hidden="true"><span class="rdw-eq is-small">${eqHtml(5)}</span><i class="rdw-live"></i></span>
        <span class="rdk-text"><b data-rdk-title></b><small data-rdk-by></small></span>
        <span class="rdw-cta">${icon("speaker", { size: 15 })}${t("radio.tuneIn")}</span>
      </button>
      <button type="button" class="rdk-pop" data-rdk-pop aria-label="${esc(t("radio.undock"))}">${icon("popOut", { size: 17 })}</button>`;
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-rdk-pop]")) { setDocked(false); return; }
      if (e.target.closest("[data-rdk-open]") && glance?.group) openRadio({ group: glance.group });
    });
    slot.replaceChildren(el);
  }
  const now = nowPlaying();
  el.classList.toggle("is-waiting", now.still);
  el.querySelector("[data-rdk-title]").textContent = now.song.name;
  setHtml(el.querySelector("[data-rdk-by]"), `<span>${esc(now.song.artist || t("radio.title"))}</span>${now.shortHtml}`);
  el.querySelector("[data-rdk-open]").setAttribute("aria-label", `${t("radio.tuneIn")}: ${now.name}`);
}

function drawWidget() {
  const on = Boolean(glance?.group && (glance.current || glance.queue.length));
  const next = widgetShows(dismissed, on ? "on" : "silent");
  dismissed = next.closedIn;
  const place = document.getElementById("app-root") ? radioPlace({ on, tunedIn: Boolean(R), docked: prefDocked(), closedIn: dismissed }) : "none";
  drawDock(place === "dock");
  if (place !== "float") { removeWidget({ fade: !R }); return; } // tuned in, the radio itself stands in its place
  const fresh = !widget;
  if (fresh) widget = buildWidget();
  const { track, song, by, still, countHtml, name } = nowPlaying();
  const $ = (sel) => widget.querySelector(sel);
  widget.classList.toggle("is-waiting", still);
  $("[data-rdw-title]").textContent = song.name;
  $("[data-rdw-by]").textContent = by;
  $("[data-rdw-tag-title]").textContent = song.name;
  $("[data-rdw-tag-by]").textContent = by;
  const art = $("[data-rdw-art]");
  if (art.dataset.yt !== track.yt) { art.dataset.yt = track.yt; art.style.visibility = ""; art.src = thumbOf(track.yt); }
  setHtml($("[data-rdw-count]"), countHtml);
  $("[data-rdw-open]").setAttribute("aria-label", `${t("radio.tuneIn")}: ${name}`);
  $("[data-rdw-unfold]").setAttribute("aria-label", `${t("radio.title")}: ${name}`);

  const before = widgetSong;
  widgetSong = track.id;
  if (fresh) { rest(widget); foldSoon(); return; }
  rest(widget);
  if (before !== undefined && before !== track.id && widget.classList.contains("is-dot")) {
    // a new song while it rests: the dot beats once and says its name for a moment
    widget.classList.remove("is-beat", "has-tag");
    void widget.offsetWidth;
    widget.classList.add("is-beat", "has-tag");
    clearTimeout(tagTimer);
    tagTimer = setTimeout(() => widget?.classList.remove("has-tag", "is-beat"), TAG_MS);
  }
}

// --- the radio itself -------------------------------------------------------------------------

let R = null; // the radio you're tuned in to: { group, root, state, skew, source, player, … }

const serverNow = () => Date.now() + (R?.skew ?? 0);
const savedSource = () => { try { return localStorage.getItem(SOURCE_KEY) === "spotify" ? "spotify" : "youtube"; } catch { return "youtube"; } };

let ytReady = null;
function loadYouTube() {
  if (globalThis.YT?.Player) return Promise.resolve(globalThis.YT);
  if (!ytReady) ytReady = new Promise((resolve, reject) => {
    const before = globalThis.onYouTubeIframeAPIReady;
    globalThis.onYouTubeIframeAPIReady = () => { before?.(); resolve(globalThis.YT); };
    const s = document.createElement("script");
    s.src = YT_API;
    s.async = true;
    s.onerror = () => { ytReady = null; reject(new Error("youtube")); };
    document.head.appendChild(s);
  });
  return ytReady;
}

export function openRadio({ group }) {
  if (R && R.group.id === group.id) { setFloat(false); return; }
  if (R) closeRadio();
  dismissed = null;
  removeWidget(); // the radio itself stands in its place
  const root = document.createElement("div");
  root.className = "rd is-full is-silent";
  root.innerHTML = `
    <div class="rd-top">
      <button type="button" class="rd-icon" data-rd-mini aria-label="${t("radio.minimize")}">${icon("chevronDown", { size: 20 })}</button>
      <div class="rd-top-text"><b>${t("radio.title")}</b><span>${esc(group.name ?? "")}</span></div>
      <button type="button" class="rd-icon" data-rd-pocket-on data-rd-pocket-btn aria-label="${t("radio.pocket.lock")}" hidden>${icon("lock", { size: 18 })}</button>
      <button type="button" class="rd-leave" data-rd-leave>${t("radio.leave")}</button>
    </div>
    <div class="rd-stage">
      <div class="rd-screen">
        <div class="rd-player" id="rd-player"></div>
        <img class="rd-art" data-rd-art alt="" hidden />
        <div class="rd-screen-msg" data-rd-msg></div>
      </div>
      <div class="rd-now">
        <div class="rd-air">
          <span class="rd-air-dot" aria-hidden="true"></span><span class="rd-air-word" data-rd-air></span>
          <span class="rd-faces" data-rd-faces></span><span class="rd-count" data-rd-count></span>
        </div>
        <b class="rd-title" data-rd-title></b>
        <span class="rd-by" data-rd-by></span>
        <button type="button" class="rd-vizbtn" data-rd-viz-next aria-label="${t("radio.vizNext")}"><canvas class="rd-viz" data-rd-viz aria-hidden="true"></canvas></button>
        <div class="rd-dots" data-rd-dots aria-hidden="true">${"<i></i>".repeat(DOTS)}</div>
        <div class="rd-time">
          <b data-rd-pos>0:00</b><span data-rd-len></span>
          <button type="button" class="rd-skip rd-pause" data-rd-pause hidden></button>
          <button type="button" class="rd-skip" data-rd-skip hidden>${t("radio.skip")}</button>
        </div>
      </div>
      <button type="button" class="rd-icon rd-mini-pause" data-rd-pause-ic></button>
      <button type="button" class="rd-icon rd-size" data-rd-size></button>
      <button type="button" class="rd-icon rd-dockbtn" data-rd-dock aria-label="${t("radio.dock")}">${icon("trayDown", { size: 16 })}</button>
      <button type="button" class="rd-icon rd-expand" data-rd-full aria-label="${t("radio.open")}">${icon("chevronUp", { size: 18 })}</button>
      <button type="button" class="rd-icon rd-stop" data-rd-leave aria-label="${t("radio.leave")}">${icon("xmark", { size: 15 })}</button>
    </div>
    <div class="rd-body">
      <div data-rd-main>
        <div class="rd-services" role="group" aria-label="${t("radio.sourceLabel")}" data-rd-sources hidden>
          <button type="button" class="rd-service" data-rd-source="youtube"><b>YouTube</b><small>${t("radio.forEveryone")}</small></button>
          <button type="button" class="rd-service" data-rd-source="spotify"><b>Spotify</b><small>${t("radio.withPremium")}</small></button>
        </div>
        <div class="rd-note rd-pocket-note" data-rd-pocket-note hidden>
          <b class="rd-note-title">${t("radio.pocket.title")}</b>
          ${t("radio.pocket.how")}
          <span class="rd-note-actions">
            <button type="button" class="rd-pocket-go" data-rd-pocket-on>${t("radio.pocket.lock")}</button>
            <button type="button" class="rd-later" data-rd-pocket-close>${t("radio.ads.later")}</button>
          </span>
        </div>
        <div class="rd-note" data-rd-note hidden></div>
        <div class="rd-queue-head"><span>${t("radio.upNext")}</span><b data-rd-queue-n></b></div>
        <div class="rd-queue" data-rd-queue></div>
      </div>
      <div data-rd-search hidden>
        <div class="rd-queue-head"><span data-rd-search-title></span><button type="button" class="rd-text-btn" data-rd-search-close>${t("radio.backToQueue")}</button></div>
        <div class="rd-results" data-rd-results></div>
      </div>
    </div>
    <form class="rd-add" data-rd-add>
      <div class="rd-add-row">
        <label class="rd-field">
          <span class="rd-field-ic" aria-hidden="true">${icon("magnifyingglass", { size: 17 })}</span>
          <input type="text" class="rd-input" data-rd-input enterkeyhint="search" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="${t("radio.pasteLink")}" aria-label="${t("radio.pasteLink")}" />
        </label>
        <button type="submit" class="rd-add-btn" data-rd-add-btn>${t("radio.add")}</button>
      </div>
      <div class="rd-add-msg" data-rd-add-msg role="status"></div>
    </form>
    <div class="rd-pocket" data-rd-pocket hidden>
      <p class="rd-pocket-say">${t("radio.pocket.locked")}</p>
      <div class="rd-unlock" data-rd-unlock>
        <span class="rd-unlock-word" aria-hidden="true">${t("radio.pocket.slide")}</span>
        <button type="button" class="rd-unlock-knob" data-rd-unlock-knob aria-label="${t("radio.pocket.unlock")}">${icon("lock", { size: 20 })}</button>
      </div>
    </div>`;
  document.body.appendChild(root);
  R = {
    group, root, source: savedSource(), skew: 0,
    state: { ok: true, current: null, queue: [], listeners: [], canSearch: false, spotifyClientId: null },
    player: null, playerReady: false, loadedId: null, playerState: -1, startedTryingAt: 0,
    spotifyFor: null, spotifyError: null, spotifyMatch: null, timers: [], wake: null,
    adsOpen: !adsSeen(), reloadOnReturn: false,
    view: "main", searchQ: "", results: [], searchError: "", adding: null,
    shownId: undefined, dotsLit: -1, artFor: null,
    unmuteFor: null, unmuteAt: 0, hint: null,
    quietSince: null, // when the music ran out (no song on, none waiting)
    expecting: null,  // the player change we just asked for ({ state, until }): that one is ours, not the person's
    hiddenAt: 0,      // when the app last went to the background
    pocket: false,    // locked from inside (setPocket)
    slideHome: null,
    pauseCheck: null,
    leaveBack: enterLayer(() => setFloat(true)), // it opens full screen: Back shrinks it
  };
  requestAnimationFrame(() => root.classList.add("is-in"));
  applyLook();

  const $ = (sel) => root.querySelector(sel);
  $("[data-rd-mini]").addEventListener("click", () => setFloat(true));
  $("[data-rd-full]").addEventListener("click", () => setFloat(false));
  $(".rd-now").addEventListener("click", () => { if (root.classList.contains("is-float")) setFloat(false); });
  drawWidget(); // tuned in: neither the floating dot nor the strip in Home shows any more
  // the visualiser (js/ui/radio-viz.js): runs while a song plays on the full screen, rests otherwise
  $("[data-rd-viz-next]").addEventListener("click", (e) => { e.stopPropagation(); R?.viz?.next(); });
  import("./radio-viz.js").then((m) => {
    if (R?.root !== root) return;
    R.viz = m.startViz($("[data-rd-viz]"), {
      active: () => R?.root === root && root.classList.contains("is-full") && !root.classList.contains("is-pocket") && document.visibilityState === "visible",
      playing: () => Boolean(R?.state.current) && !R.state.current.pausedAt,
    });
  }).catch(() => { /* the radio plays without it */ });
  root.querySelectorAll("[data-rd-leave]").forEach((b) => b.addEventListener("click", leaveRadio));
  // shrunk, it's dragged by the strip under the video (the video itself stays YouTube's to touch)
  makeMovable(root, { handle: $(".rd-stage"), enabled: () => root.classList.contains("is-float") && !root.classList.contains("is-docked"), dockable: true });
  root.querySelectorAll("[data-rd-pause], [data-rd-pause-ic]").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!R?.state.current) return;
    if (R.state.current.pausedAt) shareResume(R); else sharePause(R);
  }));
  $("[data-rd-dock]").addEventListener("click", (e) => { e.stopPropagation(); setDocked(!prefDocked(), { tell: !prefDocked() }); });
  $("[data-rd-size]").addEventListener("click", (e) => {
    e.stopPropagation();
    const next = nextLook(root.dataset.look);
    R.lookFallback = next; // private mode can't store it: it lasts until the radio closes
    try { localStorage.setItem(LOOK_KEY, next); } catch { /* private mode */ }
    applyLook();
  });
  // the radio's own lock: on from its button (top bar, or the note that explains it), off by sliding
  root.querySelectorAll("[data-rd-pocket-on]").forEach((b) => b.addEventListener("click", () => setPocket(true)));
  $("[data-rd-pocket-close]").addEventListener("click", () => { rememberPocketSeen(); draw(); });
  wireUnlock($("[data-rd-unlock]"), $("[data-rd-unlock-knob]"));
  $("[data-rd-skip]").addEventListener("click", async (e) => {
    e.stopPropagation();
    const id = R?.state.current?.id;
    if (!id) return;
    await api({ op: "radioSkip", id });
    poll();
  });
  root.querySelectorAll("[data-rd-source]").forEach((b) => b.addEventListener("click", () => setSource(b.dataset.rdSource)));
  $("[data-rd-add]").addEventListener("submit", (e) => { e.preventDefault(); submitInput(); });
  $("[data-rd-input]").addEventListener("input", syncAddButton);
  $("[data-rd-search-close]").addEventListener("click", closeSearch);
  $("[data-rd-queue]").addEventListener("click", (e) => {
    const b = e.target.closest("[data-rd-item]");
    if (b) chooseFor(b.dataset.rdItem);
  });
  // "Added. Play it now": the song just added doesn't have to wait its turn
  $("[data-rd-add-msg]").addEventListener("click", (e) => {
    const b = e.target.closest("[data-rd-playnow]");
    if (b) queueAct("radioPlayNow", b.dataset.rdPlaynow);
  });
  $("[data-rd-results]").addEventListener("click", (e) => {
    const b = e.target.closest("[data-rd-pick]");
    if (b && !b.disabled) add(b.dataset.rdPick);
  });
  // a cover YouTube doesn't have in the large size comes back as a small grey placeholder
  const art = $("[data-rd-art]");
  const smaller = () => { if (art.dataset.yt && !art.src.includes("mqdefault")) art.src = thumbOf(art.dataset.yt); };
  art.addEventListener("load", () => { if (art.naturalWidth <= 120) smaller(); });
  art.addEventListener("error", smaller);
  $("[data-rd-note]").addEventListener("click", async (e) => {
    if (!R) return;
    if (e.target.closest("[data-rd-ads-open]")) { R.adsOpen = true; drawNote(); return; }
    if (e.target.closest("[data-rd-ads-close]")) { R.adsOpen = false; rememberAdsSeen(); drawNote(); return; }
    if (e.target.closest("[data-rd-yt-reload]")) { reloadPlayer(); R.adsOpen = false; rememberAdsSeen(); drawNote(); return; }
    if (e.target.closest("[data-rd-yt-signin]")) {
      // the link opens YouTube's sign-in by itself; when they come back the player starts afresh
      R.reloadOnReturn = true;
      R.adsOpen = false;
      rememberAdsSeen();
      setTimeout(() => { if (R) drawNote(); }, 400); // after the link has been followed
      return;
    }
    if (e.target.closest("[data-rd-sp-off]")) {
      const m = await import("./radio-spotify.js");
      m.disconnectSpotify();
      setSource("youtube");
      return;
    }
    if (!e.target.closest("[data-rd-connect]") || !R?.state.spotifyClientId) return;
    const m = await import("./radio-spotify.js");
    m.connectSpotify(R.state.spotifyClientId);
  });

  R.timers.push(setInterval(tick, TICK_MS), setInterval(poll, POLL_MS));
  document.addEventListener("visibilitychange", onVisible);
  keepAwake();
  draw();
  poll();
}

function onVisible() {
  if (R && document.visibilityState !== "visible") R.hiddenAt = Date.now();
  if (!R || document.visibilityState !== "visible") return;
  R.hiddenAt = Date.now(); // just back: the player may still be settling
  keepAwake();
  if (R.reloadOnReturn) { R.reloadOnReturn = false; reloadPlayer(); }
  poll();
}

/** Starts YouTube's player afresh, so it notices a sign-in made a moment ago in another tab. */
function reloadPlayer() {
  const r = R;
  if (!r || r.source !== "youtube") return;
  try { r.player?.destroy?.(); } catch { /* already gone */ }
  r.player = null;
  r.playerReady = false;
  r.loadedId = null;
  r.playerState = -1;
  r.unmuteFor = null;
  const screen = r.root.querySelector(".rd-screen");
  screen.querySelectorAll("iframe").forEach((n) => n.remove());
  if (!screen.querySelector("#rd-player")) {
    const slot = document.createElement("div");
    slot.className = "rd-player";
    slot.id = "rd-player";
    screen.prepend(slot);
  }
  playYouTube();
}

/**
 * The screen stays on while a song is on and the radio is full screen: an iPhone that locks
 * stops YouTube's player. In silence there is nothing to keep alive, so the phone may sleep
 * (a phone left locked from inside, in a pocket, doesn't stay lit after the music ends).
 */
async function keepAwake() {
  if (!R) return;
  const r = R;
  const want = r.root.classList.contains("is-full") && r.source === "youtube" && Boolean(r.state.current);
  try {
    if (want && !r.wake && !r.waking && navigator.wakeLock) {
      r.waking = true; // asked on every redraw: one request at a time
      const lock = await navigator.wakeLock.request("screen");
      r.waking = false;
      if (R !== r) { lock.release(); return; } // the radio was closed meanwhile
      r.wake = lock;
      lock.addEventListener?.("release", () => { if (r.wake === lock) r.wake = null; });
    } else if (!want && r.wake) { r.wake.release(); r.wake = null; }
  } catch { r.waking = false; /* not allowed right now (battery saver): the radio still plays */ }
}

/** Shrinks the radio to its floating player, or opens it full screen again. */
function setFloat(float) {
  if (!R) return;
  const root = R.root;
  if (float) setPocket(false);
  root.classList.toggle("is-float", float);
  root.classList.toggle("is-full", !float);
  if (float) rest(root);
  else { root.style.left = ""; root.style.top = ""; }
  keepAwake();
  // full screen, the phone's Back button shrinks it to the small player (the music goes on)
  R.leaveBack?.();
  R.leaveBack = float ? null : enterLayer(() => setFloat(true));
  settleQuiet(); // shrunk in silence, there is nothing to show
  placePlayer(); // put away, it goes to Home's slot; opened, it leaves it
}

/**
 * Gives the small player its look (video, small picture, name): a class change only, so the
 * video keeps playing where it is. Then the player is put back in its place, since its size changed.
 */
function applyLook() {
  if (!R) return;
  const root = R.root;
  let pref = null;
  try { pref = localStorage.getItem(LOOK_KEY); } catch { /* private mode */ }
  pref = R.lookFallback ?? pref;
  const look = lookNow({ pref, needsTap: R.hint === "sound" });
  if (root.dataset.look === look) return;
  root.dataset.look = look;
  const b = root.querySelector("[data-rd-size]");
  const grows = nextLook(look) === "video"; // at the smallest, the next step is back up
  setHtml(b, icon(grows ? "grow" : "shrink", { size: 16 }));
  b.setAttribute("aria-label", t(grows ? "radio.bigger" : "radio.smaller"));
  if (!root.classList.contains("is-float")) return;
  placePlayer();
  if (!root.classList.contains("is-docked")) rest(root);
}

/**
 * The radio's own lock, for an iPhone: there the phone's lock (and leaving the app) stops
 * YouTube's player, so the side button can't be used to put the phone away with music on.
 * Locked from inside, the screen is black and takes no touches except the slide that unlocks
 * it; the video goes on showing (a song may only play while its video shows) and so does the
 * song's name. The screen stays lit: that is what keeps the music alive.
 */
function setPocket(on) {
  if (!R) return;
  const root = R.root;
  const lock = Boolean(on) && root.classList.contains("is-full")
    && pocketOffered({ apple: isAppleTouch(), source: R.source, song: R.state.current });
  if (lock === R.pocket) return;
  R.pocket = lock;
  root.classList.toggle("is-pocket", lock);
  root.querySelector("[data-rd-pocket]").hidden = !lock;
  R.slideHome?.();
  if (lock) {
    rememberPocketSeen(); // found: the note that points at it has done its job
    if (R.view === "search") closeSearch();
    try { document.activeElement?.blur?.(); } catch { /* nothing held the keyboard */ }
    root.querySelector("[data-rd-unlock-knob]").focus({ preventScroll: true });
  }
  draw();
}

/** Slide to unlock: a drag along the track is what a pocket doesn't do by accident. */
function wireUnlock(track, knob) {
  let drag = null;
  const reach = () => Math.max(0, track.clientWidth - knob.offsetWidth - 8);
  const slide = (x) => {
    knob.style.transform = x ? `translateX(${x}px)` : "";
    track.style.setProperty("--p", reach() ? String(x / reach()) : "0");
  };
  if (R) R.slideHome = () => { drag = null; track.classList.remove("is-held"); slide(0); };
  knob.addEventListener("pointerdown", (e) => {
    if (drag) return;
    drag = { id: e.pointerId, x0: e.clientX };
    try { knob.setPointerCapture(e.pointerId); } catch { /* the drag still works while the finger stays on it */ }
    track.classList.add("is-held");
    e.preventDefault();
  });
  knob.addEventListener("pointermove", (e) => {
    if (drag?.id === e.pointerId) slide(unlockStep(e.clientX - drag.x0, reach()).x);
  });
  const drop = (e, cancelled) => {
    if (drag?.id !== e.pointerId) return;
    const step = unlockStep(e.clientX - drag.x0, reach());
    drag = null;
    track.classList.remove("is-held");
    slide(0);
    if (!cancelled && step.open) setPocket(false);
  };
  knob.addEventListener("pointerup", (e) => drop(e, false));
  knob.addEventListener("pointercancel", (e) => drop(e, true));
  // a keyboard or a screen reader presses it (a click that no finger made); a stray tap does nothing
  knob.addEventListener("click", (e) => { if (e.detail === 0) setPocket(false); });
}

/** Leaving by your own hand: while the music is still on, the invitation to tune in stays away. */
function leaveRadio() {
  if (!R) return;
  const on = Boolean(R.state.current || R.state.queue.length);
  closeRadio();
  if (on) { dismissed = "on"; setTimeout(() => { if (!R) tellDocked(); }, 420); }
}

export function closeRadio() {
  if (!R) return;
  const r = R;
  R = null;
  r.leaveBack?.();
  r.viz?.stop();
  document.querySelector("#home-radio .rdk-hold")?.remove();
  r.timers.forEach(clearInterval);
  document.removeEventListener("visibilitychange", onVisible);
  try { r.player?.destroy?.(); } catch { /* already gone */ }
  try { r.wake?.release?.(); } catch { /* already released */ }
  r.root.classList.remove("is-in");
  setTimeout(() => r.root.remove(), 280);
  api({ op: "radioLeave", group: r.group.id });
  // with music still on, the dot is back (unless they just closed it); in silence nothing floats
  glance = { ...r.state, group: r.group, listeners: r.state.listeners.filter((l) => l.username !== myName()) };
  setTimeout(drawWidget, 300);
}

async function poll() {
  if (!R || document.visibilityState === "hidden") return;
  const group = R.group.id;
  const t0 = Date.now();
  const out = await api({ op: "radio", group, listening: true, source: R.source });
  if (!R || R.group.id !== group) return;
  if (!out.ok) {
    if (out.errorType === "notMember") closeRadio();
    return;
  }
  R.skew = out.now - (t0 + Date.now()) / 2;
  R.state = out;
  draw();
  play();
}

// --- playing ----------------------------------------------------------------------------------

function tick() {
  if (!R) return;
  const before = R.state.current?.id ?? null;
  R.state = advance(R.state, serverNow());
  const now = R.state.current;
  if ((now?.id ?? null) !== before) {
    draw();
    play();
    poll(); // the server starts the next one too; this just hears about it sooner
  }
  drawClock();
  if (R.source === "youtube") syncYouTube();
  settleQuiet();
}

/**
 * Shrunk, the radio is only on screen while there is music: in silence it steps away but stays
 * tuned in, so a song someone adds starts by itself, and after a long silence it leaves.
 */
function settleQuiet() {
  if (!R) return;
  const step = quietStep({ float: R.root.classList.contains("is-float"), quietFor: R.quietSince === null ? null : Date.now() - R.quietSince });
  if (step === "leave") { closeRadio(); return; }
  const asleep = step === "sleep";
  if (asleep === R.root.classList.contains("is-asleep")) return;
  R.root.classList.toggle("is-asleep", asleep);
  placePlayer(); // asleep it holds no place in Home
}

function play() {
  if (!R) return;
  if (R.source === "spotify") { stopYouTube(); playSpotify(); } else playYouTube();
}

/** Pauses the song on air for everyone in the group (this phone at once, the others at their next ask). */
async function sharePause(r) {
  const cur = r.state.current;
  if (!cur || cur.pausedAt || !cur.startedAt) return;
  r.state = { ...r.state, current: { ...cur, pausedAt: serverNow(), pausedBy: myName(), pausedByName: null } };
  draw();
  holdPlayer(r);
  await api({ op: "radioPause", id: cur.id });
  if (R === r) poll();
}

/** Carries on from where it was paused, for everyone. */
async function shareResume(r) {
  const cur = r.state.current;
  if (!cur?.pausedAt) return;
  const { pausedAt, pausedBy, pausedByName, ...rest } = cur;
  r.state = { ...r.state, current: { ...rest, startedAt: cur.startedAt + Math.max(0, serverNow() - pausedAt) } };
  draw();
  holdPlayer(r);
  await api({ op: "radioResume", id: cur.id });
  if (R === r) poll();
}

/**
 * Makes this phone's player do what the group's radio is doing: stopped while it is paused,
 * playing again once someone resumes. `expecting` marks that one change as ours, so the player
 * reporting it isn't mistaken for the person pressing pause or play (anything they press right
 * after still counts as theirs).
 */
function holdPlayer(r) {
  const cur = r.state.current;
  if (!cur) return;
  if (r.source === "spotify") {
    const want = cur.pausedAt ? "paused" : "playing";
    if (r.spotifyHeld === want) return;
    r.spotifyHeld = want;
    if (want === "paused") import("./radio-spotify.js").then((m) => m.pauseSpotify?.()).catch(() => {});
    else { r.spotifyFor = null; playSpotify(); }
    return;
  }
  if (!r.player || !r.playerReady || r.loadedId !== cur.id) return;
  try {
    if (cur.pausedAt && (r.playerState === 1 || r.playerState === 3)) {
      r.expecting = { state: 2, until: Date.now() + 2500 };
      r.heldByUs = true;
      r.player.pauseVideo();
    } else if (!cur.pausedAt && r.heldByUs) {
      r.heldByUs = false;
      r.expecting = { state: 1, until: Date.now() + 2500 };
      r.startedTryingAt = Date.now();
      r.player.seekTo(offsetAt(cur, serverNow()), true);
      r.player.playVideo();
    }
  } catch { /* the player isn't ready: the next tick tries again */ }
}

async function playYouTube() {
  const r = R;
  const cur = r.state.current;
  if (!cur) { stopYouTube(); return; }
  if (!r.player) {
    r.startedTryingAt = Date.now();
    let YT;
    try { YT = await loadYouTube(); } catch { if (R === r) message(t("radio.noYouTube")); return; }
    if (R !== r || r.player) return;
    const at = r.state.current;
    if (!at) return;
    r.loadedId = at.id;
    // YouTube's regular player, not youtube-nocookie.com: that one never sees who is signed in,
    // so a YouTube Premium member got ads anyway. With this one, someone signed in to YouTube
    // in the same browser is recognised (no ads with Premium; the songs go in their history).
    r.player = new YT.Player("rd-player", {
      videoId: at.yt,
      playerVars: { autoplay: at.pausedAt ? 0 : 1, playsinline: 1, rel: 0, modestbranding: 1, start: Math.floor(offsetAt(at, serverNow())) },
      events: {
        onReady: () => {
          r.playerReady = true;
          if (r.state.current?.pausedAt) { r.heldByUs = true; return; } // the group has it paused: it waits
          try { r.player.playVideo(); } catch { /* blocked until a tap */ }
        },
        onStateChange: (e) => onPlayerState(r, e.data),
        onError: (e) => onPlayerError(r, e.data),
      },
    });
    return;
  }
  if (!r.playerReady || r.loadedId === cur.id) return;
  r.loadedId = cur.id;
  r.startedTryingAt = Date.now();
  try {
    r.heldByUs = Boolean(cur.pausedAt);
    if (cur.pausedAt) r.player.cueVideoById({ videoId: cur.yt, startSeconds: offsetAt(cur, serverNow()) }); // paused for everyone: ready, not playing
    else r.player.loadVideoById({ videoId: cur.yt, startSeconds: offsetAt(cur, serverNow()) });
  } catch { /* player not ready: the next tick retries */ r.loadedId = null; }
}

function stopYouTube() {
  if (!R?.player || !R.playerReady) return;
  try { R.player.stopVideo(); } catch { /* nothing playing */ }
  R.loadedId = null;
}

function onPlayerState(r, state) {
  if (R !== r) return;
  const before = r.playerState;
  r.playerState = state;
  const cur = r.state.current;
  const ours = Boolean(r.expecting) && r.expecting.state === state && Date.now() < r.expecting.until;
  if (ours || (r.expecting && Date.now() >= r.expecting.until)) r.expecting = null;
  // Paused with YouTube's own button: that pauses the radio for everyone, once it's clear the
  // person did it (and not the phone, which pauses a video when the app goes to the background).
  if (state === 2 && before === 1 && cur && !cur.pausedAt) {
    const theirs = () => pauseIsTheirs({ visible: document.visibilityState === "visible", sinceHidden: Date.now() - r.hiddenAt, sinceUnmute: Date.now() - r.unmuteAt, ours });
    clearTimeout(r.pauseCheck);
    if (theirs()) {
      const song = cur.id;
      r.pauseCheck = setTimeout(() => {
        if (R === r && r.playerState === 2 && r.state.current?.id === song && !r.state.current.pausedAt && theirs()) { r.heldByUs = true; sharePause(r); }
      }, 900);
    }
  }
  if (state === 1) clearTimeout(r.pauseCheck);
  // Play pressed in YouTube's player while the group has it paused: carry on for everyone.
  if (state === 1 && cur?.pausedAt && !ours) { r.heldByUs = false; shareResume(r); return; }
  if (state === 1 && cur) { // playing
    r.hint = null;
    message("");
    // the first phone to play a song tells everyone how long it is
    if (!cur.duration) {
      const d = Number(r.player.getDuration?.()) || 0;
      if (d > 0) { cur.duration = Math.round(d); api({ op: "radioReport", id: cur.id, duration: d }); draw(); }
    }
    resync(r, true);
  }
}

/**
 * What to do about a video that is playing with no sound. YouTube starts a video muted when the
 * phone won't let sound begin by itself, or when the person once muted a YouTube player in this
 * browser. "unmute": ask the player for sound, once per song (asking again can pause the video
 * on a phone that refuses); "hint": that didn't do it, so only a tap on the video will, and the
 * screen says so; "wait": give the first try a moment; "ok": there is sound.
 */
export function soundStep({ muted, triedFor, song, triedAt, now }) {
  if (!muted) return "ok";
  if (triedFor !== song) return "unmute";
  return now - triedAt > 1500 ? "hint" : "wait";
}

function checkSound(r, now) {
  if (r.playerState !== 1) return;
  let muted = false;
  try { muted = Boolean(r.player.isMuted?.()) || Number(r.player.getVolume?.() ?? 100) === 0; } catch { return; }
  const step = soundStep({ muted, triedFor: r.unmuteFor, song: r.loadedId, triedAt: r.unmuteAt, now });
  if (step === "unmute") {
    r.unmuteFor = r.loadedId;
    r.unmuteAt = now;
    try {
      r.player.unMute?.();
      if (Number(r.player.getVolume?.() ?? 100) < 10) r.player.setVolume?.(100);
    } catch { /* the hint below covers it */ }
  } else if (step === "hint" && r.hint !== "sound") {
    r.hint = "sound";
    message(t("radio.tapSound"));
    if (R === r) { setPocket(false); applyLook(); } // the tap it asks for has to reach the video
  } else if (step === "ok" && r.hint === "sound") {
    r.hint = null;
    message("");
    if (R === r) applyLook();
  }
}

/** Jumps the player to the radio's second when it has wandered (an ad, a pause, a slow start). */
function resync(r, force = false) {
  const cur = r.state.current;
  if (!cur || !r.playerReady || r.loadedId !== cur.id) return;
  let at = 0;
  try { at = Number(r.player.getCurrentTime?.()) || 0; } catch { return; }
  const want = offsetAt(cur, serverNow());
  if (cur.duration && want >= cur.duration - 1) return; // about to change anyway
  if (Math.abs(at - want) > DRIFT_S || (force && Math.abs(at - want) > 1.2)) { try { r.player.seekTo(want, true); } catch { /* next tick */ } }
}

let lastSync = 0;
function syncYouTube() {
  const r = R;
  if (!r.state.current) return;
  if (!r.player || (r.playerReady && r.loadedId !== r.state.current.id)) { playYouTube(); return; }
  holdPlayer(r);
  if (r.state.current.pausedAt) { if (r.hint !== "sound") message(""); return; } // paused for everyone: nothing to chase
  const now = Date.now();
  if (r.playerState === 1 && now - lastSync > 2000) { lastSync = now; resync(r); }
  checkSound(r, now);
  // sound needs a tap on some phones: say so instead of sitting silent
  if (r.playerState !== 1 && r.playerState !== 3 && now - r.startedTryingAt > 3500) message(t("radio.tapPlay"));
}

function onPlayerError(r, code) {
  if (R !== r) return;
  const cur = r.state.current;
  // gone, private, or its owner doesn't allow playing it outside YouTube: the same for everyone
  if (cur && [100, 101, 150].includes(Number(code))) {
    message(t("radio.cantPlay"));
    api({ op: "radioSkip", id: cur.id }).then(poll);
  }
}

async function playSpotify() {
  const r = R;
  const cur = r.state.current;
  if (!cur) return;
  const key = `${cur.id}:${r.state.queue.slice(0, 4).map((q) => q.id).join(",")}`;
  if (r.spotifyFor === key) return;
  r.spotifyFor = key;
  const m = await import("./radio-spotify.js");
  const out = await m.playOnSpotify(cur, offsetAt(cur, serverNow()) * 1000, r.state.queue);
  if (R !== r) return;
  r.spotifyError = out.ok ? null : out.error;
  r.spotifyMatch = out.ok ? out.match ?? null : null;
  if (!out.ok && out.error !== "noMatch") r.spotifyFor = null; // try again on the next poll
  drawNote();
}

async function setSource(source) {
  if (!R || R.source === source) return;
  R.source = source;
  R.spotifyFor = null;
  R.spotifyError = null;
  R.spotifyMatch = null;
  try { localStorage.setItem(SOURCE_KEY, source); } catch { /* private mode */ }
  if (source === "spotify") {
    const m = await import("./radio-spotify.js");
    if (!m.spotifyConnected()) R.spotifyError = "signIn";
  }
  draw();
  play();
  keepAwake();
  poll();
}

// --- finding and adding songs -----------------------------------------------------------------

/** The box at the bottom: a name is searched for here in the app, a YouTube link is added as it is. */
function submitInput() {
  if (!R) return;
  const input = R.root.querySelector("[data-rd-input]");
  const text = input.value.trim();
  if (!text) { input.focus(); return; }
  if (looksLikeLink(text)) { add(text); return; }
  if (!R.state.canSearch) { addMessage(t("radio.linkOnly"), true); return; }
  input.blur(); // the keyboard goes away so the results can be seen
  searchFor(text);
}

async function searchFor(q) {
  const r = R;
  r.view = "search";
  r.searchQ = q;
  r.results = null; // null: still looking
  r.searchError = "";
  addMessage("");
  drawSearch();
  const out = await api({ op: "radioSearch", q });
  if (R !== r || r.searchQ !== q || r.view !== "search") return;
  r.results = out.ok ? out.results : [];
  r.searchError = out.ok ? (out.results.length ? "" : t("radio.noResults")) : errText(out);
  drawSearch();
}

function closeSearch() {
  if (!R) return;
  R.view = "main";
  R.results = [];
  R.searchQ = "";
  R.root.querySelector("[data-rd-input]").value = "";
  addMessage("");
  drawSearch();
  syncAddButton();
}

async function add(url) {
  const r = R;
  if (!r || r.adding) return;
  r.adding = url;
  syncAddButton();
  drawSearch();
  addMessage(t("radio.adding"));
  const out = await api({ op: "radioAdd", group: r.group.id, url });
  if (R !== r) return;
  r.adding = null;
  if (!out.ok) {
    addMessage(errText(out), true);
  } else {
    if (r.view !== "search") r.root.querySelector("[data-rd-input]").value = "";
    // something is already playing or waiting: the new song can jump the queue in one tap
    const busy = Boolean(r.state.current) || r.state.queue.length > 0;
    addMessage(t("radio.added", { title: songOf(out.track.title, out.track.channel).name }), false, busy ? out.track.id : null);
    // in the queue at once (the poll that follows confirms it): a second tap can't add it twice
    if (!r.state.queue.some((q) => q.id === out.track.id)) r.state = { ...r.state, queue: [...r.state.queue, out.track] };
    draw();
  }
  syncAddButton();
  drawSearch();
  if (out.ok) poll();
}

function addMessage(text, isError = false, playNowId = null) {
  const el = R?.root.querySelector("[data-rd-add-msg]");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("is-error", isError);
  if (playNowId) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "rd-text-btn";
    b.dataset.rdPlaynow = playNowId;
    b.textContent = t("radio.playNow");
    el.append(" ", b);
  }
}

/**
 * What a waiting song can do, for anyone in the group: play now (the song on air gives way),
 * play next (ahead of the rest of the queue), or leave the queue (the person who added it).
 */
export function queueChoices(queue, id, me) {
  const i = queue.findIndex((q) => q.id === id);
  if (i < 0) return [];
  return ["now", ...(i > 0 ? ["next"] : []), ...(queue[i].by === me ? ["remove"] : [])];
}

async function chooseFor(id) {
  const r = R;
  if (!r) return;
  const q = r.state.queue.find((x) => x.id === id);
  const choices = queueChoices(r.state.queue, id, myName());
  if (!q || choices.length === 0) return;
  const song = songOf(q.title, q.channel);
  const { openActionSheet } = await import("./action-sheet.js");
  if (R !== r) return;
  const act = { now: ["radio.playNow", "radioPlayNow"], next: ["radio.playNext", "radioNext"], remove: ["radio.remove", "radioRemove"] };
  openActionSheet({
    title: esc(song.name),
    message: esc([song.artist, q.byName ? t("radio.addedBy", { name: q.byName }) : ""].filter(Boolean).join(" · ")),
    actions: [
      ...choices.map((c) => ({ label: t(act[c][0]), destructive: c === "remove", onSelect: () => queueAct(act[c][1], id) })),
      { label: t("app.cancel"), cancel: true },
    ],
  });
}

/** Plays a waiting song now or next, or takes it out; the queue shows it at once. */
async function queueAct(op, id) {
  const r = R;
  if (!r) return;
  const queue = [...r.state.queue];
  const i = queue.findIndex((q) => q.id === id);
  if (i < 0) return;
  const [song] = queue.splice(i, 1);
  // what the server is about to answer, drawn straight away
  if (op === "radioNext") r.state = { ...r.state, queue: [song, ...queue] };
  else if (op === "radioRemove") r.state = { ...r.state, queue };
  else r.state = { ...r.state, queue, current: { ...song, startedAt: serverNow() } };
  addMessage("");
  draw();
  if (op === "radioPlayNow") play();
  const out = await api({ op, id });
  if (R !== r) return;
  if (!out.ok) addMessage(errText(out), true);
  poll();
}

/** The button says what it will do with what's typed: search for a name, add a link. */
function syncAddButton() {
  if (!R) return;
  const input = R.root.querySelector("[data-rd-input]");
  const btn = R.root.querySelector("[data-rd-add-btn]");
  const searching = R.state.canSearch && !looksLikeLink(input.value);
  btn.textContent = searching ? t("radio.search") : t("radio.add");
  btn.disabled = Boolean(R.adding);
  const hint = R.state.canSearch ? t("radio.searchOrLink") : t("radio.pasteLink");
  input.placeholder = hint;
  input.setAttribute("aria-label", hint);
  input.setAttribute("enterkeyhint", searching ? "search" : "go");
  R.root.classList.toggle("can-search", Boolean(R.state.canSearch));
}

// --- drawing ----------------------------------------------------------------------------------

function message(text) {
  const el = R?.root.querySelector("[data-rd-msg]");
  if (el && el.textContent !== text) el.textContent = text;
}

function drawClock() {
  const cur = R.state.current;
  const pos = cur ? offsetAt(cur, serverNow()) : 0;
  const $ = (sel) => R.root.querySelector(sel);
  $("[data-rd-pos]").textContent = cur ? clock(cur.duration ? Math.min(pos, cur.duration) : pos) : "0:00";
  $("[data-rd-len]").textContent = cur?.duration ? `/ ${clock(cur.duration)}` : "";
  const lit = cur ? dotsOn(pos, cur.duration) : 0;
  if (lit !== R.dotsLit) {
    R.dotsLit = lit;
    R.root.querySelectorAll("[data-rd-dots] i").forEach((d, i) => d.classList.toggle("on", i < lit));
  }
}

function drawNote() {
  const el = R.root.querySelector("[data-rd-note]");
  const spotify = R.source === "spotify";
  const err = spotify ? R.spotifyError : null;
  const song = spotify && !err && R.spotifyMatch?.name ? [R.spotifyMatch.name, R.spotifyMatch.artist].filter(Boolean).join(" · ") : "";
  // drawn again only when what it says changes (it's asked to on every poll)
  const stamp = `${R.source}:${R.adsOpen}:${err}:${Boolean(R.state.spotifyClientId)}:${song}`;
  if (el.dataset.stamp === stamp) return;
  el.dataset.stamp = stamp;
  el.hidden = false;
  el.classList.toggle("is-link", !spotify && !R.adsOpen);
  if (!spotify) {
    // YouTube: how a Premium member gets rid of the ads; opened the first time, a quiet link after
    el.classList.remove("is-error");
    // The YouTube account is the browser's, not Boca0's: each of these opens YouTube to do it
    // there, and the player starts afresh when the person comes back, so it notices the change.
    el.innerHTML = R.adsOpen
      ? `<b class="rd-note-title">${esc(t("radio.ads.account"))}</b>
        ${esc(t("radio.ads.how"))}
        <span class="rd-note-actions">
          <a class="rd-connect" href="${YT_SIGN_IN}" target="_blank" rel="noopener" data-rd-yt-signin>${t("radio.ads.signIn")}</a>
          <a class="rd-later" href="${YT_SWITCH}" target="_blank" rel="noopener" data-rd-yt-signin>${t("radio.ads.switch")}</a>
          <a class="rd-later" href="${YT_SIGN_OUT}" target="_blank" rel="noopener" data-rd-yt-signin>${t("radio.ads.signOut")}</a>
        </span>
        <span class="rd-note-who">${esc(t("radio.ads.who"))}</span>
        <span class="rd-note-actions">
          <button type="button" class="rd-later" data-rd-yt-reload>${t("radio.ads.reload")}</button>
          <button type="button" class="rd-later" data-rd-ads-close>${t("radio.ads.later")}</button>
        </span>`
      : `<button type="button" class="rd-ads-link" data-rd-ads-open>${t("radio.ads.account")}</button>`;
    return;
  }
  const key = SPOTIFY_ERRORS.includes(err) ? err : "ok";
  el.classList.toggle("is-error", Boolean(err));
  const text = song ? t("radio.spotify.playing", { song }) : t(`radio.spotify.${key}`);
  el.innerHTML = `${esc(text)}
    <span class="rd-note-actions">${err === "signIn"
      ? `<button type="button" class="rd-connect" data-rd-connect>${t("radio.spotify.connect")}</button>`
      : `<button type="button" class="rd-later" data-rd-sp-off>${t("radio.spotify.disconnect")}</button>`}</span>`;
}

function drawSearch() {
  if (!R) return;
  const $ = (sel) => R.root.querySelector(sel);
  const on = R.view === "search";
  $("[data-rd-main]").hidden = on;
  $("[data-rd-search]").hidden = !on;
  if (!on) return;
  $("[data-rd-search-title]").textContent = t("radio.resultsFor", { q: R.searchQ });
  const box = $("[data-rd-results]");
  if (R.results === null) { setHtml(box, `<p class="rd-empty">${t("radio.searching")}</p>`); return; }
  if (R.searchError) { setHtml(box, `<p class="rd-empty">${esc(R.searchError)}</p>`); return; }
  const queued = new Set([R.state.current?.yt, ...R.state.queue.map((q) => q.yt)].filter(Boolean));
  setHtml(box, R.results.map((v) => {
    const inQueue = queued.has(v.yt);
    const busy = R.adding === v.yt;
    const song = songOf(v.title, v.channel);
    return `
      <button type="button" class="rd-result${inQueue ? " is-added" : ""}${busy ? " is-busy" : ""}" data-rd-pick="${esc(v.yt)}"${inQueue || R.adding ? " disabled" : ""}
              aria-label="${esc(`${song.name}, ${song.artist || v.channel} · ${inQueue ? t("radio.inQueue") : t("radio.add")}`)}">
        <img class="rd-thumb is-lg" src="${esc(thumbOf(v.yt))}" alt="" loading="lazy" />
        <span class="rd-item-text"><b>${esc(song.name)}</b><small>${esc(song.artist || v.channel)}${inQueue ? ` · ${t("radio.inQueue")}` : ""}</small></span>
        <span class="rd-len">${v.duration ? clock(v.duration) : ""}</span>
        <span class="rd-result-add" aria-hidden="true">${icon(inQueue ? "checkmark" : "plus", { size: 14 })}</span>
      </button>`;
  }).join(""));
}

function draw() {
  if (!R) return;
  const { current: cur, queue, listeners, spotifyClientId } = R.state;
  const $ = (sel) => R.root.querySelector(sel);
  R.root.classList.toggle("is-silent", !cur);
  R.root.classList.toggle("is-spotify", R.source === "spotify");
  if (cur || queue.length) R.quietSince = null;
  else if (R.quietSince === null) R.quietSince = Date.now();

  // the one moment that moves: a new song's name comes in
  const id = cur?.id ?? null;
  if (R.shownId !== id) {
    const first = R.shownId === undefined;
    R.shownId = id;
    const now = $(".rd-now");
    now.classList.remove("is-new");
    if (id && !first) { void now.offsetWidth; now.classList.add("is-new"); }
  }
  const song = cur ? songOf(cur.title, cur.channel) : null;
  $("[data-rd-title]").textContent = song ? song.name : queue.length ? t("radio.starting") : t("radio.silentTitle");
  // the small player has no "on air" line, so there "paused" goes in front of the artist
  setHtml($("[data-rd-by]"), song ? `${cur.pausedAt ? `<span class="rd-by-paused">${esc(t("radio.paused"))} · </span>` : ""}${esc([song.artist, t("radio.addedBy", { name: cur.byName })].filter(Boolean).join(" · "))}` : esc(t("radio.silentHint")));
  const paused = Boolean(cur?.pausedAt);
  R.root.classList.toggle("is-paused", paused);
  $("[data-rd-air]").textContent = !cur ? t("radio.quiet") : !paused ? t("radio.onAir")
    : cur.pausedByName && cur.pausedBy !== myName() ? t("radio.pausedBy", { name: cur.pausedByName }) : t("radio.paused");
  const pauseBtn = $("[data-rd-pause]");
  pauseBtn.hidden = !cur;
  pauseBtn.textContent = paused ? t("radio.resume") : t("radio.pause");
  pauseBtn.classList.toggle("is-primary", paused);
  const pauseIc = $("[data-rd-pause-ic]");
  pauseIc.hidden = !cur;
  setHtml(pauseIc, icon(paused ? "playFill" : "pauseFill", { size: 16 }));
  pauseIc.setAttribute("aria-label", paused ? t("radio.resume") : t("radio.pause"));
  setHtml($("[data-rd-faces]"), listeners.slice(0, MAX_FACES).map((l) => `<i title="${esc(l.name)}">${esc(initialOf(l.name))}</i>`).join("")
    + (listeners.length > MAX_FACES ? `<i class="is-more">+${listeners.length - MAX_FACES}</i>` : ""));
  $("[data-rd-count]").textContent = listeners.length > 1 ? t("radio.listening", { n: listeners.length }) : t("radio.alone");
  $("[data-rd-skip]").hidden = !cur;
  $("[data-rd-sources]").hidden = !spotifyClientId;
  R.root.querySelectorAll("[data-rd-source]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.rdSource === R.source)));

  // Spotify plays in its own app: the song's cover stands where the video would be
  const art = $("[data-rd-art]");
  const want = R.source === "spotify" && cur ? cur.yt : null;
  if (R.artFor !== want) {
    R.artFor = want;
    art.hidden = !want;
    if (want) { art.dataset.yt = want; art.src = thumbOf(want, true); }
  }

  $("[data-rd-queue-n]").textContent = queue.length ? String(queue.length) : "";
  setHtml($("[data-rd-queue]"), queue.length === 0
    ? `<p class="rd-empty">${t(R.state.canSearch ? "radio.queueEmptySearch" : "radio.queueEmpty")}</p>`
    : queue.map((q, i) => {
      const s = songOf(q.title, q.channel);
      return `
      <button type="button" class="rd-item" data-rd-item="${esc(q.id)}" aria-label="${esc(`${s.name}${s.artist ? `, ${s.artist}` : ""}. ${t("radio.choose")}`)}">
        <span class="rd-item-n">${String(i + 1).padStart(2, "0")}</span>
        <img class="rd-thumb" src="${esc(thumbOf(q.yt))}" alt="" loading="lazy" />
        <span class="rd-item-text"><b>${esc(s.name)}</b><small>${esc([s.artist, q.byName].filter(Boolean).join(" · "))}</small></span>
        <span class="rd-len">${q.duration ? clock(q.duration) : ""}</span>
        <span class="rd-item-more" aria-hidden="true"><i></i><i></i><i></i></span>
      </button>`;
    }).join(""));
  if (!cur) message("");
  // the radio's own lock: offered on an iPhone while a YouTube song is on; its note until it's been used
  const lockable = pocketOffered({ apple: isAppleTouch(), source: R.source, song: cur });
  if (R.pocket && !lockable) { setPocket(false); return; } // the music ran out: nothing to stay locked for
  $("[data-rd-pocket-btn]").hidden = !lockable;
  $("[data-rd-pocket-note]").hidden = !lockable || pocketSeen();
  keepAwake();
  syncAddButton();
  drawNote();
  drawClock();
  drawSearch();
}
