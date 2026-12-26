// app.js — boot + root shell (ContentView.swift), SPEC-UI.md §2.
// Onboarding gate, custom bottom bar + FAB with the 2x2 popup, tab routing, root-owned
// sheets/covers (camera, food database, describe, saved foods, barcode flow), SW registration.

import * as store from "./store.js";
import { sfx, setSoundsEnabled, unlockSoundsOnTouch } from "./sounds.js";
import { applyMood, moodFor, lastMealAt } from "./mood.js";
import { t as translate, initI18n, onLanguageChange } from "./i18n.js";
import * as queue from "./queue.js";
import { initSync, whenFirstSynced } from "./sync.js";
import { getStoredToken } from "./net.js";
import { foodLookup } from "./api.js";
import { icon } from "./ui/icons.js";
import { render as renderToday } from "./ui/today.js";
import { showLoggedBar } from "./ui/meal-type.js";
import { startAutoUpdate, applyIfPending } from "./updater.js";
import "./install.js"; // catches Android Chrome's install offer as early as possible
import { viewedTimestamp } from "./ui/today.js";
import { renderLogin, hasValidSession, consentNeeded, renderConsent, emailNeeded, renderEmailGate, resetLinkToken } from "./ui/login.js";

import { mountSky } from "./ui/sky.js";
import { applyTheme, watchSystemTheme } from "./theme.js";
import { openSheet, navBar, wireNavBar } from "./ui/sheet.js";
import { refreshPush, clearBadge } from "./push.js";
import { maybeShowWhatsNew } from "./ui/push-ui.js";
import { maybeShowGoalsUpdate } from "./ui/goals-update.js";
import { watchAnalysis, flyPhotoToDock, FLY_MS } from "./ui/ai-dock.js";
import { enterLayer } from "./back.js";

// Screens and sheets that aren't on Home load the first time they're opened, and in the
// background once Home is up, so opening the app parses far less code. (The service worker
// has them all cached, so loading one is quick even offline.)
const laterLoads = [];
function later(load, name) {
  laterLoads.push(load);
  return (...args) => load().then((m) => m[name](...args)).catch((err) => console.error(`app.js: ${name} failed to load`, err));
}
/** A tab's render, loaded later; draws only if that tab is still the one showing. */
function laterTab(load, name) {
  laterLoads.push(load);
  return (content) => {
    const tab = selectedTab;
    return load()
      .then((m) => { if (selectedTab === tab && content.isConnected) m[name](content); })
      .catch((err) => console.error(`app.js: ${name} failed to load`, err));
  };
}
let preloaded = false;
function preloadLater() {
  if (preloaded) return;
  preloaded = true;
  const run = () => {
    laterLoads.forEach((load) => load().catch(() => {}));
    // the Android app: note its version (?twa=N) and offer a newer one (js/ui/apk-update.js)
    import("./ui/apk-update.js").then((m) => { m.rememberShell(); return m.checkApkUpdate(); }).catch(() => {});
    // and the server's side of Us and Shared, so the first visit to either opens at once
    if (hasProfile && navigator.onLine !== false) {
      import("./us.js").then((m) => m.prefetchUs()).catch(() => {});
      // the Us tab pulses while someone in your groups is live (js/ui/live.js)
      import("./ui/live.js").then((m) => m.watchLive()).catch(() => {});
      // the group radio floats over every tab (js/ui/radio.js)
      import("./ui/radio.js").then((m) => m.watchRadio()).catch(() => {});
      import("./ui/shared-tab.js").then((m) => m.prefetchShared()).catch(() => {});
    }
  };
  if (typeof globalThis.requestIdleCallback === "function") globalThis.requestIdleCallback(run, { timeout: 4000 });
  else setTimeout(run, 2500);
}
const renderHistory = laterTab(() => import("./ui/history.js"), "render");
const renderProfile = laterTab(() => import("./ui/profile.js"), "render");
const renderSharedTab = laterTab(() => import("./ui/shared-tab.js"), "render");
const openCameraScan = later(() => import("./ui/scan.js"), "openCameraScan");
const openFoodSearchSheet = later(() => import("./ui/search.js"), "openFoodSearchSheet");
const openDescribeMealSheet = later(() => import("./ui/describe.js"), "openDescribeMealSheet");
const openFavouritesSheet = later(() => import("./ui/favourites.js"), "openFavouritesSheet");
const openExerciseSheet = later(() => import("./ui/exercise.js"), "openExerciseSheet");
const renderWeight = laterTab(() => import("./ui/weight.js"), "render");
const renderUsTab = laterTab(() => import("./us.js"), "renderUsTab");
const openRecipesSheet = later(() => import("./ui/recipes.js"), "openRecipesSheet");
const openAddFoodSheet = later(() => import("./ui/addfood.js"), "openAddFoodSheet");
// first-time setup, only on a phone with no profile yet; the meal sheet is warmed up for the first tap
const renderOnboarding = later(() => import("./ui/onboarding.js"), "render");
later(() => import("./ui/results.js"), "openResultsSheet");

const TABS = [
  { id: "home", labelKey: "tabs.home", icon: "houseFill" },
  { id: "us", labelKey: "us.tab", icon: "personFill" },
  { id: "shared", labelKey: "social.tab", icon: "textBubbleFill" },
  { id: "weight", labelKey: "weight.tab", icon: "chartBarFill" }, // the Progress tab (id kept for old links)
];
// Profile has no tab of its own any more; it opens from the avatar at the top of Home.

// Popup tile grid — exact 2x2 order (§2.2): row 1 = look something up, row 2 = capture new.
// Left-to-right around the arc above the + button. The camera sits top centre, the most-used way in.
const POPUP_TILES = [
  { id: "saved", icon: "bookmarkFill", labelKey: "menu.favourites", color: "#D8487A" },
  { id: "search", icon: "magnifyingglass", labelKey: "menu.database", color: "#2F6BE8" },
  { id: "describe", icon: "textBubbleFill", labelKey: "menu.describe", color: "#7B5AD9" },
  { id: "scan", icon: "cameraViewfinder", labelKey: "menu.scan", color: "#F0562D", primary: true },
  { id: "voice", icon: "mic", labelKey: "voice.tile", color: "#3BA7DB" },
  { id: "exercise", icon: "dumbbell", labelKey: "menu.exercise", color: "#2AA66B" },
  { id: "leftovers", icon: "plateHalf", labelKey: "menu.leftovers", color: "#A5672A" }, // takes off what wasn't eaten
  // "What should I eat?" lives on Home only (it answers "what fits in what's left today")
];

let selectedTab = (() => {
  // an automatic update reloads the page; come back to the tab that was open
  try {
    const kept = sessionStorage.getItem("snapcal.tabBeforeUpdate");
    sessionStorage.removeItem("snapcal.tabBeforeUpdate");
    return kept || "home";
  } catch { return "home"; }
})();
let popupOpen = false;
let hasProfile = false;

const appRoot = document.getElementById("app-root");

/** A full profile (weight and height set), as the server holds for anyone who finished setup. */
function accountProfileArrived() {
  try {
    const p = JSON.parse(localStorage.getItem("snapcal.userProfile") || "null");
    return Boolean(p && Number(p.weightKg) > 0 && Number(p.heightCm) > 0);
  } catch {
    return false;
  }
}

/**
 * Setup is done: it said so at its last step, or (for people who set up before that marker
 * existed) weight, height and age are all filled in. Someone who left setup halfway, often
 * right after picking a language, which already saves a profile, is shown it again next time.
 */
export function profileComplete(p) {
  if (!p || typeof p !== "object") return false;
  if (p.hasCompletedOnboarding === true) return true;
  return Number(p.weightKg) > 0 && Number(p.heightCm) > 0 && Number(p.age) > 0;
}

function profileExists() {
  try {
    return profileComplete(JSON.parse(localStorage.getItem("snapcal.userProfile") || "null"));
  } catch {
    return false;
  }
}

/** Some answers saved already (a setup left halfway): setup starts from them. */
function profileStarted() {
  try { return localStorage.getItem("snapcal.userProfile") !== null; } catch { return false; }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  // None of these extras may stop the app from opening: each one failing is logged and skipped
  // (a blank page was the result when one threw on a phone).
  const soft = (label, fn) => {
    try { return fn(); } catch (err) { console.error(`app.js: ${label} failed`, err); return undefined; }
  };
  soft("sky", () => mountSky()); // time-of-day glow, first so there's colour before anything else paints
  soft("theme", () => applyTheme(store.getProfile())); // Mono or Classic (js/theme-boot.js already did this before paint)
  soft("sounds", () => { setSoundsEnabled(store.getProfile().soundsOn); unlockSoundsOnTouch(); });
  soft("system theme", () => watchSystemTheme(store.getProfile));
  // Meals cut off mid-analysis are retried, but only after this phone has the account's latest
  // copies: a meal another phone already finished must not be re-analysed (or zeroed) here.
  soft("heal", () => store.healZeroEntries());
  whenFirstSynced(8000).then(() => soft("sweep", () => queue.sweepIfNeeded()));
  // An analysis under 50% sure comes back with questions: ask them right away if the app is on
  // screen and nothing else is open; otherwise the meal's row offers them.
  soft("ask", () => queue.onComplete(({ entryId, success }) => {
    if (success && document.visibilityState === "visible") sfx("log");
    if (!success || document.visibilityState !== "visible" || document.querySelector(".sheet-panel")) return;
    const entry = store.getFoodEntry(entryId);
    if (entry?.analysisQuestions?.length) import("./ui/questions.js").then((m) => m.openQuestionsSheet(entry)).catch(() => {});
    else if (entry?.analysisSizeCheck) import("./ui/size-check.js").then((m) => m.openSizeCheckSheet(entry)).catch(() => {});
  }));
  // Language comes from the profile (so it travels between this person's devices), else the phone.
  try {
    await initI18n({ stored: store.getProfile().language });
  } catch (err) {
    console.error("app.js: languages failed to load", err);
  }
  onLanguageChange(() => renderShell());
  // Accounts: no valid session -> the login screen owns the app until they sign in.
  // Anything that throws in here must NOT leave a blank page, so the whole thing is guarded:
  // a broken login is still better than an app that won't start.
  // Signed in on this phone already: the app opens at once from what's on it, and the server's
  // check comes in behind. The server checks the session on every request anyway, so nothing
  // is let through early; if it turns out to be gone (or a newer privacy policy needs agreeing
  // to), the sign-in or consent screen takes over then. Waiting for that answer first was the
  // slowest part of opening the app.
  const checkBehind = Boolean(getStoredToken()) && !resetLinkToken() && profileExists();
  try {
    if (checkBehind) {
      hasValidSession().then(async (ok) => {
        if (!ok) { await renderLogin(appRoot); location.reload(); return; }
        const consent = await consentNeeded();
        if (consent) await renderConsent(appRoot);
        // everyone needs a recovery email, so a forgotten password can always be reset
        const who = await emailNeeded();
        if (who) await renderEmailGate(appRoot, who);
        if (consent || who) renderShell();
      }).catch((err) => console.error("app.js: session check failed", err));
    } else {
      if (!(await hasValidSession())) {
        await renderLogin(appRoot);
      }
      // Health data needs the person's agreement to the current privacy policy before the app
      // collects anything; accounts made before the policy existed are asked once here.
      if (await consentNeeded()) await renderConsent(appRoot);
      // and a recovery email, so a forgotten password can always be reset by email
      const who = await emailNeeded();
      if (who) await renderEmailGate(appRoot, who);
    }
  } catch (err) {
    console.error("app.js: login failed, continuing unauthenticated", err);
  }

  initSync();
  hasProfile = profileExists();
  // Signed in but nothing on this phone (a reinstall, another browser, cleared data): the
  // account may well exist already. Wait for its data before offering first-time setup;
  // otherwise setup's answers are newer than the real profile and overwrite it everywhere.
  if (!hasProfile && getStoredToken()) {
    appRoot.innerHTML = `<div class="boot-wait" role="status">${translate("app.loadingAccount")}</div>`;
    await whenFirstSynced(8000);
    hasProfile = profileExists();
  }

  // Exercise burns are estimated more conservatively now; recalculate the old estimates once,
  // after this phone has the account's exercise from the server.
  whenFirstSynced(8000).then(() => {
    try { store.refreshExerciseEstimates(); } catch { /* never block the app */ }
    // a phone still holding every meal under one key is moved to the new parts (js/store.js) a
    // few seconds in, while nothing else is going on, rather than in the middle of logging a meal
    setTimeout(() => { try { store.migrateMealStorage(); } catch { /* storage full or private mode: the old key keeps working */ } }, 4000);
    try { store.syncLearnedTdeeFlag(); } catch { /* never block the app */ }
  });
  // going to the background: every month of meals is checked against what is stored (js/store.js)
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") store.flushMealStorage(); });

  // meals saved while the AI was under repair: analysed once it's back, on opening the app,
  // coming back to it, and every ten minutes while it's open
  const retryWaiting = () => { if (document.visibilityState === "visible") queue.retryWaiting().catch(() => {}); };
  whenFirstSynced(8000).then(() => setTimeout(retryWaiting, 4000));
  document.addEventListener("visibilitychange", retryWaiting);
  setInterval(retryWaiting, 10 * 60 * 1000);

  // every meal logged on this phone: "Logged as Lunch", the other mealtimes a tap away
  store.onMealLogged((entry) => showLoggedBar(entry.id));

  store.subscribe(() => {
    // The account's profile arrived after setup was already showing (slow network): step out
    // of setup into the app instead of letting it overwrite the real profile.
    if (!hasProfile && accountProfileArrived()) {
      hasProfile = true;
      renderShell();
      return;
    }
    applyTheme(store.getProfile()); // a theme picked here or synced from another phone
    setSoundsEnabled(store.getProfile().soundsOn);
    scheduleRender();
  });

  if (!TABS.some((x) => x.id === selectedTab)) selectedTab = "home";
  renderShell();

  // New versions arrive on their own: see js/updater.js for when it's safe to reload.
  startAutoUpdate({
    onBeforeReload: () => sessionStorage.setItem("snapcal.tabBeforeUpdate", selectedTab),
    onUpdated: () => {
      const el = document.createElement("div");
      el.className = "undo-toast";
      el.innerHTML = `<span class="undo-text">✓ ${translate("app.updated")}</span>`;
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 2600);
    },
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch((err) => {
      console.warn("app.js: service worker registration failed", err);
    });
    // a notification tapped while the app is already open
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data?.type === "snapcal:open") openFromUrl(e.data.url);
    });
  }

  // Notifications: clear the icon badge, keep this phone's subscription current, then either
  // follow the link a notification opened us with or show the latest update once.
  clearBadge();
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") clearBadge(); });
  refreshPush().catch(() => {});
  const opened = openFromUrl(location.href);
  // the message about updated targets comes first; the general "what's new" waits its turn
  const showUpdates = async () => {
    if (maybeShowGoalsUpdate()) return;
    // the Leftovers tutorial, once per phone, the next time the app opens
    try {
      const m = await import("./ui/leftovers-intro.js");
      if (!document.querySelector(".sheet-panel") && m.maybeShowLeftoversIntro({ onTry: () => handleTileAction("leftovers") })) return;
    } catch { /* never block the app */ }
    // once: would they like to share their log with their coach? (off unless they say yes)
    try {
      const c = await import("./ui/coach.js");
      if (!document.querySelector(".sheet-panel") && c.maybeAskCoachShare()) return;
    } catch { /* never block the app */ }
    maybeShowWhatsNew().catch(() => {});
  };
  if (hasProfile && !opened) setTimeout(showUpdates, 800);
  // on a phone that only gets its profile from the server, the change is noted after the first sync
  whenFirstSynced(8000).then(() => setTimeout(() => {
    try { store.syncLearnedTdeeFlag(); } catch { /* never block the app */ }
    if (hasProfile && !document.querySelector(".sheet-panel")) maybeShowGoalsUpdate();
    // the 30-day check-in runs after the sync, so a second phone sees it was already done; once,
    // before it, everyone is asked whether they're building muscle too (it changes the plan)
    if (hasProfile && !document.querySelector(".sheet-panel")) {
      import("./ui/muscle-ask.js")
        .then((a) => a.maybeAskMuscle() || import("./ui/monthly-review.js")
          .then((m) => m.maybeRunMonthlyReview({ onChange: () => { try { refreshMood(); } catch { /* never block */ } } })))
        .catch(() => {});
    }
  }, 1500));
}

/** Handles ?tab=us / ?whatsnew=1 from a notification. Returns true when it did something. */
function openFromUrl(href) {
  let url;
  try { url = new URL(href, location.origin); } catch { return false; }
  const tab = url.searchParams.get("tab");
  const whatsNew = url.searchParams.get("whatsnew") === "1";
  const goals = url.searchParams.get("goals") === "1";
  const coach = url.searchParams.get("coach") === "1";
  const weighin = url.searchParams.get("weighin") === "1";
  const live = url.searchParams.get("live");
  const radio = url.searchParams.get("radio") === "1";
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (url.search) history.replaceState(null, "", "/");
  if (!hasProfile) return false;
  // back from Spotify's sign-in (js/ui/radio-spotify.js), or a "put the radio on" notification
  if (radio || (code && state)) {
    const open = () => import("./ui/radio.js").then((m) => m.requestRadioOpen());
    if (radio) { open().catch(() => {}); return true; }
    import("./ui/radio-spotify.js")
      .then((m) => (m.isSpotifyReturn(state) ? m.finishSpotifyLogin(code, state).then(open) : null))
      .catch(() => {});
    return true;
  }
  // the old Today tab now lives on Home as the "Today's meals" mini tab
  if (tab === "today") {
    try { localStorage.setItem("snapcal.homeMealsOpen", "1"); } catch { /* private mode */ }
    goToTab("home", { shell: true });
    return true;
  }
  if (tab && TABS.some((x) => x.id === tab)) goToTab(tab, { shell: true });
  if (whatsNew) maybeShowWhatsNew({ force: true }).catch(() => {});
  if (goals) { try { store.syncLearnedTdeeFlag(); } catch { /* never block the app */ } maybeShowGoalsUpdate({ force: true }); }
  // the "X is sharing their meals with you" notification opens the coach list
  if (coach) setTimeout(() => import("./ui/coach.js").then((m) => m.isCoach() && m.openCoachSheet()).catch(() => {}), 600);
  // "why your weight matters" opens the explainer
  if (weighin) setTimeout(() => import("./ui/weigh-why.js").then((m) => m.openWeighWhySheet({ onSaved: () => renderShell() })).catch(() => {}), 600);
  // "X is live": the Us card opens that session as soon as it has loaded (js/ui/live.js)
  if (live) import("./ui/live.js").then((m) => m.wantLive(live)).catch(() => {});
  return Boolean(tab || whatsNew || goals || coach || weighin || live);
}

// ---------------------------------------------------------------------------
// Shell rendering
// ---------------------------------------------------------------------------

/** A new account made with Google starts with the name on that Google account (js/ui/login.js). */
function adoptGoogleName() {
  try {
    const name = localStorage.getItem("snapcal.googleName");
    if (!name) return;
    localStorage.removeItem("snapcal.googleName");
    if (!String(store.getProfile().displayName ?? "").trim()) store.setProfile({ displayName: name.slice(0, 40) });
  } catch { /* private mode */ }
}

function renderShell() {
  if (hasProfile) watchAnalysis(); // the floating "analysing your meal" capsule (js/ui/ai-dock.js)
  if (hasProfile) adoptGoogleName();
  if (!hasProfile) {
    appRoot.innerHTML = `<div class="screen scroll-view" id="onboarding-screen"></div>`;
    renderOnboarding(document.getElementById("onboarding-screen"), () => {
      hasProfile = true;
      renderShell();
    }, { resume: profileStarted() });
    return;
  }

  appRoot.innerHTML = `
    <div class="scroll-view" id="tab-content"></div>
    <div class="fab-scrim hidden" id="fab-scrim"></div>
    <div class="fab-arc hidden" id="fab-popup">
      <div class="fab-arc-caption" id="fab-caption"></div>
      ${POPUP_TILES.map((t, i) => {
        // spread across the top of a wide arc, 205° to 335° (270° is straight up): wide enough
        // that seven buttons sit ~10px apart, high enough that the ends clear the + button
        const angle = 205 + (130 / (POPUP_TILES.length - 1)) * i;
        return `
        <button class="fab-dot${t.primary ? " is-primary" : ""}" data-tile="${t.id}" data-label="${translate(t.labelKey)}"
                aria-label="${translate(t.labelKey)}" style="--a:${angle}deg;--c:${t.color};--i:${i}">
          ${icon(t.icon, { size: t.primary ? 26 : 22 })}
        </button>`;
      }).join("")}
    </div>
    <div class="bottom-bar-wrap">
      <div class="bottom-bar">
        <div class="bottom-bar-backdrop"></div>
        <div class="bottom-bar-bump"></div>
        <div class="bottom-bar-row">
          <div class="bottom-bar-half">${TABS.slice(0, 2).map(tabButtonHtml).join("")}</div>
          <div class="fab-slot"></div>
          <div class="bottom-bar-half right">${TABS.slice(2).map(tabButtonHtml).join("")}</div>
        </div>
        <button class="fab-btn" id="fab-btn">${icon("plus", { size: 24 })}</button>
      </div>
    </div>
  `;

  wireShell();
  renderCurrentTab();
  preloadLater();
}

function tabButtonHtml(tab) {
  const active = tab.id === selectedTab;
  return `
    <button class="tab-btn${active ? " active" : ""}" data-tab="${tab.id}">
      <span class="tab-icon-pill">${icon(tab.icon, { size: 19 })}</span>
      <span class="tab-label">${translate(tab.labelKey)}</span>
    </button>
  `;
}

function wireShell() {
  appRoot.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (popupOpen) setPopupOpen(false);
      if (btn.dataset.tab === selectedTab) return;
      goToTab(btn.dataset.tab);
      applyIfPending(); // switching tabs is a natural moment to pick up a waiting update
    });
  });

  const fabBtn = appRoot.querySelector("#fab-btn");
  fabBtn.addEventListener("click", () => setPopupOpen(!popupOpen));

  appRoot.querySelector("#fab-scrim").addEventListener("click", () => setPopupOpen(false));
  const caption = appRoot.querySelector("#fab-caption");
  appRoot.querySelectorAll(".fab-dot").forEach((dot) => {
    const show = () => { if (caption) { caption.textContent = dot.dataset.label; caption.style.color = getComputedStyle(dot).getPropertyValue("--c"); } };
    dot.addEventListener("pointerenter", show);
    dot.addEventListener("pointerdown", show);
    dot.addEventListener("focus", show);
  });

  appRoot.querySelectorAll("[data-tile]").forEach((tile) => {
    tile.addEventListener("click", () => {
      setPopupOpen(false);
      handleTileAction(tile.dataset.tile);
    });
  });
}

let leavePopup = null;
function setPopupOpen(open) {
  popupOpen = open;
  // the phone's Back button closes the + menu
  leavePopup?.();
  leavePopup = open ? enterLayer(() => setPopupOpen(false)) : null;
  const scrim = appRoot.querySelector("#fab-scrim");
  const popup = appRoot.querySelector("#fab-popup");
  const fabBtn = appRoot.querySelector("#fab-btn");
  if (!scrim || !popup || !fabBtn) return;

  fabBtn.classList.toggle("open", open);
  if (open) {
    // centre the arc on the + button's real position, whatever the phone's size or insets
    const r = fabBtn.getBoundingClientRect();
    popup.style.left = `${r.left + r.width / 2}px`;
    popup.style.top = `${r.top + r.height / 2}px`;
    popup.style.bottom = "auto";
    scrim.classList.remove("hidden");
    popup.classList.remove("hidden");
    requestAnimationFrame(() => {
      scrim.classList.add("visible");
      popup.classList.add("visible");
    });
  } else {
    scrim.classList.remove("visible");
    popup.classList.remove("visible");
    setTimeout(() => {
      if (!popupOpen) {
        scrim.classList.add("hidden");
        popup.classList.add("hidden");
      }
    }, 350);
  }
}

/** Which day new food belongs to: the day the visible tab is showing. */
function activeTimestamp() {
  return viewedTimestamp();
}

function handleTileAction(tileId) {
  switch (tileId) {
    case "saved":
      openFavouritesSheet({ timestamp: activeTimestamp() });
      break;
    case "search":
      openFoodSearchSheet();
      break;
    case "scan":
      openCameraScan({ onResult: handleCameraResult });
      break;
    case "describe":
      openDescribeMealSheet({ timestamp: activeTimestamp() });
      break;
    case "voice": {
      // a voice note where the phone can record one; otherwise the typed sheet with its dictation
      const timestamp = activeTimestamp();
      import("./ui/voice-note.js").then(({ canRecordVoiceNote, openVoiceNote }) => {
        if (canRecordVoiceNote()) openVoiceNote({ timestamp, onType: () => openDescribeMealSheet({ timestamp }) });
        else openDescribeMealSheet({ voice: true, timestamp });
      });
      break;
    }
    case "exercise":
      openExerciseSheet({ onSaved: () => renderCurrentTab() });
      break;
    case "recipes":
      openRecipesSheet();
      break;
    case "leftovers":
      import("./ui/leftovers-sheet.js").then((m) => m.openLeftoversSheet({ onChange: () => renderCurrentTab() })).catch(() => {});
      break;
  }
}

// Each tab keeps its own place on the page. They all scroll in the same area, so a tab used to
// open wherever the last one had been left (Us halfway down, because Home was), and coming
// back from Profile dropped Home at the top.
const scrollOf = new Map();
function rememberScroll() {
  const content = document.getElementById("tab-content");
  if (content) scrollOf.set(selectedTab, content.scrollTop);
}
function restoreScroll() {
  const content = document.getElementById("tab-content");
  if (!content) return;
  const tab = selectedTab;
  const want = tab === "profile" ? 0 : scrollOf.get(tab) ?? 0; // Profile always opens at its top
  content.scrollTop = want;
  if (want <= 0 || content.scrollTop >= want - 1) return;
  // Us and Shared ask the server first: try again as their content arrives, unless the person
  // has started scrolling on their own
  let stopped = false;
  const stop = () => { stopped = true; };
  content.addEventListener("touchstart", stop, { passive: true, once: true });
  content.addEventListener("wheel", stop, { passive: true, once: true });
  const until = Date.now() + 2500;
  const again = () => {
    if (stopped || selectedTab !== tab || !content.isConnected || Date.now() > until) return;
    content.scrollTop = want;
    if (content.scrollTop < want - 1) setTimeout(again, 80);
  };
  setTimeout(again, 80);
}

let leaveProfile = null;
/** Moves to a tab or to Profile, each keeping its place. `shell`: redraw the bars as well. */
function goToTab(tab, { shell = false } = {}) {
  if (popupOpen) setPopupOpen(false);
  rememberScroll();
  selectedTab = tab;
  // Profile is a page over Home with its own "‹ Home": the phone's Back button takes that way too
  leaveProfile?.();
  leaveProfile = tab === "profile" ? enterLayer(() => goToTab("home", { shell: true })) : null;
  if (shell || !document.getElementById("tab-content")) {
    renderShell();
  } else {
    appRoot.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === selectedTab));
    renderCurrentTab();
  }
  restoreScroll();
}

/** Lets a screen move to another tab, e.g. Home's avatar opening Profile. */
globalThis.snapcalGoTo = (tab) => goToTab(tab, { shell: true });

/** Over budget today → meltdown; two days without a meal → gloom (see js/mood.js). */
function refreshMood() {
  try { if (hasProfile) { store.syncLearnedTdeeFlag(); store.syncDaySummaries(); } } catch { /* never block the app */ }
  // streak: freezes used or earned, and a milestone to celebrate (js/ui/streak.js)
  try {
    if (hasProfile) {
      const res = store.syncStreak();
      if (res.milestone || res.used.length || res.earned) {
        setTimeout(() => import("./ui/streak.js").then((m) => m.announceStreak(res)).catch(() => {}), 900);
      }
    }
  } catch { /* never block the app */ }
  try {
    applyMood(moodFor({ remainingToday: store.dayEnergy(new Date()).remaining, lastMeal: lastMealAt(store.allFoodEntries()) }));
  } catch (err) {
    console.error("app.js: mood failed", err);
  }
}

// A change in the store redraws the tab once, after the code making it is done: a sync that
// brings in fifty meals, or a redraw that tidies the day totals, is one redraw, not fifty.
// Shared shows only what's on the server, so a change on this phone doesn't redraw it (and
// never wipes a comment being typed).
let renderQueued = false;
let rendering = false;
let holdUntil = 0;
function scheduleRender() {
  if (renderQueued || rendering || selectedTab === "shared") return;
  renderQueued = true;
  const run = () => {
    renderQueued = false;
    renderCurrentTab();
  };
  const wait = holdUntil - Date.now();
  if (wait > 0) setTimeout(run, wait);
  else queueMicrotask(run);
}

/** Puts off redrawing the tab for a moment, while something that must stay smooth is on screen. */
function holdRenders(ms) {
  holdUntil = Date.now() + ms;
}

function renderCurrentTab() {
  const content = document.getElementById("tab-content");
  if (!content) return;
  rendering = true;
  try { refreshMood(); } finally { rendering = false; } // its own saves don't need another redraw
  if (selectedTab === "home") renderToday(content);
  else if (selectedTab === "us") renderUsTab(content);
  else if (selectedTab === "shared") renderSharedTab(content);
  else if (selectedTab === "weight") renderWeight(content);
  else if (selectedTab === "progress") renderHistory(content);
  else renderProfile(content);
}

// ---------------------------------------------------------------------------
// Camera result routing (§2.4): photos -> analysis queue; barcode -> lookup flow
// ---------------------------------------------------------------------------

function handleCameraResult(result) {
  if (result.type === "foodPhoto" || result.type === "labelPhoto") {
    // The loading capsule comes first: Home is drawn again only once the picture has landed in
    // it. (Home used to be rebuilt twice here, with the camera still on screen meanwhile.)
    holdRenders(FLY_MS);
    // anything typed on the camera screen goes to the model with the picture
    queue.enqueuePhoto(result.dataUrl, result.type === "labelPhoto" ? "label" : "meal", { description: result.note ?? null });
    if (selectedTab !== "home") { // the meal is on Home: go there
      holdUntil = 0;
      goToTab("home");
    }
    flyPhotoToDock(result.dataUrl);
  } else if (result.type === "barcode") {
    startBarcodeFlow(result.code);
  }
}

/** BarcodeLookupProgressView (§5.5) -> AddFood prefill variants (§7.2). */
function startBarcodeFlow(barcode) {
  let cancelled = false;
  let progressClose = null;

  openSheet({
    render(panel, close) {
      progressClose = close;
      panel.innerHTML = `
        ${navBar({ title: "", leading: { label: translate("app.cancel") } })}
        <div class="sheet-panel-body">
          <div class="barcode-progress-body">
            <div class="spinner"></div>
            <div class="barcode-progress-text">${escapeHtml(translate("scan.lookingUp", { code: barcode }))}</div>
          </div>
        </div>
      `;
      wireNavBar(panel, {
        onLeading: () => {
          cancelled = true;
          close();
        },
      });
    },
    onClosed: () => {
      cancelled = true;
    },
  });

  // Never more than 20 s on "Looking up…": past that, open Add Food with the barcode so the
  // numbers can be typed from the package.
  const slow = new Promise((resolve) => setTimeout(() => resolve({ status: "failed", message: translate("scan.slow") }), 20000));
  Promise.race([foodLookup(barcode).catch((err) => ({ status: "failed", message: String(err?.message ?? err) })), slow]).then((outcome) => {
    if (cancelled) return;
    cancelled = true; // consume the flow exactly once
    if (progressClose) progressClose();
    setTimeout(() => {
      if (outcome.status === "found") {
        openAddFoodSheet({ prefill: outcome.product, timestamp: activeTimestamp() });
      } else if (outcome.status === "notFound") {
        openAddFoodSheet({ prefillBarcode: barcode, timestamp: activeTimestamp() });
      } else {
        openAddFoodSheet({ prefillBarcode: barcode, failureReason: outcome.message, timestamp: activeTimestamp() });
      }
    }, 340);
  });
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str ?? "";
  return div.innerHTML;
}

boot();
