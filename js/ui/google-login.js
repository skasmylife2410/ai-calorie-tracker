// google-login.js — the "Continue with Google" button on the sign-in screen.
//
// Uses Google Identity Services: Google's own button (its branding rules ask for it) opens a
// Google window, and hands back a signed ID token that api/auth.js checks ({ op: "google" }).
// Nothing loads from Google until the sign-in screen asks, and nothing shows at all when the
// server has no GOOGLE_CLIENT_ID (GET /api/auth?op=config).

const GSI_SRC = "https://accounts.google.com/gsi/client";

let configPromise = null;
/** The app's Google client ID, or null when Google sign-in is off (or the server can't be reached). */
export function googleClientId() {
  if (!configPromise) configPromise = fetch("/api/auth?op=config", { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((out) => (typeof out?.googleClientId === "string" && out.googleClientId ? out.googleClientId : null))
    .catch(() => null);
  return configPromise;
}

let scriptPromise = null;
function loadGsi() {
  if (globalThis.google?.accounts?.id) return Promise.resolve(globalThis.google.accounts.id);
  if (!scriptPromise) scriptPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = GSI_SRC;
    s.async = true;
    s.onload = () => (globalThis.google?.accounts?.id ? resolve(globalThis.google.accounts.id) : reject(new Error("gsi")));
    s.onerror = () => { scriptPromise = null; reject(new Error("gsi")); };
    document.head.appendChild(s);
  });
  return scriptPromise;
}

/**
 * Draws Google's button into `el` and calls `onCredential(idToken)` when the person picks an
 * account. Resolves true when the button is showing, false when Google sign-in is off or Google
 * can't be reached (the password form still works either way).
 */
export async function mountGoogleButton(el, { onCredential, lang = "en", dark = false } = {}) {
  if (!el) return false;
  const clientId = await googleClientId();
  if (!clientId || !el.isConnected) return false;
  let gsi;
  try {
    gsi = await loadGsi();
  } catch {
    return false;
  }
  if (!el.isConnected) return false;
  gsi.initialize({
    client_id: clientId,
    callback: (resp) => { if (resp?.credential) onCredential?.(resp.credential); },
    ux_mode: "popup",
    auto_select: false,
    cancel_on_tap_outside: true,
    itp_support: true,
    use_fedcm_for_button: true,
  });
  gsi.renderButton(el, {
    type: "standard",
    theme: dark ? "filled_black" : "outline",
    size: "large",
    shape: "pill",
    text: "continue_with",
    logo_alignment: "center",
    width: Math.min(400, Math.max(200, Math.round(el.getBoundingClientRect().width || 320))),
    locale: lang === "es" ? "es-419" : "en",
  });
  return true;
}
