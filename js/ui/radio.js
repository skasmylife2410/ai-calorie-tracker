// radio.js — the group radio: everyone in a group hears the same song at the same second while
// they train. Anyone adds songs (a YouTube link, or a search when the server has a YouTube key);
// they play in order. The server keeps the queue and when each song started (api/_radio.js);
// this plays it: YouTube's own player by default, or the person's Spotify (radio-spotify.js).
//
// One element lives on <body> for as long as you're tuned in. Full screen it's the radio; shrunk
// it's a small bar above the tab bar, so the music carries on while you log a meal or look at Us.
// The YouTube player never moves in the page (moving an iframe restarts it); only CSS changes.
// Outside Boca0 (phone locked, another app) phones stop a YouTube player: only Spotify carries on.

import { apiFetch } from "../net.js";
import { t } from "../i18n.js";
import { icon } from "./icons.js";

const POLL_MS = 12000;
const CARD_POLL_MS = 45000;
const TICK_MS = 500;
const DRIFT_S = 2.5;          // further off than this and the player jumps to where the radio is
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

// --- the card on Us ---------------------------------------------------------------------------

let pendingOpen = false;
/** Opens the radio as soon as its card on Us is drawn (from a notification, or back from Spotify). */
export function requestRadioOpen() { pendingOpen = true; }

export function renderRadioCard(el, { group } = {}) {
  if (!el || !group?.id) return;
  const draw = async () => {
    if (!el.isConnected || document.visibilityState === "hidden") return;
    const out = R && R.group.id === group.id ? R.state : await api({ op: "radio", group: group.id });
    if (!el.isConnected || !out?.ok) return;
    const n = out.listeners.length;
    const tuned = Boolean(R && R.group.id === group.id);
    const line = out.current ? esc(out.current.title)
      : out.queue.length ? t("radio.waiting", { n: out.queue.length })
      : t("radio.silent");
    el.innerHTML = `
      <div class="lv-card card rd-card">
        <div class="lv-head">
          <div class="lv-head-text">
            <b>${t("radio.title")}</b>
            <span>${out.current ? `<i class="rd-bars" aria-hidden="true"><i></i><i></i><i></i></i>` : ""}${line}${n ? ` · ${t("radio.listening", { n })}` : ""}</span>
          </div>
          <button type="button" class="lv-go rd-go" data-rd-open>${icon("speaker", { size: 15 })}${tuned ? t("radio.open") : out.current || out.queue.length ? t("radio.tuneIn") : t("radio.start")}</button>
        </div>
      </div>`;
    el.querySelector("[data-rd-open]").addEventListener("click", () => openRadio({ group }));
    if (pendingOpen) { pendingOpen = false; openRadio({ group }); }
  };
  draw();
  const timer = setInterval(() => { if (!el.isConnected) clearInterval(timer); else draw(); }, CARD_POLL_MS);
  const again = () => { if (!el.isConnected) globalThis.removeEventListener("boca0:radio-changed", again); else draw(); };
  globalThis.addEventListener("boca0:radio-changed", again);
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
  if (R && R.group.id === group.id) { setMini(false); return; }
  if (R) closeRadio();
  const root = document.createElement("div");
  root.className = "rd is-full";
  root.innerHTML = `
    <div class="rd-top">
      <button type="button" class="rd-icon" data-rd-mini aria-label="${t("radio.minimize")}">${icon("chevronDown", { size: 20 })}</button>
      <div class="rd-top-text"><b>${t("radio.title")}</b><span>${esc(group.name ?? "")}</span></div>
      <button type="button" class="rd-leave" data-rd-leave>${t("radio.leave")}</button>
    </div>
    <div class="rd-stage">
      <div class="rd-screen"><div class="rd-player" id="rd-player"></div><div class="rd-screen-msg" data-rd-msg></div></div>
      <div class="rd-now">
        <b class="rd-title" data-rd-title></b>
        <span class="rd-by" data-rd-by></span>
        <div class="rd-progress"><i data-rd-bar></i></div>
        <div class="rd-clock"><b data-rd-pos>0:00</b><span data-rd-len></span></div>
      </div>
      <button type="button" class="rd-icon rd-expand" data-rd-full aria-label="${t("radio.open")}">${icon("chevronUp", { size: 18 })}</button>
      <button type="button" class="rd-icon rd-stop" data-rd-leave aria-label="${t("radio.leave")}">${icon("xmark", { size: 15 })}</button>
    </div>
    <div class="rd-body">
      <div class="rd-row">
        <div class="rd-source" role="group" aria-label="${t("radio.sourceLabel")}" data-rd-sources hidden>
          <button type="button" data-rd-source="youtube">YouTube</button>
          <button type="button" data-rd-source="spotify">Spotify</button>
        </div>
        <span class="rd-people" data-rd-people></span>
        <button type="button" class="rd-skip" data-rd-skip hidden>${t("radio.skip")}</button>
      </div>
      <div class="rd-note" data-rd-note hidden></div>
      <div class="rd-queue-head">${t("radio.upNext")}</div>
      <div class="rd-queue" data-rd-queue></div>
    </div>
    <form class="rd-add" data-rd-add>
      <div class="rd-results" data-rd-results hidden></div>
      <div class="rd-add-row">
        <input type="text" class="rd-input" data-rd-input enterkeyhint="go" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="${t("radio.pasteLink")}" aria-label="${t("radio.pasteLink")}" />
        <button type="submit" class="rd-add-btn" data-rd-add-btn>${t("radio.add")}</button>
      </div>
      <div class="rd-add-msg" data-rd-add-msg role="status"></div>
    </form>`;
  document.body.appendChild(root);
  R = {
    group, root, source: savedSource(), skew: 0,
    state: { ok: true, current: null, queue: [], listeners: [], canSearch: false, spotifyClientId: null },
    player: null, playerReady: false, loadedId: null, playerState: -1, startedTryingAt: 0,
    spotifyFor: null, spotifyError: null, timers: [], wake: null,
    adsOpen: !adsSeen(), reloadOnReturn: false,
  };
  document.documentElement.setAttribute("data-radio", "full");
  requestAnimationFrame(() => root.classList.add("is-in"));

  const $ = (sel) => root.querySelector(sel);
  $("[data-rd-mini]").addEventListener("click", () => setMini(true));
  $("[data-rd-full]").addEventListener("click", () => setMini(false));
  root.querySelector(".rd-now").addEventListener("click", () => { if (root.classList.contains("is-mini")) setMini(false); });
  root.querySelectorAll("[data-rd-leave]").forEach((b) => b.addEventListener("click", closeRadio));
  $("[data-rd-skip]").addEventListener("click", async () => {
    const id = R?.state.current?.id;
    if (!id) return;
    await api({ op: "radioSkip", id });
    poll();
  });
  root.querySelectorAll("[data-rd-source]").forEach((b) => b.addEventListener("click", () => setSource(b.dataset.rdSource)));
  $("[data-rd-add]").addEventListener("submit", (e) => { e.preventDefault(); addFromInput(); });
  $("[data-rd-queue]").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-rd-remove]");
    if (!b) return;
    await api({ op: "radioRemove", id: b.dataset.rdRemove });
    poll();
  });
  $("[data-rd-results]").addEventListener("click", (e) => {
    const b = e.target.closest("[data-rd-pick]");
    if (b) add(b.dataset.rdPick);
  });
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
    if (!e.target.closest("[data-rd-connect]") || !R?.state.spotifyClientId) return;
    const m = await import("./radio-spotify.js");
    m.connectSpotify(R.state.spotifyClientId);
  });

  R.timers.push(setInterval(tick, TICK_MS), setInterval(poll, POLL_MS));
  document.addEventListener("visibilitychange", onVisible);
  keepAwake();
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

function setMini(mini) {
  if (!R) return;
  R.root.classList.toggle("is-mini", mini);
  R.root.classList.toggle("is-full", !mini);
  document.documentElement.setAttribute("data-radio", mini ? "mini" : "full");
  keepAwake();
  globalThis.dispatchEvent(new Event("boca0:radio-changed"));
}

export function closeRadio() {
  if (!R) return;
  const r = R;
  R = null;
  r.timers.forEach(clearInterval);
  document.removeEventListener("visibilitychange", onVisible);
  try { r.player?.destroy?.(); } catch { /* already gone */ }
  try { r.wake?.release?.(); } catch { /* already released */ }
  document.documentElement.removeAttribute("data-radio");
  r.root.classList.remove("is-in");
  setTimeout(() => r.root.remove(), 280);
  api({ op: "radioLeave", group: r.group.id });
  globalThis.dispatchEvent(new Event("boca0:radio-changed"));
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
    message("");
    // the first phone to play a song tells everyone how long it is
    if (!cur.duration) {
      const d = Number(r.player.getDuration?.()) || 0;
      if (d > 0) { cur.duration = Math.round(d); api({ op: "radioReport", id: cur.id, duration: d }); draw(); }
    }
    resync(r, true);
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
  if (!out.ok && out.error !== "noMatch") r.spotifyFor = null; // try again on the next poll
  drawNote();
}

async function setSource(source) {
  if (!R || R.source === source) return;
  R.source = source;
  R.spotifyFor = null;
  R.spotifyError = null;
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

// --- adding -----------------------------------------------------------------------------------

async function addFromInput() {
  if (!R) return;
  const input = R.root.querySelector("[data-rd-input]");
  const text = input.value.trim();
  if (!text) return;
  if (looksLikeLink(text)) return add(text);
  if (!R.state.canSearch) return addMessage(t("radio.linkOnly"), true);
  addMessage(t("radio.searching"));
  const out = await api({ op: "radioSearch", q: text });
  if (!R) return;
  const box = R.root.querySelector("[data-rd-results]");
  if (!out.ok || out.results.length === 0) {
    box.hidden = true;
    return addMessage(out.ok ? t("radio.noResults") : out.message || t("radio.failed"), true);
  }
  addMessage("");
  box.hidden = false;
  box.innerHTML = out.results.map((v) => `
    <button type="button" class="rd-result" data-rd-pick="${esc(v.yt)}">
      <span class="rd-result-text"><b>${esc(v.title)}</b><small>${esc(v.channel)}</small></span>
      <span class="rd-result-len">${v.duration ? clock(v.duration) : ""}</span>
      <span class="rd-result-add" aria-hidden="true">${icon("plus", { size: 14 })}</span>
    </button>`).join("");
}

async function add(url) {
  if (!R) return;
  const btn = R.root.querySelector("[data-rd-add-btn]");
  btn.disabled = true;
  addMessage(t("radio.adding"));
  const out = await api({ op: "radioAdd", group: R.group.id, url });
  if (!R) return;
  btn.disabled = false;
  if (!out.ok) return addMessage(out.message || t("radio.failed"), true);
  R.root.querySelector("[data-rd-input]").value = "";
  R.root.querySelector("[data-rd-results]").hidden = true;
  addMessage(t("radio.added", { title: out.track.title }));
  poll();
}

function addMessage(text, isError = false) {
  const el = R?.root.querySelector("[data-rd-add-msg]");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("is-error", isError);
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
  $("[data-rd-len]").textContent = cur?.duration ? ` / ${clock(cur.duration)}` : "";
  $("[data-rd-bar]").style.width = `${cur?.duration ? Math.min(100, (pos / cur.duration) * 100).toFixed(1) : 0}%`;
}

function drawNote() {
  const el = R.root.querySelector("[data-rd-note]");
  const spotify = R.source === "spotify";
  const err = spotify ? R.spotifyError : null;
  // drawn again only when what it says changes (it's redrawn on every poll otherwise)
  const stamp = `${R.source}:${R.adsOpen}:${err}:${Boolean(R.state.spotifyClientId)}`;
  if (el.dataset.stamp === stamp) return;
  el.dataset.stamp = stamp;
  el.hidden = false;
  el.classList.toggle("is-link", !spotify && !R.adsOpen);
  if (!spotify) {
    // YouTube: how to stop the ads, opened the first time and a quiet link afterwards
    el.classList.remove("is-error");
    el.innerHTML = R.adsOpen
      ? `${esc(t("radio.ads.how"))}${R.state.spotifyClientId ? ` ${esc(t("radio.ads.spotify"))}` : ""}
        <span class="rd-note-actions">
          <a class="rd-connect" href="${YT_SIGN_IN}" target="_blank" rel="noopener" data-rd-yt-signin>${t("radio.ads.signIn")}</a>
          <button type="button" class="rd-later" data-rd-ads-close>${t("radio.ads.later")}</button>
        </span>`
      : `<button type="button" class="rd-ads-link" data-rd-ads-open>${t("radio.ads.link")}</button>`;
    return;
  }
  const key = SPOTIFY_ERRORS.includes(err) ? err : "ok";
  el.classList.toggle("is-error", Boolean(err));
  el.innerHTML = `${esc(t(`radio.spotify.${key}`))}${err === "signIn" ? ` <button type="button" class="rd-connect" data-rd-connect>${t("radio.spotify.connect")}</button>` : ""}`;
}

function draw() {
  if (!R) return;
  const { current: cur, queue, listeners, canSearch, spotifyClientId } = R.state;
  const $ = (sel) => R.root.querySelector(sel);
  R.root.classList.toggle("is-silent", !cur);
  R.root.classList.toggle("is-spotify", R.source === "spotify");
  $("[data-rd-title]").textContent = cur ? cur.title : queue.length ? t("radio.starting") : t("radio.silentTitle");
  $("[data-rd-by]").textContent = cur ? [cur.channel, t("radio.addedBy", { name: cur.byName })].filter(Boolean).join(" · ") : t("radio.silentHint");
  $("[data-rd-skip]").hidden = !cur;
  $("[data-rd-sources]").hidden = !spotifyClientId;
  R.root.querySelectorAll("[data-rd-source]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.rdSource === R.source)));
  $("[data-rd-people]").textContent = listeners.length > 1
    ? t("radio.with", { names: listeners.map((l) => l.name).slice(0, 4).join(", "), n: listeners.length })
    : t("radio.alone");
  $("[data-rd-input]").placeholder = canSearch ? t("radio.searchOrLink") : t("radio.pasteLink");
  let me = "";
  try { me = (localStorage.getItem("snapcal.username") || "").toLowerCase(); } catch { /* private mode */ }
  $("[data-rd-queue]").innerHTML = queue.length === 0
    ? `<p class="rd-empty">${t("radio.queueEmpty")}</p>`
    : queue.map((q, i) => `
      <div class="rd-item">
        <span class="rd-item-n">${String(i + 1).padStart(2, "0")}</span>
        <span class="rd-item-text"><b>${esc(q.title)}</b><small>${esc(q.byName)}${q.duration ? ` · ${clock(q.duration)}` : ""}</small></span>
        ${q.by === me ? `<button type="button" class="rd-icon rd-remove" data-rd-remove="${esc(q.id)}" aria-label="${t("radio.remove")}">${icon("xmark", { size: 13 })}</button>` : ""}
      </div>`).join("");
  if (!cur) message("");
  drawNote();
  drawClock();
  globalThis.dispatchEvent(new Event("boca0:radio-changed"));
}
