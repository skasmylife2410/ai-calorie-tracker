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
// Outside Boca0 (phone locked, another app) phones stop a YouTube player: only Spotify carries on.

import { apiFetch } from "../net.js";
import { enterLayer } from "../back.js";
import { t } from "../i18n.js";
import { icon } from "./icons.js";

const POLL_MS = 12000;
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
const adsSeen = () => { try { return localStorage.getItem(ADS_SEEN_KEY) === "1"; } catch { return true; } };
const rememberAdsSeen = () => { try { localStorage.setItem(ADS_SEEN_KEY, "1"); } catch { /* private mode */ } };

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

/** Seconds into `track` at `now` (server time, ms); 0 before it starts. */
export function offsetAt(track, now) {
  return track?.startedAt ? Math.max(0, (now - track.startedAt) / 1000) : 0;
}

/**
 * The station a moment later, without asking the server: when the song on air has run its length
 * the next in the queue starts where it ended. (The server does the same; this keeps the music
 * gapless between polls.)
 */
export function advance(state, now) {
  let { current, queue } = state;
  queue = [...(queue ?? [])];
  while (current && current.duration && current.startedAt + current.duration * 1000 <= now) {
    const ended = current.startedAt + current.duration * 1000;
    const next = queue.shift();
    current = next ? { ...next, startedAt: ended } : null;
  }
  return { ...state, current, queue };
}

/** Looks like a YouTube link or video id (so it's added straight away, not searched for). */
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
    const r = el.getBoundingClientRect();
    at = placeWidget(pos, { w: r.width, h: r.height }, viewNow());
  }
  el.classList.toggle("is-gliding", glide);
  el.style.left = `${Math.round(at.left)}px`;
  el.style.top = `${Math.round(at.top)}px`;
  if (glide) setTimeout(() => el.classList.remove("is-gliding"), 320);
}

/** Lets `el` be dragged by `handle` (itself by default); let go, it rests against the nearer side. */
function makeMovable(el, { handle = el, enabled = () => true } = {}) {
  let drag = null;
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
    if (!moved) return;
    el.classList.remove("is-dragging");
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
  globalThis.addEventListener("resize", () => {
    if (widget) rest(widget);
    if (R?.root.classList.contains("is-float")) rest(R.root);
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
        <button type="button" class="rdw-x" data-rdw-x aria-label="${esc(t("radio.hide"))}">${icon("xmark", { size: 12 })}</button>
      </div>
    </div>
    <span class="rdw-tag" aria-hidden="true"><b data-rdw-tag-title></b><small data-rdw-tag-by></small></span>
    <button type="button" class="rdw-dot" data-rdw-unfold>
      <span class="rdw-eq is-small" aria-hidden="true">${eqHtml(5)}</span>
      <i class="rdw-live" aria-hidden="true"></i>
    </button>`;
  document.body.appendChild(el);
  makeMovable(el);
  el.addEventListener("pointerdown", () => { if (el.classList.contains("is-card")) foldSoon(); });
  el.addEventListener("click", (e) => {
    if (e.target.closest("[data-rdw-x]")) { dismissed = "on"; removeWidget({ fade: true }); return; }
    if (e.target.closest("[data-rdw-unfold]") || e.target.closest(".rdw-tag")) { setFolded(false); return; }
    if (e.target.closest("[data-rdw-open]") && glance?.group) openRadio({ group: glance.group });
  });
  // a cover YouTube doesn't have is simply not shown (the dark tile stays)
  el.querySelector("[data-rdw-art]").addEventListener("error", (e) => { e.target.style.visibility = "hidden"; });
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add("is-in")));
  return el;
}

function drawWidget() {
  if (R || !glance?.group || !document.getElementById("app-root")) { removeWidget(); return; }
  const on = Boolean(glance.current || glance.queue.length);
  const next = widgetShows(dismissed, on ? "on" : "silent");
  dismissed = next.closedIn;
  if (!next.show) { removeWidget({ fade: true }); return; }
  const fresh = !widget;
  if (fresh) widget = buildWidget();
  const track = glance.current ?? glance.queue[0];
  const song = songOf(track.title, track.channel);
  const by = [song.artist, track.byName ? t("radio.addedBy", { name: track.byName }) : ""].filter(Boolean).join(" · ") || t("radio.title");
  const n = glance.listeners.length;
  const $ = (sel) => widget.querySelector(sel);
  widget.classList.toggle("is-waiting", !glance.current); // queued, not started: the display holds still
  $("[data-rdw-title]").textContent = song.name;
  $("[data-rdw-by]").textContent = by;
  $("[data-rdw-tag-title]").textContent = song.name;
  $("[data-rdw-tag-by]").textContent = by;
  const art = $("[data-rdw-art]");
  if (art.dataset.yt !== track.yt) { art.dataset.yt = track.yt; art.style.visibility = ""; art.src = thumbOf(track.yt); }
  // the red light says "on air"; beside it, how many are listening (a dot-matrix number)
  setHtml($("[data-rdw-count]"), !glance.current ? esc(t("radio.waitingShort"))
    : `<i class="lv-dot" aria-hidden="true"></i>${n > 0 ? esc(t("radio.listening", { n })).replace(String(n), `<b>${n}</b>`) : esc(t("radio.onAir"))}`);
  const label = `${t("radio.title")}: ${[song.name, song.artist].filter(Boolean).join(", ")}`;
  $("[data-rdw-open]").setAttribute("aria-label", `${t("radio.tuneIn")}: ${[song.name, song.artist].filter(Boolean).join(", ")}`);
  $("[data-rdw-unfold]").setAttribute("aria-label", label);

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
        <div class="rd-dots" data-rd-dots aria-hidden="true">${"<i></i>".repeat(DOTS)}</div>
        <div class="rd-time">
          <b data-rd-pos>0:00</b><span data-rd-len></span>
          <button type="button" class="rd-skip" data-rd-skip hidden>${t("radio.skip")}</button>
        </div>
      </div>
      <button type="button" class="rd-icon rd-expand" data-rd-full aria-label="${t("radio.open")}">${icon("chevronUp", { size: 18 })}</button>
      <button type="button" class="rd-icon rd-stop" data-rd-leave aria-label="${t("radio.leave")}">${icon("xmark", { size: 15 })}</button>
    </div>
    <div class="rd-body">
      <div data-rd-main>
        <div class="rd-services" role="group" aria-label="${t("radio.sourceLabel")}" data-rd-sources hidden>
          <button type="button" class="rd-service" data-rd-source="youtube"><b>YouTube</b><small>${t("radio.forEveryone")}</small></button>
          <button type="button" class="rd-service" data-rd-source="spotify"><b>Spotify</b><small>${t("radio.withPremium")}</small></button>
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
    </form>`;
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
    leaveBack: enterLayer(() => setFloat(true)), // it opens full screen: Back shrinks it
  };
  requestAnimationFrame(() => root.classList.add("is-in"));

  const $ = (sel) => root.querySelector(sel);
  $("[data-rd-mini]").addEventListener("click", () => setFloat(true));
  $("[data-rd-full]").addEventListener("click", () => setFloat(false));
  $(".rd-now").addEventListener("click", () => { if (root.classList.contains("is-float")) setFloat(false); });
  root.querySelectorAll("[data-rd-leave]").forEach((b) => b.addEventListener("click", leaveRadio));
  // shrunk, it's dragged by the strip under the video (the video itself stays YouTube's to touch)
  makeMovable(root, { handle: $(".rd-stage"), enabled: () => root.classList.contains("is-float") });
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
  $("[data-rd-queue]").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-rd-remove]");
    if (!b) return;
    await api({ op: "radioRemove", id: b.dataset.rdRemove });
    poll();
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
  if (!R || document.visibilityState !== "visible") return;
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

/** The screen stays on while the radio is full screen: a locked phone stops YouTube's player. */
async function keepAwake() {
  if (!R) return;
  const want = R.root.classList.contains("is-full") && R.source === "youtube";
  try {
    if (want && !R.wake && navigator.wakeLock) {
      R.wake = await navigator.wakeLock.request("screen");
      R.wake.addEventListener?.("release", () => { if (R) R.wake = null; });
    } else if (!want && R.wake) { R.wake.release(); R.wake = null; }
  } catch { /* not allowed right now (battery saver): the radio still plays */ }
}

/** Shrinks the radio to its floating player, or opens it full screen again. */
function setFloat(float) {
  if (!R) return;
  const root = R.root;
  root.classList.toggle("is-float", float);
  root.classList.toggle("is-full", !float);
  if (float) rest(root);
  else { root.style.left = ""; root.style.top = ""; }
  keepAwake();
  // full screen, the phone's Back button shrinks it to the small player (the music goes on)
  R.leaveBack?.();
  R.leaveBack = float ? null : enterLayer(() => setFloat(true));
  settleQuiet(); // shrunk in silence, there is nothing to show
}

/** Leaving by your own hand: while the music is still on, the invitation to tune in stays away. */
function leaveRadio() {
  if (!R) return;
  const on = Boolean(R.state.current || R.state.queue.length);
  closeRadio();
  if (on) dismissed = "on";
}

export function closeRadio() {
  if (!R) return;
  const r = R;
  R = null;
  r.leaveBack?.();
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
  R.root.classList.toggle("is-asleep", step === "sleep");
}

function play() {
  if (!R) return;
  if (R.source === "spotify") { stopYouTube(); playSpotify(); } else playYouTube();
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
      playerVars: { autoplay: 1, playsinline: 1, rel: 0, modestbranding: 1, start: Math.floor(offsetAt(at, serverNow())) },
      events: {
        onReady: () => { r.playerReady = true; try { r.player.playVideo(); } catch { /* blocked until a tap */ } },
        onStateChange: (e) => onPlayerState(r, e.data),
        onError: (e) => onPlayerError(r, e.data),
      },
    });
    return;
  }
  if (!r.playerReady || r.loadedId === cur.id) return;
  r.loadedId = cur.id;
  r.startedTryingAt = Date.now();
  try { r.player.loadVideoById({ videoId: cur.yt, startSeconds: offsetAt(cur, serverNow()) }); } catch { /* player not ready: the next tick retries */ r.loadedId = null; }
}

function stopYouTube() {
  if (!R?.player || !R.playerReady) return;
  try { R.player.stopVideo(); } catch { /* nothing playing */ }
  R.loadedId = null;
}

function onPlayerState(r, state) {
  if (R !== r) return;
  r.playerState = state;
  const cur = r.state.current;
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
  } else if (step === "ok" && r.hint === "sound") {
    r.hint = null;
    message("");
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
    addMessage(t("radio.added", { title: songOf(out.track.title, out.track.channel).name }));
    // in the queue at once (the poll that follows confirms it): a second tap can't add it twice
    if (!r.state.queue.some((q) => q.id === out.track.id)) r.state = { ...r.state, queue: [...r.state.queue, out.track] };
    draw();
  }
  syncAddButton();
  drawSearch();
  if (out.ok) poll();
}

function addMessage(text, isError = false) {
  const el = R?.root.querySelector("[data-rd-add-msg]");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("is-error", isError);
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
    el.innerHTML = R.adsOpen
      ? `${esc(t("radio.ads.how"))}
        <span class="rd-note-actions">
          <a class="rd-connect" href="${YT_SIGN_IN}" target="_blank" rel="noopener" data-rd-yt-signin>${t("radio.ads.signIn")}</a>
          <button type="button" class="rd-later" data-rd-ads-close>${t("radio.ads.later")}</button>
        </span>`
      : `<button type="button" class="rd-ads-link" data-rd-ads-open>${t("radio.ads.link")}</button>`;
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
  $("[data-rd-by]").textContent = song ? [song.artist, t("radio.addedBy", { name: cur.byName })].filter(Boolean).join(" · ") : t("radio.silentHint");
  $("[data-rd-air]").textContent = cur ? t("radio.onAir") : t("radio.quiet");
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

  const me = myName();
  $("[data-rd-queue-n]").textContent = queue.length ? String(queue.length) : "";
  setHtml($("[data-rd-queue]"), queue.length === 0
    ? `<p class="rd-empty">${t(R.state.canSearch ? "radio.queueEmptySearch" : "radio.queueEmpty")}</p>`
    : queue.map((q, i) => {
      const s = songOf(q.title, q.channel);
      return `
      <div class="rd-item">
        <span class="rd-item-n">${String(i + 1).padStart(2, "0")}</span>
        <img class="rd-thumb" src="${esc(thumbOf(q.yt))}" alt="" loading="lazy" />
        <span class="rd-item-text"><b>${esc(s.name)}</b><small>${esc([s.artist, q.byName].filter(Boolean).join(" · "))}</small></span>
        <span class="rd-len">${q.duration ? clock(q.duration) : ""}</span>
        ${q.by === me ? `<button type="button" class="rd-icon rd-remove" data-rd-remove="${esc(q.id)}" aria-label="${t("radio.remove")}">${icon("xmark", { size: 13 })}</button>` : ""}
      </div>`;
    }).join(""));
  if (!cur) message("");
  syncAddButton();
  drawNote();
  drawClock();
  drawSearch();
}
