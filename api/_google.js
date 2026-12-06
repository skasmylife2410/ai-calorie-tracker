// api/_google.js — "Continue with Google": checks the ID token Google's button hands the app.
//
// The phone gets a signed JWT from Google (Google Identity Services, js/ui/google-login.js) and
// sends it here. It is only trusted when Google's own key signed it (RS256, keys fetched from
// Google and cached), it was made for THIS app (aud = GOOGLE_CLIENT_ID), by Google (iss), it
// hasn't expired, and Google says the email is verified. No library: node's crypto reads the
// keys straight from Google's JWK set.

import crypto from "node:crypto";

const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const KEYS_TTL_MS = 6 * 3600 * 1000;
const SKEW_S = 60; // phones' clocks drift

let keyCache = { at: 0, keys: null };
export function resetGoogleKeys() { keyCache = { at: 0, keys: null }; }

/** The app's Google OAuth client ID (public: it's in the page), or "" when Google sign-in is off. */
export function googleClientId(env = process.env) {
  return String(env.GOOGLE_CLIENT_ID || "").trim();
}

async function googleKeys({ fetchImpl = fetch, now = Date.now() } = {}) {
  if (keyCache.keys && now - keyCache.at < KEYS_TTL_MS) return keyCache.keys;
  const res = await fetchImpl(CERTS_URL);
  if (!res.ok) throw new Error(`Google keys ${res.status}`);
  const body = await res.json();
  const keys = new Map((body.keys ?? []).filter((k) => k.kty === "RSA" && k.kid).map((k) => [k.kid, k]));
  keyCache = { at: now, keys };
  return keys;
}

const b64json = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

/**
 * The verified identity in a Google ID token: { sub, email, name } — or null when it isn't one
 * this app should accept (forged, expired, for another app, unverified email, malformed).
 */
export async function verifyGoogleToken(credential, { clientId = googleClientId(), fetchImpl = fetch, now = Date.now() } = {}) {
  if (!clientId || typeof credential !== "string" || credential.length > 4096) return null;
  const parts = credential.split(".");
  if (parts.length !== 3) return null;
  let header, payload;
  try {
    header = b64json(parts[0]);
    payload = b64json(parts[1]);
  } catch {
    return null;
  }
  if (header?.alg !== "RS256" || typeof header.kid !== "string") return null;

  let keys = await googleKeys({ fetchImpl, now });
  let jwk = keys.get(header.kid);
  if (!jwk) { // Google rotated its keys since they were cached
    resetGoogleKeys();
    keys = await googleKeys({ fetchImpl, now });
    jwk = keys.get(header.kid);
  }
  if (!jwk) return null;

  const ok = crypto.verify(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    crypto.createPublicKey({ key: jwk, format: "jwk" }),
    Buffer.from(parts[2], "base64url"),
  );
  if (!ok) return null;

  const t = Math.floor(now / 1000);
  if (!ISSUERS.has(payload.iss)) return null;
  if (payload.aud !== clientId) return null;
  if (!(Number(payload.exp) > t - SKEW_S)) return null;
  if (Number(payload.iat) > t + SKEW_S) return null;
  if (payload.email_verified !== true && payload.email_verified !== "true") return null;
  const email = String(payload.email ?? "").trim().toLowerCase();
  const sub = String(payload.sub ?? "");
  if (!email || !/^\d{1,40}$/.test(sub)) return null;
  return { sub, email, name: String(payload.name ?? "").trim().slice(0, 40) };
}

/** A username to suggest from a Google email: "lina.hernandez@gmail.com" -> "linahernandez". */
export function usernameFromEmail(email) {
  const base = String(email).split("@")[0].toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9_-]/g, "");
  return (base.length >= 2 ? base : `user${base}`).slice(0, 30);
}
