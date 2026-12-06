// login.js — sign in / create account screen. Replaces the bare passcode prompt: people get a
// username they can remember, a password they choose, and a way to change it.
//
// The token returned by /api/auth is a signed session, stored exactly where the old passcode was,
// so every existing call (sync, Gemini, the Us page) keeps working untouched.

import { biteMark, numberedHtml } from "./mark.js";
import { setStoredToken, getStoredToken, takeSessionEnded } from "../net.js";
import { t, currentLanguage } from "../i18n.js";
import { mountGoogleButton } from "./google-login.js";

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export async function postAuth(payload, { timeoutMs = 0 } = {}) {
  // A stalled connection (weak signal, a captive Wi-Fi page) doesn't fail, it just never answers.
  // Callers that can't afford to wait forever pass a timeout, and it counts as being offline.
  const controller = timeoutMs > 0 && typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch("/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-snapcal-token": getStoredToken() },
      body: JSON.stringify(payload),
      ...(controller ? { signal: controller.signal } : {}),
    });
    return await res.json();
  } catch (err) {
    return { ok: false, errorType: "network", message: t("errors.offline") };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** How long opening the app waits for the server before carrying on from what's on the phone. */
export const BOOT_AUTH_TIMEOUT_MS = 5000;

/** The token from a password-reset email link (?reset=...), if the app was opened from one. */
export function resetLinkToken() {
  return new URLSearchParams(location.search).get("reset") || "";
}

let lastWhoami = null;
let lastAccount = null; // the same answer, for the recovery-email check that follows consent

/** True when the signed-in account hasn't agreed to the current privacy policy yet. */
export async function consentNeeded() {
  const out = lastWhoami ?? (await postAuth({ op: "whoami" }, { timeoutMs: BOOT_AUTH_TIMEOUT_MS }));
  lastWhoami = null;
  lastAccount = out;
  return out?.ok === true && out.needsConsent === true;
}

/** Whether a whoami answer says this account has no recovery email. Only a clear "none" counts:
 *  offline, or a database hiccup (the answer then has no email field), never blocks anyone. */
export function needsRecoveryEmail(out) {
  return out?.ok === true && typeof out.username === "string" && "email" in out && !out.email;
}

/** The signed-in username when the account still has no recovery email, else null. */
export async function emailNeeded() {
  const out = lastAccount ?? (await postAuth({ op: "whoami" }, { timeoutMs: BOOT_AUTH_TIMEOUT_MS }));
  lastAccount = null;
  return needsRecoveryEmail(out) ? out.username : null;
}

const looksLikeEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);

/**
 * Full-screen "add a recovery email" for an account that has none, so a forgotten password can
 * always be reset by email ("Forgot password?"). Typed twice, since a typo here is only found the
 * day it's needed. The session is enough to add the first one (api/auth.js). Resolves once it's
 * saved, or on "Not now" (asked again the next time the app opens).
 */
export function renderEmailGate(container, username) {
  return new Promise((resolve) => {
    let error = "";
    let busy = false;
    let typed = { email: "", again: "" };
    const draw = () => {
      container.innerHTML = `
        <div class="auth-screen">
          <div class="auth-card">
            <div class="auth-brand">Boca0</div>
            <h1 class="auth-title">${t("auth.emailGateTitle")}</h1>
            <div class="auth-sub">${t("auth.emailGateSub")}</div>
            <div class="auth-who">${t("auth.emailGateWho", { name: escapeHtml(username) })}</div>
            <input id="eg-email" class="auth-input" type="email" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="email" placeholder="${t("auth.emailPlaceholder")}" aria-label="${t("auth.email")}" value="${escapeHtml(typed.email)}" />
            <input id="eg-again" class="auth-input" type="email" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="off" placeholder="${t("auth.emailAgain")}" aria-label="${t("auth.emailAgain")}" value="${escapeHtml(typed.again)}" />
            ${error ? `<div class="auth-error" role="alert">${escapeHtml(error)}</div>` : ""}
            <button type="button" class="auth-submit" id="eg-go" ${busy ? "disabled" : ""}>${busy ? t("auth.working") : t("auth.emailGateGo")}</button>
            <button type="button" class="auth-switch" id="eg-later">${t("auth.emailGateLater")}</button>
          </div>
        </div>`;
      const email = container.querySelector("#eg-email");
      const again = container.querySelector("#eg-again");
      email.addEventListener("input", () => { typed.email = email.value; });
      again.addEventListener("input", () => { typed.again = again.value; });
      container.querySelector("#eg-go").addEventListener("click", async () => {
        const a = email.value.trim().toLowerCase(), b = again.value.trim().toLowerCase();
        if (!a) { error = t("auth.emailGateEmpty"); draw(); return; }
        if (!looksLikeEmail(a)) { error = t("members.emailBad"); draw(); return; }
        if (a !== b) { error = t("auth.emailMismatch"); draw(); return; }
        busy = true; error = ""; draw();
        const out = await postAuth({ op: "setEmail", username, email: a });
        busy = false;
        // "unauthorized" here means one was set meanwhile (another phone): it has an email now
        if (out.ok || out.errorType === "unauthorized") { resolve(); return; }
        error = { badEmail: t("members.emailBad"), emailTaken: t("members.emailTaken"), network: t("errors.offline") }[out.errorType] ?? (out.message || t("errors.generic"));
        draw();
      });
      // "Not now" lets them in and asks again next time. It used to be "Sign out", the only other
      // button, and people tapped it to get past the screen, then couldn't get back in.
      container.querySelector("#eg-later").addEventListener("click", () => resolve());
    };
    draw();
  });
}

/**
 * Full-screen "before you continue" for the privacy policy. Resolves once they agree; the only
 * other way out is signing out, so nothing is collected without consent.
 */
export function renderConsent(container) {
  return new Promise((resolve) => {
    let error = "";
    let busy = false;
    const draw = () => {
      container.innerHTML = `
        <div class="auth-screen consent-screen">
          <div class="consent">
            <span class="consent-mark">${biteMark(44)}</span>
            <h1 class="consent-title">${t("privacy.consentTitle")}</h1>
            <p class="consent-sub">${t("privacy.consentSub")}</p>
            <div class="consent-card">${numberedHtml([1, 2, 3, 4].map((i) => [t(`privacy.p${i}t`), t(`privacy.p${i}`)]))}</div>
            <label class="consent-check"><input type="checkbox" id="consent-box" />
              <span>${t("privacy.agree")} <a href="/privacy.html" target="_blank" rel="noopener">${t("privacy.policyLink")}</a></span></label>
            ${error ? `<div class="auth-error">${escapeHtml(error)}</div>` : ""}
            <button type="button" class="auth-submit" id="consent-go" ${busy ? "disabled" : ""}>${busy ? t("auth.working") : t("privacy.continue")}</button>
            <button type="button" class="auth-switch consent-out" id="consent-out">${t("auth.signOut")}</button>
          </div>
        </div>`;
      container.querySelector("#consent-go").addEventListener("click", async () => {
        if (!container.querySelector("#consent-box").checked) { error = t("privacy.tickFirst"); draw(); return; }
        busy = true; draw();
        const out = await postAuth({ op: "consent" });
        busy = false;
        if (!out.ok) { error = out.message || t("errors.generic"); draw(); return; }
        resolve();
      });
      container.querySelector("#consent-out").addEventListener("click", () => {
        setStoredToken("");
        location.reload();
      });
    };
    draw();
  });
}

/** True when this device holds a session the server still accepts. */
export async function hasValidSession() {
  // A reset link always goes to the reset screen, even on a phone that is still signed in.
  if (resetLinkToken()) return false;
  if (!getStoredToken()) return false;
  const out = await postAuth({ op: "whoami" }, { timeoutMs: BOOT_AUTH_TIMEOUT_MS });
  // No answer (offline, or a connection that stalls): keep the signed-in session and open the
  // app from what's on the phone. The server still checks the session on every request, so
  // nothing is let through; the alternative was a blank screen until the network came back.
  if (out.errorType === "network") {
    lastWhoami = out; // so the consent check below doesn't wait on the network a second time
    return true;
  }
  if (!out.ok && out.errorType === "unauthorized") {
    // stale session (e.g. the account was renamed): clear it so the sign-in screen appears
    setStoredToken("");
    try { localStorage.removeItem("snapcal.username"); } catch { /* private mode */ }
    return false;
  }
  if (out.ok && out.username) {
    try { localStorage.setItem("snapcal.username", out.username); } catch { /* private mode */ }
  }
  // an older session the server swapped for one tied to the current password
  if (out.ok && typeof out.token === "string" && out.token.split(".").length === 4) setStoredToken(out.token);
  lastWhoami = out;
  return out.ok === true;
}

/**
 * Renders the full-screen login into `container`. Resolves once signed in.
 * @param {{mode?: "login"|"signup"}} opts
 */
export function renderLogin(container, { mode = "login" } = {}) {
  // Arriving from an invite link (?invite=CODE): go straight to sign-up with the code filled in.
  const linkCode = new URLSearchParams(location.search).get("invite");
  if (linkCode) mode = "signup";
  let linkProblem = null;
  if (linkCode) {
    fetch("/api/invites", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op: "check", code: linkCode }) })
      .then((r) => r.json())
      .then((out) => { if (out.ok && !out.valid) { linkProblem = out.reason; const el = container.querySelector("#auth-link-msg"); if (el) el.textContent = t(`invite.bad.${out.reason}`); } })
      .catch(() => {});
  }
  const resetToken = resetLinkToken();
  if (resetToken) mode = "reset";
  return new Promise((resolve) => {
    let current = mode;
    let busy = false;
    let error = "";
    let notice = "";
    let google = null; // { credential, email, suggestion } while a Google newcomer picks a username
    // the server stopped accepting this phone's sign-in: say so, and fill in who they were
    const sessionEnded = takeSessionEnded();
    let lastUser = "";
    try { lastUser = sessionEnded ? localStorage.getItem("snapcal.username") || "" : ""; } catch { /* private mode */ }

    const signedIn = (token, username) => {
      setStoredToken(token);
      try { localStorage.setItem("snapcal.username", username); } catch { /* private mode */ }
      if (linkCode || resetToken) history.replaceState(null, "", location.pathname);
      resolve({ username, mustChange: false });
    };

    /** "Forgot password?" and "choose a new password" (from the emailed link). */
    const drawRecovery = () => {
      const isReset = current === "reset";
      container.innerHTML = `
        <div class="auth-screen">
          <div class="auth-card">
            <div class="auth-brand">Boca0</div>
            <h1 class="auth-title">${isReset ? t("auth.resetTitle") : t("auth.forgotTitle")}</h1>
            <div class="auth-sub">${isReset ? t("auth.resetSub") : t("auth.forgotSub")}</div>
            ${isReset ? `
              <label class="auth-label" for="auth-new">${t("auth.newPassword")}</label>
              <input id="auth-new" class="auth-input" type="password" autocomplete="new-password" />
              <label class="auth-label" for="auth-new2">${t("auth.repeatPassword")}</label>
              <input id="auth-new2" class="auth-input" type="password" autocomplete="new-password" />` : `
              <label class="auth-label" for="auth-id">${t("auth.userOrEmail")}</label>
              <input id="auth-id" class="auth-input" type="text" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="username" />`}
            ${error ? `<div class="auth-error">${escapeHtml(error)}</div>` : ""}
            ${notice ? `<div class="auth-notice">${escapeHtml(notice)}</div>` : ""}
            ${notice && !isReset ? "" : `<button type="button" class="auth-submit" id="auth-submit" ${busy ? "disabled" : ""}>
              ${busy ? t("auth.working") : isReset ? t("auth.resetButton") : t("auth.sendLink")}
            </button>`}
            <button type="button" class="auth-switch" id="auth-back">${t("auth.backToSignIn")}</button>
          </div>
        </div>`;

      const submit = async () => {
        if (busy) return;
        let payload;
        if (isReset) {
          const a = container.querySelector("#auth-new").value;
          const b = container.querySelector("#auth-new2").value;
          if (a.length < 8) { error = t("auth.tooShort"); drawRecovery(); return; }
          if (a !== b) { error = t("auth.noMatch"); drawRecovery(); return; }
          payload = { op: "reset", token: resetToken, newPassword: a };
        } else {
          const identifier = container.querySelector("#auth-id").value.trim();
          if (!identifier) { error = t("auth.userOrEmail"); drawRecovery(); return; }
          payload = { op: "forgot", identifier, lang: currentLanguage() === "es" ? "es" : "en" };
        }
        busy = true; error = ""; drawRecovery();
        const out = await postAuth(payload);
        busy = false;
        if (!out.ok) { error = out.message || t("errors.generic"); drawRecovery(); return; }
        if (isReset) return signedIn(out.token, out.username);
        notice = t("auth.linkSent");
        drawRecovery();
      };

      container.querySelector("#auth-submit")?.addEventListener("click", submit);
      container.querySelectorAll(".auth-input").forEach((el) => el.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); }));
      container.querySelector("#auth-back").addEventListener("click", () => {
        if (resetToken) history.replaceState(null, "", location.pathname);
        current = "login"; error = ""; notice = ""; draw();
      });
      container.querySelector(".auth-input")?.focus();
    };

    const draw = () => {
      if (current === "forgot" || (current === "reset" && resetLinkToken())) return drawRecovery();
      if (current === "googleName" && google) return drawGoogleName();
      const isSignup = current === "signup";
      container.innerHTML = `
        <div class="auth-screen">
          <div class="auth-card">
            <div class="auth-brand">Boca0</div>
            <h1 class="auth-title">${isSignup && linkCode ? t("invite.joinTitle") : isSignup ? t("auth.createTitle") : t("auth.signInTitle")}</h1>
            ${!isSignup && sessionEnded ? `<div class="auth-notice">${t("auth.sessionEnded")}</div>` : ""}
            ${isSignup && linkCode ? `<div class="auth-sub">${t("invite.joinSub")}</div><div class="auth-error" id="auth-link-msg">${linkProblem ? t(`invite.bad.${linkProblem}`) : ""}</div>` : ""}

            <label class="auth-label" for="auth-user">${t("auth.username")}</label>
            <input id="auth-user" class="auth-input" type="text" autocapitalize="none" autocorrect="off"
                   spellcheck="false" autocomplete="username" inputmode="text" value="${escapeHtml(lastUser)}" />

            <label class="auth-label" for="auth-pass">${t("auth.password")}</label>
            <input id="auth-pass" class="auth-input" type="password"
                   autocomplete="${isSignup ? "new-password" : "current-password"}" />

            ${isSignup && !linkCode ? `
              <label class="auth-label" for="auth-invite">${t("auth.invite")}</label>
              <input id="auth-invite" class="auth-input" type="text" autocapitalize="none" autocorrect="off" />
              <div class="auth-hint">${t("auth.inviteHint")}</div>` : ""}
            ${isSignup ? `
              <label class="consent-check"><input type="checkbox" id="auth-consent" /> <span>${t("privacy.agreeSignup")} <a href="/privacy.html" target="_blank" rel="noopener">${t("privacy.policyLink")}</a></span></label>` : ""}

            ${error ? `<div class="auth-error">${escapeHtml(error)}</div>` : ""}

            <button type="button" class="auth-submit" id="auth-submit" ${busy ? "disabled" : ""}>
              ${busy ? t("auth.working") : isSignup ? t("auth.createButton") : t("auth.signInButton")}
            </button>
            ${!isSignup || linkCode ? `<div class="auth-or" id="auth-or" hidden><span>${t("auth.or")}</span></div>
            <div class="auth-google" id="auth-google"></div>` : ""}

            <button type="button" class="auth-switch" id="auth-switch">
              ${isSignup ? t("auth.haveAccount") : t("auth.noAccount")}
            </button>
            ${!isSignup ? `<button type="button" class="auth-switch auth-forgot" id="auth-forgot">${t("auth.forgotLink")}</button>` : ""}
          </div>
        </div>`;

      const userEl = container.querySelector("#auth-user");
      const passEl = container.querySelector("#auth-pass");
      const inviteEl = container.querySelector("#auth-invite");

      const submit = async () => {
        if (busy) return;
        const username = userEl.value.trim().toLowerCase();
        const password = passEl.value;
        if (username === "" || password === "") {
          error = t("auth.fillBoth");
          draw();
          return;
        }
        const consent = container.querySelector("#auth-consent")?.checked === true;
        if (current === "signup" && !consent) {
          error = t("privacy.tickFirst");
          draw();
          container.querySelector("#auth-user").value = username;
          return;
        }
        busy = true;
        error = "";
        draw();

        const out = await postAuth(
          current === "signup"
            ? { op: "signup", username, password, invite: linkCode || inviteEl?.value.trim(), consent }
            : { op: "login", username, password }
        );
        busy = false;

        if (!out.ok) {
          error = out.message || t("errors.generic");
          draw();
          // keep what they typed rather than making them start again
          container.querySelector("#auth-user").value = username;
          return;
        }
        setStoredToken(out.token);
        try { localStorage.setItem("snapcal.username", username); } catch { /* private mode */ }
        if (linkCode) history.replaceState(null, "", location.pathname);
        resolve({ username, mustChange: out.mustChange === true });
      };
      container.querySelector("#auth-forgot")?.addEventListener("click", () => {
        current = "forgot"; error = ""; notice = ""; draw();
      });

      container.querySelector("#auth-submit").addEventListener("click", submit);
      [userEl, passEl, inviteEl].forEach((el) =>
        el?.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); })
      );
      container.querySelector("#auth-switch").addEventListener("click", () => {
        current = current === "signup" ? "login" : "signup";
        error = "";
        draw();
      });
      const googleEl = container.querySelector("#auth-google");
      if (googleEl) {
        mountGoogleButton(googleEl, {
          onCredential: (credential) => withGoogle(credential, { invite: linkCode || inviteEl?.value.trim() || "" }),
          lang: currentLanguage() === "es" ? "es" : "en",
          dark: document.documentElement.dataset.mode === "dark",
        }).then((shown) => { const or = container.querySelector("#auth-or"); if (shown && or) or.hidden = false; });
      }
      userEl.focus();
    };

    /** Signed in (or a new account made) with Google. */
    const googleSignedIn = (out) => {
      setStoredToken(out.token);
      try { localStorage.setItem("snapcal.username", out.username); } catch { /* private mode */ }
      // Google's name, offered to the profile once it exists (js/app.js), so nobody is nameless
      if (out.created && out.name) { try { localStorage.setItem("snapcal.googleName", out.name); } catch { /* private mode */ } }
      if (linkCode) history.replaceState(null, "", location.pathname);
      resolve({ username: out.username, mustChange: false });
    };

    const withGoogle = async (credential, { invite = "", username = "", consent = false } = {}) => {
      if (busy) return;
      busy = true; error = "";
      if (current === "googleName") drawGoogleName();
      const out = await postAuth({ op: "google", credential, ...(invite ? { invite } : {}), ...(username ? { username, consent } : {}) });
      busy = false;
      if (out.ok) return googleSignedIn(out);
      if (out.errorType === "needsUsername") {
        google = { credential, email: out.email, suggestion: out.suggestion, invite };
        current = "googleName";
        return draw();
      }
      error = out.errorType === "noAccount" ? t("auth.googleNoAccount", { email: out.email ?? "" })
        : out.errorType === "googleOff" ? t("auth.googleOff")
        : out.message || t("errors.generic");
      draw();
    };

    /** A new person (from an invite link) chose Google: pick a username and agree to the policy. */
    const drawGoogleName = () => {
      const typed = container.querySelector("#auth-gname")?.value;
      container.innerHTML = `
        <div class="auth-screen">
          <div class="auth-card">
            <div class="auth-brand">Boca0</div>
            <h1 class="auth-title">${t("auth.googleNameTitle")}</h1>
            <div class="auth-sub">${escapeHtml(t("auth.googleNameSub", { email: google.email ?? "" }))}</div>
            <label class="auth-label" for="auth-gname">${t("auth.username")}</label>
            <input id="auth-gname" class="auth-input" type="text" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="username"
                   value="${escapeHtml(typed ?? google.suggestion ?? "")}" />
            <div class="auth-hint">${t("auth.googleNameHint")}</div>
            <label class="consent-check"><input type="checkbox" id="auth-gconsent" /> <span>${t("privacy.agreeSignup")} <a href="/privacy.html" target="_blank" rel="noopener">${t("privacy.policyLink")}</a></span></label>
            ${error ? `<div class="auth-error">${escapeHtml(error)}</div>` : ""}
            <button type="button" class="auth-submit" id="auth-gcreate" ${busy ? "disabled" : ""}>${busy ? t("auth.working") : t("auth.createButton")}</button>
            <button type="button" class="auth-switch" id="auth-gback">${t("auth.backToSignIn")}</button>
          </div>
        </div>`;
      const go = () => {
        const username = container.querySelector("#auth-gname").value.trim().toLowerCase();
        const consent = container.querySelector("#auth-gconsent").checked;
        if (!username) { error = t("auth.username"); return drawGoogleName(); }
        if (!consent) { error = t("privacy.tickFirst"); return drawGoogleName(); }
        withGoogle(google.credential, { invite: google.invite, username, consent });
      };
      container.querySelector("#auth-gcreate").addEventListener("click", go);
      container.querySelector("#auth-gname").addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
      container.querySelector("#auth-gback").addEventListener("click", () => { google = null; current = linkCode ? "signup" : "login"; error = ""; draw(); });
    };

    draw();
  });
}
