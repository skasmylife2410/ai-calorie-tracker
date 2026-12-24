// profile.js — Profile / Settings tab (ProfileSettingsView in ContentView.swift), SPEC-UI.md §3.

import { DIETS, cleanDiets, toggleDiet } from "../diets.js";
import { enterLayer } from "../back.js";
import { isStandalone } from "../install.js";
import { openInstallSheet } from "./install-guide.js";
import { watchSectionHtml, wireWatchSection } from "./watch-link.js";
import * as store from "../store.js";
import { renderPushSettings } from "./push-ui.js";
import * as sync from "../sync.js";
import { t, currentLanguage, setLanguage, supportedLanguages } from "../i18n.js";
import { postAuth } from "./login.js";
import { nanoFailure } from "./nano-doodle.js";
import { setStoredToken } from "../net.js";
import { roundDisplay } from "../nutrition.js";
import { coachSectionHtml, wireCoachSection } from "./coach.js";
import { wireNumericInput } from "./numeric-field.js";
import { THEMES, resolveTheme } from "../theme.js";
import {
  bodyStatsSectionHtml,
  activityLevelSectionHtml,
  goalSectionHtml,
  wireProfileFormFields,
  calculatorEstimateRowsHtml,
} from "./formfields.js";

const GOAL_FIELDS = [
  { key: "customTargetKcal", derivedKey: "targetCalories", id: "calories", get label() { return t("ui.calories"); }, unit: "kcal", decimal: false },
  { key: "customProteinG", derivedKey: "proteinTargetG", id: "protein", get label() { return t("ui.protein"); }, unit: "g", decimal: true },
  { key: "customCarbsG", derivedKey: "carbsTargetG", id: "carbs", get label() { return t("ui.carbs"); }, unit: "g", decimal: true },
  { key: "customFatG", derivedKey: "fatTargetG", id: "fat", get label() { return t("ui.fat"); }, unit: "g", decimal: true },
];

// the name saved at sign-in, until the server confirms it (so "you" is right from the first draw)
let currentUsername = (() => { try { return localStorage.getItem("snapcal.username") || ""; } catch { return ""; } })();
postAuth({ op: "whoami" }).then((out) => {
  if (out.ok && out.username !== currentUsername) {
    currentUsername = out.username;
    const el = document.querySelector("#tab-content");
    if (el && el.querySelector("#acct-change")) render(el);
  }
});

export function render(container) {
  const profile = store.getProfile();
  const goals = store.computeGoals();

  container.innerHTML = `
    <div class="navbar">
      <button type="button" class="navbar-btn" id="profile-back">‹ ${t("tabs.home")}</button>
      <div class="navbar-title">${t("tabs.profile")}</div>
      <span class="navbar-spacer"></span>
    </div>
    <div class="ios-form">
      ${dailyGoalsSectionHtml(profile, goals)}
      <div class="ios-caption-block">These aren't required — only used if you want Boca0 to estimate your target for you.</div>
      ${bodyStatsSectionHtml(profile)}
      ${activityLevelSectionHtml(profile)}
      ${goalSectionHtml(profile)}
      ${dietSectionHtml(profile)}
      ${goals.hasValidStats ? calculatorSectionHtml(goals) : ""}
      ${suggestSectionHtml()}
      ${redoSectionHtml()}
      <div class="ios-section">
        <div class="ios-section-header">${t("displayName.title")}</div>
        <div class="ios-section-body">
          <div class="ios-row">
            <input type="text" class="numeric-input name-input" id="display-name" maxlength="40"
                   placeholder="${t("displayName.placeholder")}" value="${escapeHtml(profile.displayName ?? "")}" />
          </div>
        </div>
        <div class="ios-section-footer">${t("displayName.hint")}</div>
      </div>
      ${accountSectionHtml(currentUsername)}
      ${coachSectionHtml()}
      ${privacySectionHtml()}
      ${membersSectionHtml()}
      <div class="ios-section" id="diag-section"></div>
      ${inviteSectionHtml()}
      ${accuracySectionHtml(profile)}
      ${watchSectionHtml()}
      ${scanQualityHtml(profile)}
      ${doodlePickHtml()}
      <div class="ios-section" id="push-section"></div>
      ${isStandalone() ? "" : `
      <div class="ios-section">
        <div class="ios-section-header">${t("install.profileSection")}</div>
        <div class="ios-section-body">
          <button type="button" class="ios-row ios-row-button" id="install-row">
            <div class="ios-row-label">${t("install.profileRow")}</div><div class="ios-row-spacer"></div><div class="ios-row-value">›</div>
          </button>
        </div>
      </div>`}
      ${appearanceSectionHtml(profile)}
      ${languageSectionHtml()}
      ${syncSectionHtml()}
      <div class="bottom-safe-spacer"></div>
    </div>
  `;

  wireProfileFormFields(container, profile, (patch) => store.setProfile(patch));
  wireDailyGoalsSection(container, profile, goals);
  wireCalculatorSection(container, goals);
  wireSyncSection(container);
  wireWatchSection(container);
  wireLanguage(container);
  wireAppearance(container);
  renderPushSettings(container.querySelector("#push-section"));
  container.querySelector("#profile-back")?.addEventListener("click", () => globalThis.snapcalGoTo?.("home"));
  wireAccount(container, currentUsername);
  wirePrivacy(container);
  wireCoachSection(container, { onChange: () => render(container) });
  wireInvites(container);
  wireMembers(container, currentUsername);
  wireDiagnostics(container);
  wireRedo(container);
  wireSuggest(container);
  const nameInput = container.querySelector("#display-name");
  nameInput?.addEventListener("change", () => store.setProfile({ displayName: nameInput.value.trim().slice(0, 40) || null }));
  container.querySelectorAll("[data-scanq]").forEach((b) =>
    b.addEventListener("click", () => { store.setProfile({ scanQuality: b.dataset.scanq }); render(container); })
  );
  container.querySelectorAll("[data-excredit]").forEach((b) =>
    b.addEventListener("click", () => { store.setProfile({ exerciseCreditPct: b.dataset.excredit === "auto" ? "auto" : Number(b.dataset.excredit) }); render(container); })
  );
  container.querySelectorAll("[data-learn]").forEach((b) =>
    b.addEventListener("click", () => {
      const on = b.dataset.learn === "on";
      store.setProfile({ useLearnedTdee: on });
      // turned on by hand: measure it now (afterwards it only changes at the 30-day check-in)
      if (on && !store.getProfile().maintenanceLock) store.lockMaintenanceNow({ source: "profile" });
      store.syncLearnedTdeeFlag();
      render(container);
    })
  );
  container.querySelector("#install-row")?.addEventListener("click", () => openInstallSheet());
  container.querySelectorAll("[data-diet]").forEach((b) =>
    b.addEventListener("click", () => {
      const cur = store.getProfile().diets;
      store.setProfile({ diets: b.dataset.diet === "none" ? [] : toggleDiet(cur, b.dataset.diet) });
      render(container);
    })
  );
  container.querySelectorAll("[data-doodle]").forEach((b) =>
    b.addEventListener("click", () => { store.setProfile({ doodleVariant: b.dataset.doodle }); render(container); })
  );
}

/** Diet: vegan, gluten-free… Used by "What should I eat?"; logging is never restricted. */
function dietSectionHtml(profile) {
  const diets = cleanDiets(profile.diets);
  const chip = (key, on, label) => `<button type="button" class="diet-chip${on ? " is-on" : ""}" data-diet="${key}" aria-pressed="${on}">${label}</button>`;
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("diet.section")}</div>
      <div class="ios-section-body diet-section-body">
        <div class="diet-chips" role="group" aria-label="${t("diet.section")}">
          ${chip("none", diets.length === 0, t("diet.none"))}
          ${DIETS.map((d) => chip(d, diets.includes(d), t(`diet.${d}`))).join("")}
        </div>
      </div>
      <div class="ios-section-footer">${t("diet.footer")}</div>
    </div>`;
}

function syncStatusLabel({ state, lastSyncAt }) {
  if (state === "pending") return "Syncing…";
  if (state === "error") return "Error";
  if (state === "ok" && lastSyncAt) {
    const d = new Date(lastSyncAt);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `Synced ${hh}:${mm}`;
  }
  return "Off";
}

/** Account: who you are, change password, sign out. */
function accountSectionHtml(username) {
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("auth.account")}</div>
      <div class="ios-section-body">
        <div class="ios-row"><div class="ios-row-label">${t("auth.signedInAs")}</div><div class="ios-row-value">${escapeHtml(username || "—")}</div></div>
        <div class="ios-row"><div class="ios-row-label">${t("auth.email")}</div><div class="ios-row-value" id="acct-email-value">…</div></div>
        <div class="acct-actions">
          <button type="button" class="acct-btn" id="acct-email">${t("auth.emailButton")}</button>
        </div>
        <div class="acct-form hidden" id="acct-email-form">
          <div class="acct-note">${t("auth.emailWhy")}</div>
          <input id="acct-email-input" class="auth-input" type="email" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="email" placeholder="${t("auth.emailPlaceholder")}" />
          <input id="acct-email-pass" class="auth-input" type="password" placeholder="${t("auth.currentPassword")}" autocomplete="current-password" />
          <button type="button" class="auth-submit" id="acct-email-save">${t("app.save")}</button>
          <div class="acct-msg" id="acct-email-msg"></div>
        </div>
        <div class="acct-actions">
          <button type="button" class="acct-btn" id="acct-change">${t("auth.changePassword")}</button>
          <button type="button" class="acct-btn is-danger" id="acct-signout">${t("auth.signOut")}</button>
        </div>
        <div class="acct-form hidden" id="acct-form">
          <input id="acct-current" class="auth-input" type="password" placeholder="${t("auth.currentPassword")}" autocomplete="current-password" />
          <input id="acct-new" class="auth-input" type="password" placeholder="${t("auth.newPassword")}" autocomplete="new-password" />
          <button type="button" class="auth-submit" id="acct-save">${t("app.save")}</button>
          <div class="acct-msg" id="acct-msg"></div>
        </div>
      </div>
    </div>`;
}

function wireAccount(container, username) {
  const emailValue = container.querySelector("#acct-email-value");
  const emailForm = container.querySelector("#acct-email-form");
  const emailInput = container.querySelector("#acct-email-input");
  const showEmail = (email) => {
    if (emailValue) emailValue.textContent = email || t("auth.emailNone");
    if (emailInput && email) emailInput.value = email;
  };
  postAuth({ op: "whoami" }).then((out) => showEmail(out.ok ? out.email : null));
  container.querySelector("#acct-email")?.addEventListener("click", () => emailForm?.classList.toggle("hidden"));
  container.querySelector("#acct-email-save")?.addEventListener("click", async () => {
    const msg = container.querySelector("#acct-email-msg");
    msg.classList.remove("is-error");
    msg.textContent = t("auth.working");
    const out = await postAuth({ op: "setEmail", username, password: container.querySelector("#acct-email-pass").value, email: emailInput.value.trim() });
    if (out.ok) {
      showEmail(out.email);
      msg.textContent = out.email ? t("auth.emailSaved") : t("auth.emailRemoved");
      container.querySelector("#acct-email-pass").value = "";
    } else {
      msg.textContent = out.message || t("errors.generic");
      msg.classList.add("is-error");
    }
  });

  const form = container.querySelector("#acct-form");
  container.querySelector("#acct-change")?.addEventListener("click", () => form?.classList.toggle("hidden"));

  container.querySelector("#acct-save")?.addEventListener("click", async () => {
    const msg = container.querySelector("#acct-msg");
    const password = container.querySelector("#acct-current").value;
    const newPassword = container.querySelector("#acct-new").value;
    msg.textContent = t("auth.working");
    const out = await postAuth({ op: "change", username, password, newPassword });
    if (out.ok) {
      setStoredToken(out.token);
      msg.textContent = t("auth.changed");
      msg.classList.remove("is-error");
      container.querySelector("#acct-current").value = "";
      container.querySelector("#acct-new").value = "";
    } else {
      msg.textContent = out.message || t("errors.generic");
      msg.classList.add("is-error");
    }
  });

  container.querySelector("#acct-signout")?.addEventListener("click", () => {
    if (globalThis.confirm && !globalThis.confirm(t("auth.signOutConfirm"))) return;
    setStoredToken("");
    location.reload();
  });
}

/** Privacy: the policy, a copy of everything stored, and deleting the account. */
function privacySectionHtml() {
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("privacy.section")}</div>
      <div class="ios-section-body">
        <a class="ios-row privacy-row" href="/privacy.html" target="_blank" rel="noopener"><div class="ios-row-label">${t("privacy.policyLink")}</div><div class="ios-row-value">↗</div></a>
        <div class="acct-actions">
          <button type="button" class="acct-btn" id="priv-export">${t("privacy.download")}</button>
          <button type="button" class="acct-btn is-danger" id="priv-delete">${t("privacy.delete")}</button>
        </div>
        <div class="acct-msg" id="priv-msg" style="padding:0 14px 10px"></div>
        <div class="acct-form hidden" id="priv-delete-form">
          <div class="acct-note">${t("privacy.deleteWarn")}</div>
          <input id="priv-delete-pass" class="auth-input" type="password" placeholder="${t("auth.currentPassword")}" autocomplete="current-password" />
          <button type="button" class="auth-submit is-danger" id="priv-delete-go">${t("privacy.deleteForever")}</button>
          <div class="acct-msg" id="priv-delete-msg"></div>
        </div>
      </div>
    </div>`;
}

function wirePrivacy(container) {
  const msg = container.querySelector("#priv-msg");
  container.querySelector("#priv-export")?.addEventListener("click", async () => {
    msg.classList.remove("is-error");
    msg.textContent = t("auth.working");
    const out = await postAuth({ op: "export" });
    if (!out.ok) { msg.textContent = out.message || t("errors.generic"); msg.classList.add("is-error"); return; }
    // what's on this phone too (it can hold changes not yet synced)
    const local = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k.startsWith("snapcal.") && k !== "snapcal.apiToken") local[k] = localStorage.getItem(k);
      }
    } catch { /* private mode */ }
    const blob = new Blob([JSON.stringify({ server: out.data, thisPhone: local }, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `snapcal-data-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    msg.textContent = t("privacy.downloaded");
  });

  const form = container.querySelector("#priv-delete-form");
  container.querySelector("#priv-delete")?.addEventListener("click", () => form?.classList.toggle("hidden"));
  container.querySelector("#priv-delete-go")?.addEventListener("click", async () => {
    const dmsg = container.querySelector("#priv-delete-msg");
    if (globalThis.confirm && !globalThis.confirm(t("privacy.deleteConfirm"))) return;
    dmsg.classList.remove("is-error");
    dmsg.textContent = t("auth.working");
    const out = await postAuth({ op: "deleteAccount", password: container.querySelector("#priv-delete-pass").value });
    if (!out.ok) { dmsg.textContent = out.message || t("errors.generic"); dmsg.classList.add("is-error"); return; }
    // the account is gone: clear this phone too, then back to the sign-in screen
    try {
      Object.keys(localStorage).filter((k) => k.startsWith("snapcal.")).forEach((k) => localStorage.removeItem(k));
    } catch { /* private mode */ }
    alert(t("privacy.deleted"));
    location.reload();
  });
}

/** Suggestion box: everyone can write; the owner sees them all. */
function suggestSectionHtml() {
  return `<div class="ios-section" id="suggest-section"></div>`;
}

async function wireSuggest(container) {
  const host = container.querySelector("#suggest-section");
  if (!host) return;
  const { apiFetch } = await import("../net.js");
  const call = async (body) => {
    try {
      const r = await apiFetch("/api/suggestions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return await r.json();
    } catch { return { ok: false, message: t("errors.offline") }; }
  };
  const draw = async (msg = "") => {
    const info = await call({ op: "list" });
    const list = info.ok ? info.suggestions : [];
    host.innerHTML = `
      <div class="ios-section-header">${t("suggest.title")}</div>
      <div class="ios-section-body">
        <textarea class="sug-input" id="sug-input" rows="3" maxlength="600" placeholder="${t("suggest.placeholder")}"></textarea>
        <div class="acct-actions"><button type="button" class="acct-btn" id="sug-send">${t("suggest.button")}</button></div>
        ${msg ? `<div class="acct-msg">${msg}</div>` : ""}
        ${list.length ? `<div class="inv-head">${info.isAdmin ? t("suggest.all") : t("suggest.yours")}</div>` : ""}
        ${list.map((x) => `
          <div class="sug-row${x.done ? " is-done" : ""}">
            <div class="sug-body">${info.isAdmin ? `<b>${x.owner}</b> · ` : ""}${escapeHtml(x.body)}</div>
            ${info.isAdmin && !x.done ? `<button type="button" class="sug-done" data-done="${x.id}">${t("suggest.done")}</button>` : ""}
          </div>`).join("")}
      </div>
      <div class="ios-section-footer">${t("suggest.hint")}</div>`;
    host.querySelector("#sug-send")?.addEventListener("click", async () => {
      const input = host.querySelector("#sug-input");
      if (!input.value.trim()) return;
      const out = await call({ op: "send", body: input.value });
      draw(out.ok ? t("suggest.sent") : out.message || t("errors.generic"));
    });
    host.querySelectorAll("[data-done]").forEach((b) => b.addEventListener("click", async () => { await call({ op: "done", id: b.dataset.done }); draw(); }));
  };
  draw();
}

function escapeHtml(x) {
  return String(x).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Redo the first-run questions, keeping all logged data. */
function redoSectionHtml() {
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("redo.title")}</div>
      <div class="ios-section-body">
        <div class="acct-actions"><button type="button" class="acct-btn" id="redo-setup">${t("redo.button")}</button></div>
      </div>
      <div class="ios-section-footer">${t("redo.hint")}</div>
    </div>`;
}

function wireRedo(container) {
  container.querySelector("#redo-setup")?.addEventListener("click", async () => {
    const { render: renderOnboarding } = await import("./onboarding.js");
    const overlay = document.createElement("div");
    overlay.className = "setup-overlay";
    overlay.innerHTML = `
      <div class="setup-bar">
        <button type="button" class="setup-cancel" id="setup-cancel">${t("app.cancel")}</button>
        <div class="setup-title">${t("redo.title")}</div>
        <span class="navbar-spacer"></span>
      </div>
      <div class="setup-body scroll-view" id="setup-body"></div>`;
    document.body.appendChild(overlay);
    document.body.classList.add("setup-open"); // stop the page behind from scrolling

    let leave = () => {};
    const close = () => {
      leave();
      overlay.remove();
      document.body.classList.remove("setup-open");
    };
    leave = enterLayer(close); // the phone's Back button is Cancel
    overlay.querySelector("#setup-cancel").addEventListener("click", close);

    renderOnboarding(overlay.querySelector("#setup-body"), () => {
      close();
      globalThis.snapcalGoTo?.("home"); // straight back to the app with the new numbers
    }, { redo: true });
  });
}

/** Members and their groups (owner only): fixes anyone who signed up without a group. */
/**
 * Owner only: what phones reported recently (start-up failures, GIFs that didn't load, Home GIF
 * picks), newest first. Hidden for everyone else (the server refuses them anyway).
 */
async function wireDiagnostics(container) {
  const host = container.querySelector("#diag-section");
  if (!host) return;
  const { apiFetch } = await import("../net.js");
  let out;
  try {
    const r = await apiFetch("/api/auth", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op: "clientErrors" }) });
    out = await r.json();
  } catch { out = null; }
  if (!out?.ok || !host.isConnected) { host.remove(); return; }
  let zero = null;
  try {
    const r = await apiFetch("/api/auth", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op: "zeroMeals" }) });
    zero = await r.json();
  } catch { zero = null; }
  const device = (ua) => {
    const s = String(ua ?? "");
    const os = /Android [\d.]+/.exec(s)?.[0] ?? (/iPhone OS ([\d_]+)/.exec(s) ? `iOS ${/iPhone OS ([\d_]+)/.exec(s)[1].replace(/_/g, ".")}` : /Mac OS X/.test(s) ? "Mac" : /Windows/.test(s) ? "Windows" : "");
    const br = /OPR\/[\d]+/.exec(s)?.[0]?.replace("OPR/", "Opera ") ?? /SamsungBrowser\/[\d]+/.exec(s)?.[0]?.replace("SamsungBrowser/", "Samsung ") ?? /CriOS\/[\d]+|Chrome\/[\d]+/.exec(s)?.[0]?.replace(/CriOS\/|Chrome\//, "Chrome ") ?? (/Safari/.test(s) ? "Safari" : "");
    return [os, br].filter(Boolean).join(" · ");
  };
  const when = (iso) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const rows = out.rows ?? [];
  host.innerHTML = `
    <details class="diag">
      <summary class="ios-section-header">${t("diag.title", { n: rows.length })}</summary>
      <div class="ios-section-body">
        ${rows.length ? rows.map((r) => `
          <div class="diag-row">
            <div class="diag-top"><b>${escapeHtml(r.owner)}</b><span>${escapeHtml(when(r.at))}</span></div>
            <div class="diag-msg">${escapeHtml(String(r.message ?? "").slice(0, 400))}</div>
            <div class="diag-ua">${escapeHtml(device(r.ua))}</div>
          </div>`).join("") : `<div class="ios-row"><div class="ios-row-label">${t("diag.none")}</div></div>`}
      </div>
      <div class="ios-section-footer">${t("diag.hint")}</div>
    </details>
    ${zero?.ok ? `
    <details class="diag">
      <summary class="ios-section-header">${t("diag.zeroTitle", { n: zero.rows.length })}</summary>
      <div class="ios-section-body">
        ${zero.rows.length ? zero.rows.map((z) => `
          <div class="diag-row">
            <div class="diag-top"><b>${escapeHtml(z.owner)}</b><span>${escapeHtml(z.day)}</span></div>
            <div class="diag-msg">${escapeHtml(z.name || "—")}</div>
            <div class="diag-ua">${escapeHtml([z.source, z.mode, z.pending ? "analysing" : "", z.failed ? "failed" : "", z.itemsKcal ? `foods add up to ${z.itemsKcal} kcal` : "", z.baseKcal ? `base ${z.baseKcal} kcal` : "", `saved ${when(z.updatedAt)}`].filter(Boolean).join(" · "))}</div>
          </div>`).join("") : `<div class="ios-row"><div class="ios-row-label">${t("diag.none")}</div></div>`}
      </div>
    </details>` : ""}`;
}

function membersSectionHtml() {
  return `<div class="ios-section" id="members-section"></div>`;
}

async function wireMembers(container, me) {
  const host = container.querySelector("#members-section");
  if (!host) return;
  const { apiFetch } = await import("../net.js");
  const call = async (body) => {
    try {
      const r = await apiFetch("/api/groups", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return await r.json();
    } catch { return { ok: false }; }
  };
  const callAuth = async (body) => {
    try {
      const r = await apiFetch("/api/auth", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return await r.json();
    } catch { return { ok: false, errorType: "network" }; }
  };
  const draw = async (data) => {
    const info = data ?? (await call({ op: "all" }));
    if (!info.ok || !info.isAdmin) { host.remove(); return; }
    host.innerHTML = `
      <div class="ios-section-header">${t("members.title")}</div>
      <div class="ios-section-body">
        ${info.people.map((p) => `
          <div class="mem-row">
            <span class="mem-name">${escapeHtml(p.username)}${p.username === me ? ` <i>${t("members.you")}</i>` : ""}</span>
            ${p.username === me ? "" : p.hasEmail
              ? `<span class="mem-email-on">✓ ${t("members.emailOn")}</span>`
              : `<button type="button" class="mem-email" data-email="${escapeHtml(p.username)}">${t("members.addEmail")}</button>`}
            ${p.username !== me ? `<button type="button" class="mem-remove" data-remove="${escapeHtml(p.username)}">${t("members.remove")}</button>` : ""}
            <span class="mem-groups">
              ${info.groups.map((g) => `
                <button type="button" class="mem-chip${p.groups.includes(g.id) ? " is-on" : ""}"
                        data-user="${escapeHtml(p.username)}" data-group="${escapeHtml(g.id)}" data-member="${p.groups.includes(g.id) ? "0" : "1"}">${escapeHtml(g.name)}</button>`).join("")}
            </span>
            ${p.groups.length === 0 ? `<span class="mem-warn">${t("members.none")}</span>` : ""}
          </div>`).join("")}
      </div>
      <div class="ios-section-footer">${t("members.hint")} ${t("members.emailHint")}${info.mailOn === false ? ` <b>${t("members.mailOff")}</b>` : ""}</div>`;
    host.querySelectorAll("[data-email]").forEach((b) => b.addEventListener("click", () => openMemberEmailSheet(b.dataset.email, { call: callAuth, onDone: () => draw() })));
    host.querySelectorAll("[data-remove]").forEach((b) => b.addEventListener("click", async () => {
      const who = b.dataset.remove;
      if (!confirm(t("members.removeConfirm", { name: who }))) return;
      b.disabled = true;
      b.textContent = t("auth.working");
      const out = await call({ op: "remove", username: who });
      if (!out.ok) { alert(out.message || t("errors.generic")); return draw(); }
      draw(out);
      // a place just opened up: refresh the invite section's count
      container.dispatchEvent(new CustomEvent("snapcal:members-changed"));
    }));
    host.querySelectorAll(".mem-chip").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      const out = await call({ op: "set", username: b.dataset.user, group: b.dataset.group, member: b.dataset.member === "1" });
      draw(out.ok ? out : undefined);
    }));
  };
  draw();
}

/**
 * The owner adds a recovery email for someone who has none, so they can use "Forgot password?"
 * themselves: the link goes to their inbox and they choose the password. The owner's password
 * confirms it (api/auth.js, op memberEmail); an email someone set themselves can't be replaced.
 */
async function openMemberEmailSheet(username, { call, onDone }) {
  const { openSheet, navBar, wireNavBar } = await import("./sheet.js");
  openSheet({
    onClosed: onDone,
    render(panel, close) {
      panel.innerHTML = `
        ${navBar({ title: t("members.emailTitle"), leading: { label: t("app.cancel") } })}
        <div class="sheet-panel-body mem-email-body">
          <p class="mem-email-lead">${t("members.emailLead", { name: escapeHtml(username) })}</p>
          <input type="email" class="auth-input" id="mem-email-input" autocomplete="off" autocapitalize="none" spellcheck="false" inputmode="email" placeholder="${t("auth.emailPlaceholder")}" aria-label="${t("auth.email")}">
          <input type="password" class="auth-input" id="mem-email-pass" autocomplete="current-password" placeholder="${t("members.yourPassword")}" aria-label="${t("members.yourPassword")}">
          <div class="acct-msg is-error" id="mem-email-err" role="status" hidden></div>
          <button type="button" class="acct-btn is-primary" id="mem-email-save">${t("app.save")}</button>
        </div>`;
      wireNavBar(panel, { onLeading: close });
      const email = panel.querySelector("#mem-email-input");
      const pass = panel.querySelector("#mem-email-pass");
      const err = panel.querySelector("#mem-email-err");
      const save = panel.querySelector("#mem-email-save");
      setTimeout(() => email.focus(), 300);
      save.addEventListener("click", async () => {
        save.disabled = true;
        save.textContent = t("auth.working");
        const out = await call({ op: "memberEmail", username, email: email.value.trim(), password: pass.value });
        if (!out.ok) {
          err.hidden = false;
          err.textContent = ({
            unauthorized: t("members.emailWrongPassword"), badEmail: t("members.emailBad"), emailTaken: t("members.emailTaken"),
            hasEmail: t("members.emailHas"), network: t("errors.offline"),
          })[out.errorType] ?? (out.message || t("errors.generic"));
          save.disabled = false;
          save.textContent = t("app.save");
          return;
        }
        panel.querySelector(".mem-email-body").innerHTML = `
          <p class="mem-email-lead"><b>${t("members.emailDoneTitle")}</b></p>
          <p class="mem-email-lead">${t("members.emailDone", { name: escapeHtml(username), email: escapeHtml(out.email) })}</p>
          ${out.mailOn === false ? `<p class="acct-msg is-error">${t("members.mailOff")}</p>` : ""}
          <button type="button" class="acct-btn is-primary" id="mem-email-ok">${t("members.emailOk")}</button>`;
        panel.querySelector("#mem-email-ok").addEventListener("click", close);
      });
    },
  });
}

/** Invite people: everyone has REFERRALS links (api/invites.js); the owner sees places used instead. */
function inviteSectionHtml() {
  return `<div class="ios-section" id="invite-section"></div>`;
}

async function wireInvites(container) {
  const host = container.querySelector("#invite-section");
  if (!host) return;
  const { apiFetch } = await import("../net.js");
  const call = async (body) => {
    try {
      const r = await apiFetch("/api/invites", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return await r.json();
    } catch { return { ok: false, message: t("errors.offline") }; }
  };
  const draw = async (msg = "") => {
    const info = await call({ op: "list" });
    if (!info.ok) { host.remove(); return; }
    const admin = info.isAdmin;
    const full = admin ? info.members + info.invites.length >= info.max : info.left === 0;
    const footer = admin ? (full ? t("invite.full") : t("invite.hint")) : (full ? t("invite.noneLeft", { max: info.referrals }) : t("invite.hintFriends"));
    host.innerHTML = `
      <div class="ios-section-header">${admin ? t("invite.title") : t("invite.titleFriends")}</div>
      <div class="ios-section-body">
        <div class="ios-row"><div class="ios-row-label">${admin ? t("invite.places", { used: info.members, max: info.max }) : t("groups.invitesLeft", { n: info.left, max: info.referrals })}</div></div>
        <div class="acct-actions"><button type="button" class="acct-btn inv-create" id="inv-create" ${full ? "disabled" : ""}>＋ ${t("invite.create")}</button></div>
        ${info.invites.length ? `
          <div class="inv-head">${t("invite.open")}</div>
          ${info.invites.map((i) => `
            <div class="inv-row">
              <span class="inv-group">${escapeHtml((info.groups ?? []).find((g) => g.id === i.group_id)?.name ?? "")}</span>
              <span class="inv-code">…${i.code.slice(-6)}</span>
              <span class="inv-exp">${t("invite.expires", { date: new Date(i.expires_at).toLocaleDateString() })}</span>
              <button type="button" class="inv-copy" data-copy="${i.code}">⧉</button>
              <button type="button" class="inv-cancel" data-revoke="${i.code}">${t("invite.cancel")}</button>
            </div>`).join("")}` : ""}
        ${msg ? `<div class="acct-msg">${msg}</div>` : ""}
      </div>
      <div class="ios-section-footer">${footer}</div>`;

    const linkFor = (code) => `${location.origin}/?invite=${code}`;
    const hand = async (code) => {
      const url = linkFor(code);
      // the phone's share sheet (WhatsApp, Messages…) when there is one, else copy
      if (navigator.share) {
        try { await navigator.share({ text: `${t("invite.shareText")} ${url}` }); return ""; } catch { /* dismissed: fall through to copy */ }
      }
      try { await navigator.clipboard.writeText(url); } catch { /* old browsers */ }
      return t("invite.copied");
    };
    host.querySelector("#inv-create")?.addEventListener("click", async () => {
      const groups = info.groups ?? [];
      // Ask which group the newcomer joins — the whole point of having groups.
      const chosen = groups.length > 1 ? await askGroup(host, groups) : groups[0]?.id ?? null;
      if (!chosen) return draw();
      const made = await call({ op: "create", group: chosen });
      const why = { referrals: t("invite.noneLeft", { max: info.referrals ?? 3 }), full: t("invite.full"), notMember: t("invite.notMember") }[made.errorType];
      if (!made.ok) return draw(why || made.message || t("errors.generic"));
      draw(await hand(made.code));
    });
    host.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => draw(await hand(b.dataset.copy))));
    host.querySelectorAll("[data-revoke]").forEach((b) => b.addEventListener("click", async () => { await call({ op: "revoke", code: b.dataset.revoke }); draw(); }));
  };
  container.addEventListener("snapcal:members-changed", () => draw());
  draw();
}

/** Little inline picker: which group is this invite for? */
function askGroup(host, groups) {
  return new Promise((resolve) => {
    const box = document.createElement("div");
    box.className = "inv-pick";
    box.innerHTML = `<div class="inv-pick-title">${t("groups.inviteTo")}</div>
      <div class="inv-pick-row">
        ${groups.map((g) => `<button type="button" class="lang-btn" data-pick="${escapeHtml(g.id)}">${escapeHtml(g.name)}</button>`).join("")}
      </div>
      <button type="button" class="inv-pick-cancel" data-pick="">${t("groups.cancel")}</button>`;
    host.querySelector(".ios-section-body")?.appendChild(box);
    box.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => { box.remove(); resolve(b.dataset.pick || null); }));
  });
}

/** Photo quality: what each scan costs to analyse and store. */
function scanQualityHtml(profile) {
  const current = ["tiny", "saver", "standard"].includes(profile.scanQuality) ? profile.scanQuality : "saver";
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("scanq.title")}</div>
      <div class="ios-section-body">
        ${["tiny", "saver", "standard"].map((k) => `
          <button type="button" class="onb-choice scanq-choice${k === current ? " is-on" : ""}" data-scanq="${k}">
            <span class="onb-choice-label">${t(`scanq.${k}`)}</span>
            <span class="onb-choice-sub">${t(`scanq.sub.${k}`)}</span>
          </button>`).join("")}
      </div>
      <div class="ios-section-footer">${t("scanq.hint")}</div>
    </div>`;
}

/** Accuracy settings: whether exercise is eaten back, and whether to use learned maintenance. */
function accuracySectionHtml(profile) {
  const raw = profile.exerciseCreditPct;
  const auto = raw === undefined || raw === null || raw === "" || raw === "auto";
  const pct = Math.round(store.exerciseCreditRatio() * 100);
  const learnOn = profile.useLearnedTdee !== false;
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("accuracy.exTitle")}</div>
      <div class="ios-section-body">
        <div class="lang-row">
          <button type="button" class="lang-btn${auto ? " is-on" : ""}" data-excredit="auto">${t("accuracy.exAuto", { pct })}</button>
          ${[0, 25, 40].map((v) => `<button type="button" class="lang-btn${!auto && v === pct ? " is-on" : ""}" data-excredit="${v}">${t(`accuracy.ex${v}`)}</button>`).join("")}
        </div>
      </div>
      <div class="ios-section-footer">${t("accuracy.exHint")}</div>
    </div>
    <div class="ios-section">
      <div class="ios-section-header">${t("accuracy.learnTitle")}</div>
      <div class="ios-section-body">
        <div class="lang-row">
          <button type="button" class="lang-btn${learnOn ? " is-on" : ""}" data-learn="on">${t("accuracy.learnOn")}</button>
          <button type="button" class="lang-btn${!learnOn ? " is-on" : ""}" data-learn="off">${t("accuracy.learnOff")}</button>
        </div>
      </div>
      <div class="ios-section-footer">${t("accuracy.learnHint")}</div>
    </div>`;
}

/** Which doodle: sets the drawing (hair) and the pronoun in its messages. */
function doodlePickHtml() {
  const v = store.getProfile().doodleVariant === "b" ? "b" : "a";
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("doodlePick.title")}</div>
      <div class="ios-section-body">
        <div class="lang-row">
          <button type="button" class="lang-btn${v === "a" ? " is-on" : ""}" data-doodle="a">${t("doodlePick.boy")}</button>
          <button type="button" class="lang-btn${v === "b" ? " is-on" : ""}" data-doodle="b">${t("doodlePick.girl")}</button>
        </div>
      </div>
      <div class="ios-section-footer">${t("doodlePick.hint")}${nanoFailure()?.errorType === "billing" ? `<br><br>${t("doodlePick.needsBilling")}` : ""}</div>
    </div>`;
}

/** Appearance: Mono (the default) in light, dark or following the phone, or the Classic look;
 *  plus whether Mono keeps colour on its markers. Stored on the profile, so it syncs. */
function appearanceSectionHtml(profile) {
  const current = THEMES.includes(profile.theme) ? profile.theme : resolveTheme(profile).theme === "mono" ? "mono-light" : "classic";
  const swatches = {
    "mono-light": ["#FFFFFF", "#000000", "#D14343"],
    "mono-dark": ["#000000", "#FFFFFF", "#E85D5D"],
    "mono-auto": ["#FFFFFF", "#000000"],
    classic: ["#F7F6F3", "#FF952D", "#6B8DE3"],
  };
  const isMono = current !== "classic";
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("appearance.title")}</div>
      <div class="ios-section-body">
        ${THEMES.map((id) => `
          <button type="button" class="ios-row theme-row${id === current ? " is-on" : ""}" data-theme-pick="${id}" aria-pressed="${id === current}">
            <span class="theme-swatches${id === "mono-auto" ? " split" : ""}">${swatches[id].map((c) => `<i style="background:${c}"></i>`).join("")}</span>
            <span class="theme-text"><b>${t(`appearance.${id}`)}</b><small>${t(`appearance.${id}Sub`)}</small></span>
            <span class="theme-radio" aria-hidden="true"></span>
          </button>`).join("")}
        <label class="ios-row theme-markers${isMono ? "" : " is-disabled"}">
          <span class="theme-text"><b>${t("appearance.markers")}</b><small>${t("appearance.markersSub")}</small></span>
          <input type="checkbox" role="switch" class="ios-switch" id="mono-markers" ${profile.monoMarkers !== false ? "checked" : ""} ${isMono ? "" : "disabled"} />
        </label>
        <label class="ios-row theme-markers">
          <span class="theme-text"><b>${t("appearance.sounds")}</b><small>${t(isMono ? "appearance.soundsSubMono" : "appearance.soundsSubClassic")}</small></span>
          <input type="checkbox" role="switch" class="ios-switch" id="sounds-on" ${profile.soundsOn !== false ? "checked" : ""} />
        </label>
      </div>
      <div class="ios-section-footer">${t("appearance.footer")}</div>
    </div>
  `;
}

function wireAppearance(container) {
  container.querySelectorAll("[data-theme-pick]").forEach((btn) => {
    btn.addEventListener("click", () => store.setProfile({ theme: btn.dataset.themePick }));
  });
  container.querySelector("#mono-markers")?.addEventListener("change", (e) => {
    store.setProfile({ monoMarkers: e.target.checked });
  });
  container.querySelector("#sounds-on")?.addEventListener("change", (e) => {
    store.setProfile({ soundsOn: e.target.checked });
  });
}

/** Language picker — per person, stored on the profile so it follows them between devices. */
function languageSectionHtml() {
  const lang = currentLanguage();
  const label = { en: "profile.english", es: "profile.spanish" };
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("profile.language")}</div>
      <div class="ios-section-body">
        <div class="lang-row">
          ${supportedLanguages()
            .map((code) => `<button type="button" class="lang-btn${code === lang ? " is-on" : ""}" data-lang="${code}">${t(label[code])}</button>`)
            .join("")}
        </div>
      </div>
    </div>
  `;
}

function wireLanguage(container) {
  container.querySelectorAll("[data-lang]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const code = btn.dataset.lang;
      if (code === currentLanguage()) return;
      store.setProfile({ language: code }); // travels with this person's profile on sync
      await setLanguage(code);
    });
  });
}

function syncSectionHtml() {
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("profileScreen.sync")}</div>
      <div class="ios-section-body">
        <div class="ios-row linklike" id="sync-row">
          <div class="ios-row-label">${t("profileScreen.status")}</div>
          <div class="ios-row-spacer"></div>
          <div class="ios-row-value" id="sync-status-value">${syncStatusLabel(sync.getSyncStatus())}</div>
        </div>
      </div>
      <div class="ios-section-footer">${t("profileScreen.syncNow")}</div>
    </div>
  `;
}

function wireSyncSection(container) {
  const row = container.querySelector("#sync-row");
  if (!row) return;
  row.addEventListener("click", async () => {
    const valueEl = container.querySelector("#sync-status-value");
    if (valueEl) valueEl.textContent = syncStatusLabel({ state: "pending" });
    await sync.syncNow();
    const freshValueEl = container.querySelector("#sync-status-value");
    if (freshValueEl) freshValueEl.textContent = syncStatusLabel(sync.getSyncStatus());
  });
}

function dailyGoalsSectionHtml(profile, goals) {
  const rows = GOAL_FIELDS.map((f) => {
    const hasOverride = profile[f.key] !== null && profile[f.key] !== undefined;
    return `
      <div class="ios-row">
        <div class="ios-row-label">${f.label}</div>
        <div class="ios-row-spacer"></div>
        ${hasOverride ? `<button class="auto-pill" data-auto="${f.id}">${t("ui.auto")}</button>` : ""}
        <input type="text" class="numeric-input" id="goal-${f.id}" />
        <div class="ios-row-unit">${f.unit}</div>
      </div>
    `;
  }).join("");
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("profileScreen.dailyGoals")}</div>
      <div class="ios-section-body">${rows}</div>
      <div class="ios-section-footer">Protein, carbs and fat are calculated from your calorie target unless you set them yourself.</div>
    </div>
  `;
}

function calculatorSectionHtml(goals) {
  return `
    <div class="ios-section">
      <div class="ios-section-header">${t("profileScreen.calculator")}</div>
      <div class="ios-section-body">${calculatorEstimateRowsHtml(goals)}</div>
      <div class="ios-section-footer">Estimate based on the Mifflin-St Jeor equation.</div>
      <div style="margin-top:12px;">
        <button class="btn-bordered" id="use-calculated-target">Use calculated target (${roundDisplay(goals.computedTargetCalories)} kcal)</button>
      </div>
    </div>
  `;
}

function wireDailyGoalsSection(container, profile, goals) {
  for (const f of GOAL_FIELDS) {
    const input = container.querySelector(`#goal-${f.id}`);
    const currentValue = () => {
      const p = store.getProfile();
      return p[f.key] !== null && p[f.key] !== undefined ? p[f.key] : store.computeGoals()[f.derivedKey];
    };
    wireNumericInput(input, {
      getValue: currentValue,
      decimal: f.decimal,
      min: 0,
      max: f.id === "calories" ? 20000 : 2000,
      onCommit: (v) => {
        store.setProfile({ [f.key]: v });
        render(container);
      },
    });

    const autoBtn = container.querySelector(`[data-auto="${f.id}"]`);
    if (autoBtn) {
      autoBtn.addEventListener("click", () => {
        store.setProfile({ [f.key]: null });
        render(container);
      });
    }
  }
}

function wireCalculatorSection(container, goals) {
  const btn = container.querySelector("#use-calculated-target");
  if (btn) {
    btn.addEventListener("click", () => {
      store.setProfile({ customTargetKcal: null });
      render(container);
    });
  }
}
