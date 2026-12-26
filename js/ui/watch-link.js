// watch-link.js — "Your watch" in Profile: the private link that brings a watch's workouts into
// the exercise log (api/_watch.js).
//
// Boca0 can't read a watch: watches keep their data on the phone (Apple Health on an iPhone,
// Health Connect on Android, where Zepp and the others write), and only an app installed on the
// phone may read that. On Android the person installs a small app that can (HC Webhook) and
// pastes their link into it. On an iPhone nothing needs installing: a Shortcut (Apple's own
// Atajos app, free) reads the day's active calories and steps from Health and sends the two
// numbers to the link each time an everyday app is opened. From then on the watch's figures
// arrive by themselves and count like exercise logged by hand. This sheet gives the link, the
// steps for their phone, and says when something last arrived.

import { t, currentLanguage } from "../i18n.js";
import { apiFetch } from "../net.js";
import { platform } from "../install.js";
import { openSheet, navBar, wireNavBar } from "./sheet.js";
import { openActionSheet } from "./action-sheet.js";
import * as sync from "../sync.js";

// The Android app that sends a phone's health data to a link (not Boca0's). On Google Play it
// costs money; its maker also gives it away, as an APK, on the project's own page, so that free
// download comes first. The iPhone needs no app: its steps build a Shortcut.
const STORES = { android: "https://github.com/mcnaveen/health-connect-webhook/releases/latest" };
const PAID_ANDROID = "https://play.google.com/store/apps/details?id=com.hcwebhook.app";
const STEPS = { android: 4, ios: 6 };

/** This phone's time zone ("America/Chicago"), or "" when the browser doesn't say. */
export function phoneZone() {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" && /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/.test(zone) ? zone : "";
  } catch { return ""; }
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * The link to paste into the phone's app or Shortcut. It carries the phone's time zone, so two
 * plain numbers sent from an iPhone are filed under the right day (api/_watch.js).
 */
export const watchUrl = (key, origin = globalThis.location?.origin ?? "", zone = phoneZone()) =>
  `${origin}/api/sync?watch=${encodeURIComponent(key)}${zone ? `&tz=${zone}` : ""}`;

/** Which phone's steps to show first: this one's; iPhone when we can't tell. */
export const defaultWatchFor = () => (platform() === "android" ? "android" : "ios");

/** "Nothing has arrived yet" / "Last arrived Thu 14:05 · 2 new workouts". */
export function watchStatus(link, lang = currentLanguage()) {
  if (!link?.lastSeen) return t("watch.nothingYet");
  let when = "";
  try { when = new Intl.DateTimeFormat(lang, { weekday: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(link.lastSeen)); } catch { when = String(link.lastSeen).slice(0, 16).replace("T", " "); }
  const n = Number(link.summary?.added) || 0;
  return n === 1 ? t("watch.lastWithOne", { when }) : n > 1 ? t("watch.lastWith", { when, n }) : t("watch.last", { when });
}

async function api(op) {
  try {
    const res = await apiFetch("/api/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op }) });
    return await res.json();
  } catch {
    return { ok: false, errorType: "network" };
  }
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* older browsers, or no permission */ }
  try {
    const box = document.createElement("textarea");
    box.value = text;
    box.setAttribute("readonly", "");
    box.style.cssText = "position:fixed;opacity:0;top:0;left:0";
    document.body.appendChild(box);
    box.select();
    const ok = document.execCommand("copy");
    box.remove();
    return ok;
  } catch { return false; }
}

/** The row in Profile. */
export function watchSectionHtml() {
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("watch.section")}</div>
      <div class="ios-section-body">
        <button type="button" class="ios-row ios-row-button" id="watch-row">
          <div class="ios-row-label">${t("watch.row")}</div><div class="ios-row-spacer"></div><div class="ios-row-value">›</div>
        </button>
      </div>
      <div class="ios-section-footer">${t("watch.footer")}</div>
    </div>`;
}

export function wireWatchSection(container) {
  container.querySelector("#watch-row")?.addEventListener("click", () => openWatchSheet());
}

export function openWatchSheet() {
  let forPhone = defaultWatchFor();
  let link = null;      // { key, lastSeen, summary }
  let failed = false;
  let copied = false;
  let checking = false;
  let copiedTimer = null;

  openSheet({
    render(panel, close) {
      const load = async (op = "watchLink") => {
        const out = await api(op);
        if (!panel.isConnected) return;
        if (out?.ok && out.key) { link = out; failed = false; } else failed = true;
        draw();
      };
      const draw = () => {
        const url = link ? watchUrl(link.key) : "";
        panel.innerHTML = `
          ${navBar({ title: t("watch.title"), leading: { label: t("app.close") } })}
          <div class="sheet-panel-body install-body wl-body">
            <p class="onb-sub">${t("watch.sub")}</p>

            <div class="wl-label">${t("watch.linkLabel")}</div>
            <div class="wl-link">
              <span class="wl-url" id="wl-url">${link ? esc(url) : t(failed ? "watch.failed" : "watch.loading")}</span>
              <button type="button" class="wl-copy" id="wl-copy" ${link ? "" : "disabled"}>${t(copied ? "watch.copied" : "watch.copy")}</button>
            </div>
            <p class="onb-note">${t("watch.keepPrivate")}</p>

            <div class="wl-label">${t("watch.howLabel")}</div>
            <div class="onb-units onb-platform wl-platform" role="group" aria-label="${t("onb.installWhich")}">
              <button type="button" data-platform="ios" aria-pressed="${forPhone === "ios"}">iPhone</button>
              <button type="button" data-platform="android" aria-pressed="${forPhone === "android"}">Android</button>
            </div>
            <ol class="onb-install-steps">
              ${Array.from({ length: STEPS[forPhone] }, (_, i) => `<li><span class="onb-install-n">${i + 1}</span><span class="onb-install-text">${t(`watch.${forPhone}${i + 1}`)}</span></li>`).join("")}
            </ol>
            ${forPhone === "android" ? `
            <a class="wl-store" href="${STORES.android}" target="_blank" rel="noopener">${t("watch.getAndroid")}</a>
            <a class="wl-store is-second" href="${PAID_ANDROID}" target="_blank" rel="noopener">${t("watch.getAndroidPaid")}</a>` : ""}
            <p class="onb-note">${t(forPhone === "ios" ? "watch.iosNote" : "watch.notOurs")}</p>

            <div class="wl-label">${t("watch.statusLabel")}</div>
            <p class="wl-status" id="wl-status" role="status">${link ? esc(watchStatus(link)) : "…"}</p>
            <p class="onb-note">${t("watch.what")}</p>
            <div class="wl-actions">
              <button type="button" class="acct-btn" id="wl-check" ${link && !checking ? "" : "disabled"}>${t(checking ? "watch.checking" : "watch.check")}</button>
              <button type="button" class="acct-btn" id="wl-reset" ${link ? "" : "disabled"}>${t("watch.reset")}</button>
            </div>
          </div>`;
        wireNavBar(panel, { onLeading: () => close() });
        panel.querySelectorAll("[data-platform]").forEach((b) => b.addEventListener("click", () => { forPhone = b.dataset.platform; draw(); }));
        panel.querySelector("#wl-copy")?.addEventListener("click", async () => {
          if (!link) return;
          copied = await copyText(url);
          draw();
          clearTimeout(copiedTimer);
          copiedTimer = setTimeout(() => { copied = false; if (panel.isConnected) draw(); }, 2500);
        });
        // "Check now": ask whether anything arrived, and bring it into the log on this phone
        panel.querySelector("#wl-check")?.addEventListener("click", async () => {
          checking = true;
          draw();
          await Promise.all([load(), sync.syncNow?.()]);
          checking = false;
          if (panel.isConnected) draw();
        });
        panel.querySelector("#wl-reset")?.addEventListener("click", () => {
          openActionSheet({
            title: t("watch.resetTitle"),
            message: t("watch.resetBody"),
            actions: [
              { label: t("watch.resetGo"), destructive: true, onSelect: () => { link = null; copied = false; draw(); load("watchReset"); } },
              { label: t("app.cancel"), cancel: true },
            ],
          });
        });
      };
      draw();
      load();
    },
    onClosed() { clearTimeout(copiedTimer); },
  });
}
