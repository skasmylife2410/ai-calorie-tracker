// apk-update.js — keeps the Android app (android/, a Trusted Web Activity) up to date.
//
// The Android app shows this website, so every release on Vercel reaches it the next time it
// opens: nothing to install. The APK shell itself only changes now and then (name, icon,
// settings); it opens the site with ?twa=<its versionCode>, and when /apk.json names a newer
// one, a small banner offers it. The APK is built and published by GitHub
// (.github/workflows/android.yml); /apk always points at the newest.

import { t } from "../i18n.js";
import { icon } from "./icons.js";

const KEY = "snapcal.apkVersion";
const DISMISS_KEY = "snapcal.apkDismissed";

/** Notes which Android shell opened the app (?twa=N) and tidies the address. */
export function rememberShell(loc = globalThis.location, storage = globalThis.localStorage) {
  try {
    const url = new URL(loc.href);
    const n = Number(url.searchParams.get("twa"));
    if (!Number.isInteger(n) || n < 1) return null;
    storage.setItem(KEY, String(n));
    url.searchParams.delete("twa");
    globalThis.history?.replaceState?.(null, "", url.pathname + url.search + url.hash);
    return n;
  } catch {
    return null;
  }
}

/** The installed Android shell's version, or 0 when this isn't the Android app. */
export function installedShell(storage = globalThis.localStorage) {
  try { return Number(storage.getItem(KEY)) || 0; } catch { return 0; }
}

/** True when `latest` (from /apk.json) is newer than the installed shell and not dismissed. */
export function shouldOffer(installed, latest, dismissed = 0) {
  const code = Number(latest?.versionCode) || 0;
  return installed > 0 && code > installed && code !== Number(dismissed);
}

/** Checks /apk.json once and shows the banner when a newer Android app is out. */
export async function checkApkUpdate() {
  const installed = installedShell();
  if (!installed || typeof document === "undefined") return;
  let latest = null;
  try {
    const res = await fetch("/apk.json", { cache: "no-store" });
    if (res.ok) latest = await res.json();
  } catch { return; }
  let dismissed = 0;
  try { dismissed = Number(localStorage.getItem(DISMISS_KEY)) || 0; } catch { /* private mode */ }
  if (!shouldOffer(installed, latest, dismissed) || document.getElementById("apk-pill")) return;

  const pill = document.createElement("div");
  pill.id = "apk-pill";
  pill.className = "lv-pill";
  pill.innerHTML = `
    <a class="lv-pill-main" href="/apk" target="_blank" rel="noopener">
      <span class="lv-pill-text"><b>${t("apk.title")}</b><span>${t("apk.sub", { version: String(latest.versionName ?? "") })}</span></span>
      <span class="lv-pill-watch">${t("apk.update")}</span>
    </a>
    <button type="button" class="lv-pill-x" aria-label="${t("app.close")}">${icon("xmark", { size: 14 })}</button>`;
  document.body.appendChild(pill);
  requestAnimationFrame(() => pill.classList.add("is-in"));
  pill.querySelector(".lv-pill-x").addEventListener("click", () => {
    try { localStorage.setItem(DISMISS_KEY, String(latest.versionCode)); } catch { /* private mode */ }
    pill.remove();
  });
}
