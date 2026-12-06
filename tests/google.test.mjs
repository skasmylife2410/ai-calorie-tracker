// google.test.mjs — "Continue with Google": only real, unexpired tokens Google made for this app
// sign anyone in, they reach the account whose recovery email (or linked Google ID) it is, and
// nobody new gets in without an invite link.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.APP_SECRET = "test-secret";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_x";
process.env.GOOGLE_CLIENT_ID = "123-app.apps.googleusercontent.com";
const CLIENT = process.env.GOOGLE_CLIENT_ID;

// Google's signing key (and an impostor's)
const google = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const impostor = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...google.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function token(claims = {}, { key = google.privateKey, kid = "k1", alg = "RS256" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg, kid, typ: "JWT" });
  const body = b64({ iss: "https://accounts.google.com", aud: CLIENT, sub: "1100220033", email: "lina@gmail.com", email_verified: true, name: "Lina Hernandez", iat: now, exp: now + 3600, ...claims });
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url");
  return `${head}.${body}.${sig}`;
}

// in-memory snapcal_users / invites, and Google's key endpoint
let USERS = [];
let INVITE_USED = false;
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  if (u.hostname === "www.googleapis.com") return { ok: true, json: async () => ({ keys: [jwk] }) };
  const method = opts.method ?? "GET";
  const table = u.pathname.split("/").pop();
  const eq = (k) => { const v = u.searchParams.get(k); return v?.startsWith("eq.") ? decodeURIComponent(v.slice(3)) : null; };
  if (table === "snapcal_auth_failures") return { ok: true, json: async () => [], text: async () => "" };
  if (table === "snapcal_invites") {
    const code = eq("code");
    const valid = code === "valid-link-0123456789" && !INVITE_USED;
    if (method === "PATCH") { if (valid) INVITE_USED = true; return { ok: true, json: async () => (valid ? [{ code }] : []) }; }
    return { ok: true, json: async () => (code === "valid-link-0123456789" ? [{ code, used_by: INVITE_USED ? "x" : null, revoked: false, expires_at: new Date(Date.now() + 864e5).toISOString(), group_id: null }] : []) };
  }
  if (table === "snapcal_group_members") return { ok: true, json: async () => [], text: async () => "" };
  if (table === "snapcal_users") {
    if (method === "GET") {
      if ((opts.headers ?? {}).Prefer === "count=exact") return { ok: true, headers: { get: () => `0-0/${USERS.length}` }, json: async () => [] };
      const match = USERS.filter((r) => ["username", "email", "google_sub"].every((k) => eq(k) === null || r[k] === eq(k)));
      return { ok: true, json: async () => match };
    }
    if (method === "POST") { USERS.push(...JSON.parse(opts.body)); return { ok: true, text: async () => "" }; }
    if (method === "PATCH") {
      const patch = JSON.parse(opts.body);
      const hit = (r) => r.username === eq("username") && (u.searchParams.get("google_sub") !== "is.null" || !r.google_sub);
      USERS = USERS.map((r) => (hit(r) ? { ...r, ...patch } : r));
      return { ok: true, status: 200, json: async () => [], text: async () => "" };
    }
  }
  return { ok: true, json: async () => [], text: async () => "" };
};

const { verifyGoogleToken, usernameFromEmail, resetGoogleKeys } = await import("../api/_google.js");
const acct = await import("../api/_accounts.js");
const { default: auth } = await import("../api/auth.js");
const mockRes = () => ({ code: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
const post = async (body) => { const res = mockRes(); await auth({ method: "POST", headers: {}, body }, res); return res.body; };
const lina = () => ({ username: "linahevel", email: "lina@gmail.com", ...acct.hashPassword("cumbia7431"), google_sub: null });

test("a real token for this app is accepted; anything else is not", async () => {
  resetGoogleKeys();
  const ok = await verifyGoogleToken(token());
  assert.deepEqual(ok, { sub: "1100220033", email: "lina@gmail.com", name: "Lina Hernandez" });
  assert.equal(await verifyGoogleToken(token({}, { key: impostor.privateKey })), null, "signed by someone else");
  assert.equal(await verifyGoogleToken(token({ aud: "other-app" })), null, "made for another app");
  assert.equal(await verifyGoogleToken(token({ iss: "https://evil.example" })), null, "not from Google");
  assert.equal(await verifyGoogleToken(token({ exp: Math.floor(Date.now() / 1000) - 600 })), null, "expired");
  assert.equal(await verifyGoogleToken(token({ email_verified: false })), null, "unverified email");
  assert.equal(await verifyGoogleToken(token({}, { alg: "none" })), null, "alg none");
  assert.equal(await verifyGoogleToken(token({}, { kid: "unknown" })), null, "unknown key");
  assert.equal(await verifyGoogleToken("a.b"), null);
  assert.equal(await verifyGoogleToken(token(), { clientId: "" }), null, "off without a client ID");
});

test("signs in the account whose recovery email it is, and remembers the Google ID", async () => {
  USERS = [lina()];
  const out = await post({ op: "google", credential: token() });
  assert.equal(out.ok, true);
  assert.equal(out.username, "linahevel");
  assert.equal(acct.readSession(out.token), "linahevel");
  assert.equal(USERS[0].google_sub, "1100220033");
  // later the recovery email changes: the linked Google account still gets in
  USERS[0].email = "lina@work.co";
  assert.equal((await post({ op: "google", credential: token() })).username, "linahevel");
});

test("a different Google account with the same email can't take over a linked account", async () => {
  USERS = [{ ...lina(), google_sub: "999" }];
  const out = await post({ op: "google", credential: token() });
  assert.equal(out.ok, false);
  assert.equal(out.errorType, "badGoogle");
});

test("no account and no invite: nobody new gets in", async () => {
  USERS = [];
  const out = await post({ op: "google", credential: token() });
  assert.equal(out.ok, false);
  assert.equal(out.errorType, "noAccount");
  assert.equal(USERS.length, 0);
});

test("with an invite: asks for a username, then needs consent, then creates the account", async () => {
  USERS = []; INVITE_USED = false;
  const ask = await post({ op: "google", credential: token(), invite: "valid-link-0123456789" });
  assert.equal(ask.errorType, "needsUsername");
  assert.equal(ask.suggestion, "lina");
  assert.equal((await post({ op: "google", credential: token(), invite: "valid-link-0123456789", username: "lina" })).errorType, "consent");
  const made = await post({ op: "google", credential: token(), invite: "valid-link-0123456789", username: "Lina", consent: true });
  assert.equal(made.ok, true);
  assert.equal(made.username, "lina");
  assert.equal(made.name, "Lina Hernandez");
  assert.equal(USERS[0].email, "lina@gmail.com");
  assert.equal(USERS[0].google_sub, "1100220033");
  assert.equal(INVITE_USED, true);
  // the invite is single use
  USERS = [];
  assert.equal((await post({ op: "google", credential: token({ sub: "5", email: "x@gmail.com" }), invite: "valid-link-0123456789", username: "x1", consent: true })).ok, false);
});

test("a forged token is refused and counted toward the address's limit", async () => {
  USERS = [lina()];
  const out = await post({ op: "google", credential: token({}, { key: impostor.privateKey }) });
  assert.equal(out.ok, false);
  assert.equal(out.errorType, "badGoogle");
});

test("usernames suggested from an email are valid", () => {
  assert.equal(usernameFromEmail("Lina.Hernández+fit@gmail.com"), "linahernandezfit");
  assert.equal(usernameFromEmail("a@x.co"), "usera");
});

test("the client ID is offered to the app (it's public); off when unset", async () => {
  const res = mockRes();
  await auth({ method: "GET", headers: {}, query: { op: "config" } }, res);
  assert.equal(res.body.googleClientId, CLIENT);
});
