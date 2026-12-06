// api/auth.js — login, sign-up and password change. The only endpoint that sees plain passwords.
//
// POST { op: "login",  username, password }            -> { ok, token, mustChange }
// POST { op: "signup", username, password, invite }     -> { ok, token }
// POST { op: "change", username, password, newPassword }-> { ok, token }
// POST { op: "whoami" } with x-snapcal-token            -> { ok, username, email }
// POST { op: "setEmail", username, password, email }    -> { ok, email }   "" removes it; the first
//                                                        email needs only the session (the app asks
//                                                        everyone without one), changing it the password
// POST { op: "memberEmail", username, password, email } with the owner's session -> { ok, email }
//                                                        the owner adds a recovery email for someone
//                                                        who has none (never replaces one)
// POST { op: "forgot", identifier, lang }                -> { ok }          same answer either way
// POST { op: "reset", token, newPassword }               -> { ok, token, username }
// POST { op: "consent" }                 with session     -> { ok }   agrees to POLICY_VERSION
// POST { op: "export" }                  with session     -> { ok, data }  everything stored
// POST { op: "deleteAccount", password } with session     -> { ok }   removes it all
// POST { op: "google", credential, invite?, username?, consent? } -> { ok, token, username }
//                                                        "Continue with Google": the account linked
//                                                        to that Google account, or whose recovery
//                                                        email it is; a new one only with an invite
//                                                        ({ errorType: "needsUsername" } asks for a name)
// GET  ?op=config                                        -> { ok, googleClientId } (public)
//
// Sign-up needs a single-use invite link (api/invites.js), because the app sits on a public URL:
// without one anyone who found the address could create an account. Only the admin makes links.
//
// There is also a hard cap on how many accounts can exist (MAX_USERS, default 25 — see api/_members.js). The invite code
// can leak — someone forwards it, it is overheard — and the cap means that even then nobody new
// can get in. Raise it by setting MAX_USERS in Vercel; deleting an account frees a slot.

import {
  USERNAME_RE, normalizeUsername, hashPassword, verifyPassword,
  createSession, readSession, readSessionDetail, sessionStamp, LEGACY_SESSIONS_UNTIL, passwordProblem, passwordMessage, checkPassword,
} from "./_accounts.js";
import { maxUsers as memberCap, isAdmin, ADMIN } from "./_members.js";
import { inviteProblem, inviteGroup } from "./invites.js";
import { addMembership } from "./_groups.js";
import { clientIp, isLocked, recordFailure, tooMany, useAllowance, ERROR_REPORTS_PER_HOUR } from "./_limits.js";
import { mailConfigured, sendMail, appUrl } from "./_mail.js";
import { POLICY_VERSION } from "./_policy.js";
import { exportAccount, deleteAccount } from "./_account-data.js";
import { verifiedUser, forgetAccount } from "./_auth.js";
import { audit } from "./_audit.js";
import crypto from "node:crypto";
import { googleClientId, verifyGoogleToken, usernameFromEmail } from "./_google.js";

const EMAIL_RE = /^[^\s@"<>()]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const RESET_MINUTES = 30;
const RESETS_PER_WINDOW = 3; // per account, per 15 minutes
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

function restBase() {
  return (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
}

function restHeaders(extra = {}) {
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "").trim();
  const headers = { apikey: key, "Content-Type": "application/json", ...extra };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  return headers;
}

const maxUsers = memberCap;

/** Number of accounts that exist. Uses PostgREST's exact count so no rows are transferred. */
async function countUsers() {
  const res = await fetch(`${restBase()}/rest/v1/snapcal_users?select=username`, {
    headers: restHeaders({ Prefer: "count=exact", Range: "0-0" }),
  });
  if (!res.ok) throw new Error(`Supabase count failed (${res.status})`);
  const range = res.headers.get("content-range") || "";
  const total = Number(range.split("/")[1]);
  return Number.isFinite(total) ? total : 0;
}

async function getUser(username) {
  const params = new URLSearchParams({ select: "*", username: `eq.${username}`, limit: "1" });
  const res = await fetch(`${restBase()}/rest/v1/snapcal_users?${params}`, { headers: restHeaders() });
  if (!res.ok) throw new Error(`Supabase read failed (${res.status})`);
  const rows = await res.json();
  return rows[0] ?? null;
}

async function writeUser(row, { update = false } = {}) {
  const url = update
    ? `${restBase()}/rest/v1/snapcal_users?username=eq.${encodeURIComponent(row.username)}`
    : `${restBase()}/rest/v1/snapcal_users`;
  const res = await fetch(url, {
    method: update ? "PATCH" : "POST",
    // A new account is a plain insert: if the name was taken a moment ago the database refuses
    // it (409) instead of overwriting that person's password, as the old upsert would have.
    headers: restHeaders(),
    body: JSON.stringify(update ? row : [row]),
  });
  if (res.status === 409) {
    const err = new Error("taken");
    err.code = "taken";
    throw err;
  }
  if (!res.ok) throw new Error(`Supabase write failed (${res.status})`);
}

const fail = (res, code, message, status = 200) =>
  res.status(status).json({ ok: false, errorType: code, message });

/**
 * Which deployment is live, so open apps can notice a new one and reload themselves
 * (js/updater.js). GET /api/auth?op=version, no sign-in needed, never cached.
 */
export function liveVersion() {
  return (process.env.VERCEL_DEPLOYMENT_ID || process.env.VERCEL_GIT_COMMIT_SHA || "").trim() || null;
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    const op = req.query?.op ?? new URL(req.url ?? "/", "http://localhost").searchParams.get("op");
    if (op === "config") {
      res.setHeader?.("Cache-Control", "no-store");
      return res.status(200).json({ ok: true, googleClientId: googleClientId() || null });
    }
    if (op === "version") {
      res.setHeader?.("Cache-Control", "no-store");
      return res.status(200).json({ ok: true, version: liveVersion() });
    }
  }
  if (req.method !== "POST") return fail(res, "other", "Method not allowed", 405);
  if (!restBase()) return fail(res, "unconfigured", "Accounts need Supabase configured.");

  let body;
  try {
    body = typeof req.body === "object" && req.body ? req.body : JSON.parse(req.body || "{}");
  } catch {
    return fail(res, "other", "Bad request.", 400);
  }
  const op = String(body.op ?? "login");

  // The phone's app failed to open (js/boot-guard.js): keep the error text for diagnosis.
  // Signed-in sessions only (checked without the database), short text, never an error reply.
  if (op === "clientError") {
    // A phone that never got to sign in (or opened the link in a fresh browser) still needs
    // its failure heard; those rows are kept under "anon".
    const username = readSession(req.headers["x-snapcal-token"]) || "anon";
    // anyone can reach this (a phone that failed before signing in), so it's capped per person
    // and per address: a script can't fill the database with reports
    const reporter = username === "anon" ? `errors:ip:${clientIp(req)}` : `errors:${username}`;
    if (!(await useAllowance(reporter, ERROR_REPORTS_PER_HOUR, 60))) return res.status(200).json({ ok: true });
    const message = String(body.message ?? "").slice(0, 2000);
    const ua = String(req.headers["user-agent"] ?? "").slice(0, 300);
    if (message) {
      try {
        await fetch(`${restBase()}/rest/v1/snapcal_client_errors`, {
          method: "POST",
          headers: restHeaders({ Prefer: "return=minimal" }),
          body: JSON.stringify([{ owner: username, message, ua }]),
        });
      } catch { /* diagnostics only */ }
    }
    return res.status(200).json({ ok: true });
  }

  // Admin only: the latest problems phones reported (start-up failures, GIFs that wouldn't load,
  // the Home GIF the owner picked), so they can be read in the app instead of the database.
  if (op === "clientErrors") {
    const username = await verifiedUser(req);
    if (!isAdmin(username)) return fail(res, "forbidden", "Only the owner can see this.");
    const params = new URLSearchParams({ select: "owner,at,message,ua", order: "at.desc", limit: "60" });
    const r = await fetch(`${restBase()}/rest/v1/snapcal_client_errors?${params}`, { headers: restHeaders() });
    const rows = r.ok ? await r.json() : [];
    return res.status(200).json({ ok: true, rows });
  }

  // Admin only: meals stored at 0 kcal in the last 60 days, with what kind they were, so a
  // "my meals went to zero" report can be traced without the database console.
  if (op === "zeroMeals") {
    const username = await verifiedUser(req);
    if (!isAdmin(username)) return fail(res, "forbidden", "Only the owner can see this.");
    const since = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    const params = new URLSearchParams({
      select: "owner,day,name,source,updated_at,mode:data->>analysisMode,pending:data->>isPending,failed:data->>analysisFailed,base:data->base->>calories,items:data->analysisItems",
      calories: "eq.0", deleted: "is.false", day: `gte.${since}`, order: "updated_at.desc", limit: "40",
    });
    const r = await fetch(`${restBase()}/rest/v1/snapcal_food_entries?${params}`, { headers: restHeaders() });
    const rows = r.ok ? await r.json() : [];
    return res.status(200).json({ ok: true, rows: rows.map((x) => ({
      owner: x.owner, day: x.day, name: x.name, source: x.source, mode: x.mode, pending: x.pending === "true", failed: x.failed === "true",
      baseKcal: Number(x.base) || 0, itemsKcal: Array.isArray(x.items) ? Math.round(x.items.reduce((a, i) => a + (Number(i?.calories) || 0), 0)) : null, updatedAt: x.updated_at,
    })) });
  }

  // The Home "What should I eat?" GIF: the owner's latest pick becomes everyone's default.
  if (op === "homeGif") {
    const params = new URLSearchParams({ select: "message", owner: `eq.${ADMIN}`, message: "like.Home GIF picked:*", order: "at.desc", limit: "1" });
    try {
      const r = await fetch(`${restBase()}/rest/v1/snapcal_client_errors?${params}`, { headers: restHeaders() });
      const [row] = r.ok ? await r.json() : [];
      const m = /Home GIF picked: ([A-Za-z0-9]{5,40}) \((\d+)x(\d+)\)/.exec(row?.message ?? "");
      res.setHeader("Cache-Control", "public, max-age=600, s-maxage=600");
      return res.status(200).json({ ok: true, gif: m ? { id: m[1], w: Number(m[2]), h: Number(m[3]) } : null });
    } catch {
      return res.status(200).json({ ok: true, gif: null });
    }
  }

  if (op === "whoami") {
    const token = String(req.headers["x-snapcal-token"] ?? "").trim();
    const username = readSession(token);
    if (!username) return fail(res, "unauthorized", "Not signed in");

    // The session is signed and unexpired, but the account may no longer exist — renamed or
    // removed. Without this check the phone keeps working under a name nobody owns: it belongs
    // to no group, so the person sees only themselves, and anything it syncs lands in limbo.
    try {
      const still = await getUser(username);
      if (!still) return fail(res, "unauthorized", "That account no longer exists. Sign in again.");
      // signed, but made before the password was last changed (or an old unstamped one past its date)
      const detail = readSessionDetail(token);
      const current = detail.stamp === null ? Date.now() < LEGACY_SESSIONS_UNTIL : detail.stamp === sessionStamp(still.salt);
      if (!current) return fail(res, "unauthorized", "Your password was changed. Sign in again.");
      // a session from before password stamps is swapped for a stamped one (the phone keeps it)
      const upgraded = token.split(".").length === 3 ? { token: createSession(username, undefined, { salt: still.salt }) } : {};
      return res.status(200).json({ ok: true, username, ...upgraded, email: still.email ?? null, mailOn: mailConfigured(), needsConsent: still.consent_version !== POLICY_VERSION, policyVersion: POLICY_VERSION });
    } catch {
      return res.status(200).json({ ok: true, username }); // database hiccup: don't sign anyone out
    }
  }

  if (op === "forgot") return forgot(req, res, body);
  if (op === "memberEmail") return memberEmail(req, res, body);
  if (op === "consent" || op === "export" || op === "deleteAccount") return accountOp(req, res, body, op);
  if (op === "reset") return resetPassword(req, res, body);
  if (op === "google") return googleSignIn(req, res, body);

  const username = normalizeUsername(body.username);
  const password = String(body.password ?? "");

  if (!USERNAME_RE.test(username)) {
    return fail(res, "badUsername", "Usernames are 2-40 characters: letters, numbers, - and _.");
  }

  try {
    if (op === "signup") {
      // Only single-use invite links let someone in. (The old shared INVITE_CODE could be
      // forwarded and reused, so it no longer works.)
      const invite = String(body.invite ?? "").trim();
      const viaShared = false;
      const linkProblem = await inviteProblem(invite);
      if (!viaShared && linkProblem) {
        return inviteFail(res, linkProblem);
      }
      const problem = passwordProblem(password, username);
      if (problem) return fail(res, problem, passwordMessage(problem));
      // Health data (meals, weight, photos) needs explicit agreement before any is collected.
      if (body.consent !== true) return fail(res, "consent", "Please agree to the privacy policy to create an account.");
      if (await getUser(username)) return fail(res, "taken", "That username is already taken.");

      const limit = maxUsers();
      if ((await countUsers()) >= limit) {
        return fail(res, "full", `This app is set up for ${limit} people and all ${limit} places are taken.`);
      }

      if (!viaShared && !(await claimInvite(invite, username))) {
        return fail(res, "inviteUsed", "That invite link has already been used.");
      }
      const { salt, hash } = hashPassword(password);
      const now = new Date().toISOString();
      await writeUser({ username, salt, password_hash: hash, must_change: false, created_at: now, consent_version: POLICY_VERSION, consent_at: now });
      if (!viaShared) {
        const groupId = await inviteGroup(invite);
        if (groupId) await addMembership(groupId, username);
      }
      audit("signup", { user: username, ip: clientIp(req) });
      return res.status(200).json({ ok: true, token: createSession(username, undefined, { salt }) });
    }

    // Password guesses (login, or a change authorised by the current password) are braked per
    // account and per address, so neither one name nor one machine can keep trying.
    const guessKeys = [`user:${username}`, `ip:${clientIp(req)}`];
    if (await isLocked(guessKeys)) {
      audit("locked", { op, user: username, ip: clientIp(req) });
      return tooMany(res);
    }
    const sessionUser = op === "setEmail" ? await verifiedUser(req) : null;

    const user = await getUser(username);

    if (op === "setEmail") {
      const email = String(body.email ?? "").trim().toLowerCase();
      // Changing or removing an email needs both the session and the current password: otherwise
      // anyone holding an unlocked phone could point recovery at their own inbox and take the
      // account later. Adding the first one needs only the session: the app asks everyone who has
      // none (js/ui/login.js), and many of them are signed in precisely because they no longer
      // remember the password. Then the write only applies while the email is still empty.
      const first = Boolean(user) && !user.email && email !== "";
      const authorised = (first || checkPassword(password, user)) && Boolean(user) && sessionUser === username;
      if (!authorised) {
        await recordFailure(guessKeys);
        audit("setEmail.fail", { user: username, ip: clientIp(req) });
        return fail(res, "unauthorized", "Wrong password.");
      }
      if (email !== "" && (email.length > 254 || !EMAIL_RE.test(email))) return fail(res, "badEmail", "That email address doesn't look right.");
      const r = await fetch(`${restBase()}/rest/v1/snapcal_users?username=eq.${encodeURIComponent(username)}${first ? "&email=is.null" : ""}`, {
        method: "PATCH",
        headers: restHeaders(first ? { Prefer: "return=representation" } : {}),
        body: JSON.stringify({ email: email || null }),
      });
      if (r.status === 409) return fail(res, "emailTaken", "That email is already used by another account.");
      if (!r.ok) throw new Error(`Supabase email update failed (${r.status})`);
      // set a moment ago from another phone: from now on it's a change, which needs the password
      if (first && !((await r.json().catch(() => [])).length > 0)) return fail(res, "unauthorized", "Wrong password.");
      audit(email ? "email.set" : "email.removed", { user: username, ip: clientIp(req), ...(first ? { first: true } : {}) });
      return res.status(200).json({ ok: true, email: email || null });
    }

    if (op === "change") {
      // Always the current password: a session alone (an unlocked or stolen phone) must not be
      // enough to take the account over.
      const authorised = checkPassword(password, user);
      if (!authorised) {
        await recordFailure(guessKeys);
        audit("password.change.fail", { user: username, ip: clientIp(req) });
        return fail(res, "unauthorized", "Wrong password.");
      }

      const problem = passwordProblem(body.newPassword, username);
      if (problem) return fail(res, problem, passwordMessage(problem));

      const { salt, hash } = hashPassword(String(body.newPassword));
      await writeUser({ username, salt, password_hash: hash, must_change: false }, { update: true });
      forgetAccount(username); // every other session (signed with the old password) stops now
      audit("password.change", { user: username, ip: clientIp(req) });
      return res.status(200).json({ ok: true, token: createSession(username, undefined, { salt }) });
    }

    // login — the same reply for "no such user" and "wrong password", so the form can't be used
    // to find out who has an account.
    if (!checkPassword(password, user)) {
      await recordFailure(guessKeys);
      audit("login.fail", { user: username, known: Boolean(user), ip: clientIp(req) });
      return fail(res, "badLogin", "Wrong username or password.");
    }
    audit("login", { user: username, ip: clientIp(req) });
    return res.status(200).json({ ok: true, token: createSession(username, undefined, { salt: user.salt }), mustChange: user.must_change === true });
  } catch (err) {
    if (err?.code === "taken") return fail(res, "taken", "That username is already taken.");
    console.error("auth:", err);
    return fail(res, "other", "Something went wrong. Try again.");
  }
}

/** The reply for an invite link that can't be used. */
function inviteFail(res, problem) {
  const why = {
    used: "That invite link has already been used.",
    expired: "That invite link has expired. Ask for a new one.",
    revoked: "That invite link was cancelled.",
  }[problem] ?? "That invite code isn't right.";
  return fail(res, problem === "unknown" ? "badInvite" : `invite${problem[0].toUpperCase()}${problem.slice(1)}`, why);
}

/**
 * Claims an invite link for `username` BEFORE the account is created, in one conditional update:
 * if two people open the same link at once, only one update matches "still unused".
 */
async function claimInvite(invite, username) {
  const claim = await fetch(`${restBase()}/rest/v1/snapcal_invites?code=eq.${encodeURIComponent(invite)}&used_by=is.null&revoked=eq.false`, {
    method: "PATCH",
    headers: restHeaders({ Prefer: "return=representation" }),
    body: JSON.stringify({ used_by: username, used_at: new Date().toISOString() }),
  });
  const claimed = claim.ok ? await claim.json().catch(() => []) : [];
  return Array.isArray(claimed) && claimed.length > 0;
}

async function findUserBy(field, value) {
  const params = new URLSearchParams({ select: "*", [field]: `eq.${value}`, limit: "1" });
  const res = await fetch(`${restBase()}/rest/v1/snapcal_users?${params}`, { headers: restHeaders() });
  if (!res.ok) throw new Error(`Supabase read failed (${res.status})`);
  return (await res.json())[0] ?? null;
}

/**
 * "Continue with Google". Google vouches for the email; the account is the one already linked to
 * that Google account, or else the one whose recovery email it is (the same trust a reset link
 * has: whoever reads that inbox can already reset the password). Linking is remembered by
 * Google's permanent ID. Nobody new gets in without an invite link, exactly as with a password.
 */
async function googleSignIn(req, res, body) {
  const clientId = googleClientId();
  if (!clientId) return fail(res, "googleOff", "Google sign-in isn't set up yet.");
  const ipKey = [`ip:${clientIp(req)}`];
  if (await isLocked(ipKey)) return tooMany(res);

  let who;
  try {
    who = await verifyGoogleToken(body.credential, { clientId });
  } catch (err) {
    console.error("google:", err);
    return fail(res, "network", "Couldn't reach Google. Try again.");
  }
  if (!who) {
    await recordFailure(ipKey);
    audit("google.fail", { ip: clientIp(req) });
    return fail(res, "badGoogle", "Google sign-in didn't work. Try again.");
  }

  try {
    const linked = await findUserBy("google_sub", who.sub);
    const user = linked ?? await findUserBy("email", who.email);
    if (user) {
      // the email belongs to this account, but a different Google account was linked to it
      if (user.google_sub && user.google_sub !== who.sub) {
        audit("google.mismatch", { user: user.username, ip: clientIp(req) });
        return fail(res, "badGoogle", "This account is linked to a different Google account.");
      }
      if (!user.google_sub) {
        await fetch(`${restBase()}/rest/v1/snapcal_users?username=eq.${encodeURIComponent(user.username)}&google_sub=is.null`, {
          method: "PATCH", headers: restHeaders(), body: JSON.stringify({ google_sub: who.sub }),
        });
      }
      audit("login.google", { user: user.username, ip: clientIp(req), ...(linked ? {} : { linked: true }) });
      return res.status(200).json({ ok: true, token: createSession(user.username, undefined, { salt: user.salt }), username: user.username, mustChange: false });
    }

    // no account for this Google account: only an invite link creates one
    const invite = String(body.invite ?? "").trim();
    if (!invite) {
      return res.status(200).json({ ok: false, errorType: "noAccount", email: who.email, message: `No Boca0 account uses ${who.email}. Sign in with your username and add this email in Profile, or ask for an invite.` });
    }
    const linkProblem = await inviteProblem(invite);
    if (linkProblem) return inviteFail(res, linkProblem);

    const username = normalizeUsername(body.username);
    if (!body.username) {
      return res.status(200).json({ ok: false, errorType: "needsUsername", email: who.email, suggestion: usernameFromEmail(who.email) });
    }
    if (!USERNAME_RE.test(username)) return fail(res, "badUsername", "Usernames are 2-40 characters: letters, numbers, - and _.");
    if (body.consent !== true) return fail(res, "consent", "Please agree to the privacy policy to create an account.");
    if (await getUser(username)) return fail(res, "taken", "That username is already taken.");
    const limit = maxUsers();
    if ((await countUsers()) >= limit) return fail(res, "full", `This app is set up for ${limit} people and all ${limit} places are taken.`);
    if (!(await claimInvite(invite, username))) return fail(res, "inviteUsed", "That invite link has already been used.");

    // no password of their own yet: a random one nobody knows ("Forgot password?" sets one)
    const { salt, hash } = hashPassword(crypto.randomBytes(24).toString("base64url"));
    const now = new Date().toISOString();
    await writeUser({ username, salt, password_hash: hash, must_change: false, created_at: now, consent_version: POLICY_VERSION, consent_at: now, email: who.email, google_sub: who.sub });
    const groupId = await inviteGroup(invite);
    if (groupId) await addMembership(groupId, username);
    audit("signup.google", { user: username, ip: clientIp(req) });
    return res.status(200).json({ ok: true, token: createSession(username, undefined, { salt }), username, created: true, name: who.name || null });
  } catch (err) {
    if (err?.code === "taken") return fail(res, "taken", "That username is already taken.");
    console.error("google:", err);
    return fail(res, "other", "Something went wrong. Try again.");
  }
}

/**
 * "Forgot password?": emails a single-use reset link if the account has an address on file.
 * The reply is identical whether or not the account or email exists, so the form can't be used
 * to find out who uses the app. Only the link's SHA-256 is stored.
 */
async function forgot(req, res, body) {
  if (!mailConfigured() || !appUrl()) return fail(res, "mailOff", "Email recovery isn't set up yet. Ask whoever runs the app to reset your password.");
  const sent = { ok: true };
  const id = String(body.identifier ?? "").trim().toLowerCase().slice(0, 254);
  if (!id) return fail(res, "empty", "Enter your username or email.");
  const ipKey = `ip:${clientIp(req)}`;
  if (await isLocked([`reset-${ipKey}`])) return tooMany(res);
  await recordFailure([`reset-${ipKey}`]); // every request counts toward the address's limit

  try {
    const field = id.includes("@") ? "email" : "username";
    const params = new URLSearchParams({ select: "username,email", [field]: `eq.${id}`, limit: "1" });
    const r = await fetch(`${restBase()}/rest/v1/snapcal_users?${params}`, { headers: restHeaders() });
    const user = r.ok ? (await r.json())[0] : null;
    if (!user?.email) return res.status(200).json(sent);
    if (await isLocked([`reset:${user.username}`], RESETS_PER_WINDOW)) return res.status(200).json(sent);
    await recordFailure([`reset:${user.username}`]);

    const token = crypto.randomBytes(32).toString("base64url");
    const expires = new Date(Date.now() + RESET_MINUTES * 60000).toISOString();
    const ins = await fetch(`${restBase()}/rest/v1/snapcal_password_resets`, {
      method: "POST",
      headers: restHeaders({ Prefer: "return=minimal" }),
      body: JSON.stringify([{ token_hash: sha256(token), username: user.username, expires_at: expires }]),
    });
    if (!ins.ok) throw new Error(`reset insert failed (${ins.status})`);

    const link = `${appUrl()}/?reset=${token}`;
    const es = body.lang === "es";
    const subject = es ? "Restablece tu contraseña de Boca0" : "Reset your Boca0 password";
    const lines = es
      ? [`Hola ${user.username},`, "Alguien (ojalá tú) pidió restablecer tu contraseña de Boca0.", `Ábrelo aquí en los próximos ${RESET_MINUTES} minutos:`, link, "Si no fuiste tú, ignora este correo: tu contraseña no cambia."]
      : [`Hi ${user.username},`, "Someone (hopefully you) asked to reset your Boca0 password.", `Open this within ${RESET_MINUTES} minutes:`, link, "If it wasn't you, ignore this email — your password stays the same."];
    const html = `<div style="font-family:-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.5;color:#1c1c1e">
      <p>${lines[0]}</p><p>${lines[1]}</p>
      <p><a href="${link}" style="display:inline-block;background:#1c1c1e;color:#fff;text-decoration:none;padding:12px 20px;border-radius:12px;font-weight:600">${es ? "Elegir nueva contraseña" : "Choose a new password"}</a></p>
      <p style="color:#8e8e93;font-size:13px">${lines[2]}<br>${lines[4]}</p></div>`;
    await sendMail({ to: user.email, subject, text: lines.join("\n\n"), html });
    audit("password.reset.requested", { user: user.username, ip: clientIp(req) });
  } catch (err) {
    console.error("forgot:", err);
  }
  return res.status(200).json(sent);
}

/**
 * The owner adds a recovery email for someone who never set one (most people signed up before
 * emails were asked for), so they can get back in with "Forgot password?" on their own: the link
 * goes to their inbox and they choose the password. Needs the owner's session and the owner's
 * password, like setEmail, so an unlocked phone can't be used to point accounts at another inbox.
 * An email someone set themselves is never replaced: only they can change it.
 */
async function memberEmail(req, res, body) {
  const me = await verifiedUser(req);
  if (!me || !isAdmin(me)) return fail(res, "forbidden", "Only the app's owner can do that.");
  const keys = [`user:${me}`, `ip:${clientIp(req)}`];
  try {
    if (await isLocked(keys)) return tooMany(res);
    const owner = await getUser(me);
    if (!checkPassword(String(body.password ?? ""), owner)) {
      await recordFailure(keys);
      audit("admin.memberEmail.fail", { by: me, ip: clientIp(req) });
      return fail(res, "unauthorized", "Wrong password.");
    }
    const username = normalizeUsername(body.username);
    const email = String(body.email ?? "").trim().toLowerCase();
    if (email.length > 254 || !EMAIL_RE.test(email)) return fail(res, "badEmail", "That email address doesn't look right.");
    const member = USERNAME_RE.test(username) ? await getUser(username) : null;
    if (!member) return fail(res, "other", "No such account.");
    if (member.email) return fail(res, "hasEmail", "They already have a recovery email. Only they can change it.");
    // only while it's still empty, so two at once (or them adding their own meanwhile) can't clash
    const r = await fetch(`${restBase()}/rest/v1/snapcal_users?username=eq.${encodeURIComponent(username)}&email=is.null`, {
      method: "PATCH",
      headers: restHeaders({ Prefer: "return=representation" }),
      body: JSON.stringify({ email }),
    });
    if (r.status === 409) return fail(res, "emailTaken", "That email is already used by another account.");
    if (!r.ok) throw new Error(`Supabase email update failed (${r.status})`);
    const rows = await r.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) return fail(res, "hasEmail", "They already have a recovery email. Only they can change it.");
    audit("admin.memberEmail", { by: me, user: username, ip: clientIp(req) });
    return res.status(200).json({ ok: true, email, mailOn: mailConfigured() });
  } catch (err) {
    console.error("memberEmail:", err);
    return fail(res, "other", "Something went wrong. Try again.");
  }
}

/** Sets a new password from a reset link, then signs the person in. */
async function resetPassword(req, res, body) {
  const token = String(body.token ?? "");
  const ipKey = [`ip:${clientIp(req)}`];
  if (await isLocked(ipKey)) return tooMany(res);
  const problem = passwordProblem(body.newPassword);
  if (problem) return fail(res, problem, passwordMessage(problem));
  const bad = async () => {
    await recordFailure(ipKey);
    audit("password.reset.fail", { ip: clientIp(req) });
    return fail(res, "badReset", "That reset link has expired or was already used. Ask for a new one.");
  };
  if (!/^[A-Za-z0-9_-]{40,50}$/.test(token)) return bad();

  try {
    // Claim the link in one conditional update, so it can only ever be used once.
    const now = new Date().toISOString();
    const claim = await fetch(`${restBase()}/rest/v1/snapcal_password_resets?token_hash=eq.${sha256(token)}&used_at=is.null&expires_at=gt.${encodeURIComponent(now)}`, {
      method: "PATCH",
      headers: restHeaders({ Prefer: "return=representation" }),
      body: JSON.stringify({ used_at: now }),
    });
    const rows = claim.ok ? await claim.json() : [];
    const username = rows[0]?.username;
    if (!username) return bad();

    const { salt, hash } = hashPassword(String(body.newPassword));
    await writeUser({ username, salt, password_hash: hash, must_change: false }, { update: true });
    // any other links still out there for this account stop working too
    await fetch(`${restBase()}/rest/v1/snapcal_password_resets?username=eq.${encodeURIComponent(username)}&used_at=is.null`, {
      method: "PATCH", headers: restHeaders(), body: JSON.stringify({ used_at: now }),
    });
    forgetAccount(username); // sessions made with the old password stop working
    audit("password.reset", { user: username, ip: clientIp(req) });
    return res.status(200).json({ ok: true, token: createSession(username, undefined, { salt }), username });
  } catch (err) {
    console.error("reset:", err);
    return fail(res, "other", "Something went wrong. Try again.");
  }
}

/** Consent, data export and account deletion — all for the signed-in person only. */
async function accountOp(req, res, body, op) {
  const username = await verifiedUser(req);
  if (!username) return fail(res, "unauthorized", "Not signed in", 401);
  try {
    if (op === "consent") {
      const now = new Date().toISOString();
      await writeUser({ username, consent_version: POLICY_VERSION, consent_at: now }, { update: true });
      return res.status(200).json({ ok: true, policyVersion: POLICY_VERSION });
    }
    if (op === "export") {
      res.setHeader?.("Cache-Control", "no-store");
      return res.status(200).json({ ok: true, data: await exportAccount(username) });
    }
    // deleteAccount: the password again, so a borrowed unlocked phone can't erase someone
    const keys = [`user:${username}`, `ip:${clientIp(req)}`];
    if (await isLocked(keys)) return tooMany(res);
    const user = await getUser(username);
    if (!checkPassword(String(body.password ?? ""), user)) {
      await recordFailure(keys);
      audit("account.delete.fail", { user: username, ip: clientIp(req) });
      return fail(res, "unauthorized", "Wrong password.");
    }
    await deleteAccount(username);
    audit("account.delete", { user: username, ip: clientIp(req) });
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error(`${op}:`, err);
    return fail(res, "other", "Something went wrong. Try again.");
  }
}
