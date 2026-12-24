// radio-spotify.js — hearing the group radio through your own Spotify instead of YouTube.
//
// The radio's queue is YouTube videos (api/_radio.js). A person who connects Spotify gets the
// same songs found in Spotify's catalogue and played in their own Spotify app, at the second
// the radio is on, so the music carries on with the phone locked. Limits, all Spotify's:
// the listener needs Spotify Premium; their Spotify email has to be on the app's list in
// Spotify's developer dashboard (5 people at most for an app like this); and Spotify has to
// be open on a device. A song Spotify doesn't have is silent for them.
//
// Sign-in is OAuth with PKCE, entirely on the phone: no secret, and the tokens stay in this
// browser. Nothing about anyone's Spotify account is sent to Boca0's server.

const AUTH = "https://accounts.spotify.com";
const API = "https://api.spotify.com/v1";
const SCOPES = "user-modify-playback-state user-read-playback-state";
const K = { tokens: "snapcal.spotify", pending: "snapcal.spotifyPending", matches: "snapcal.spotifyMatches" };
const MATCH_WINDOW_S = 25; // a Spotify track this close in length to the video is the same song

const read = (key) => { try { return JSON.parse(localStorage.getItem(key) || "null"); } catch { return null; } };
const write = (key, value) => { try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ } };

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomText = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export const spotifyConnected = () => Boolean(read(K.tokens)?.refresh);
export function disconnectSpotify() { write(K.tokens, null); }

/** Sends the person to Spotify to allow playback control; they come back to /?code=… (finishSpotifyLogin). */
export async function connectSpotify(clientId) {
  const verifier = randomText(48);
  const state = randomText(12);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const redirect = `${location.origin}/`;
  write(K.pending, { verifier, state, clientId, redirect, at: Date.now() });
  location.assign(`${AUTH}/authorize?${new URLSearchParams({ client_id: clientId, response_type: "code", redirect_uri: redirect, scope: SCOPES, state, code_challenge_method: "S256", code_challenge: challenge })}`);
}

function keep(out, clientId, old = null) {
  write(K.tokens, { access: out.access_token, refresh: out.refresh_token || old?.refresh, exp: Date.now() + (Number(out.expires_in) || 3600) * 1000, clientId });
}

/** True when `state` is the sign-in this phone started (so ?code= in the address is Spotify's). */
export function isSpotifyReturn(state) {
  const p = read(K.pending);
  return Boolean(p && state && p.state === state && Date.now() - p.at < 15 * 60 * 1000);
}

/** Back from Spotify: swaps the code for tokens. Resolves true when connected. */
export async function finishSpotifyLogin(code, state) {
  const p = read(K.pending);
  if (!isSpotifyReturn(state)) return false;
  write(K.pending, null);
  try {
    const res = await fetch(`${AUTH}/api/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: p.redirect, client_id: p.clientId, code_verifier: p.verifier }),
    });
    if (!res.ok) return false;
    keep(await res.json(), p.clientId);
    return true;
  } catch {
    return false;
  }
}

async function accessToken() {
  const t = read(K.tokens);
  if (!t?.refresh) return null;
  if (t.access && Date.now() < t.exp - 60000) return t.access;
  try {
    const res = await fetch(`${AUTH}/api/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh, client_id: t.clientId }),
    });
    if (res.status === 400 || res.status === 401) { disconnectSpotify(); return null; } // access was taken away
    if (!res.ok) return t.access ?? null;
    keep(await res.json(), t.clientId, t);
    return read(K.tokens).access;
  } catch {
    return t.access ?? null;
  }
}

async function call(path, options = {}) {
  const token = await accessToken();
  if (!token) return { status: 401 };
  try {
    const res = await fetch(`${API}${path}`, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.body ? { "Content-Type": "application/json" } : {}) } });
    let body = null;
    if (res.status !== 204) { try { body = await res.json(); } catch { /* empty reply */ } }
    return { status: res.status, body };
  } catch {
    return { status: 0 };
  }
}

/**
 * What to type into Spotify's search for a YouTube video: the title without "(Official Video)",
 * "[Lyrics]", "| 4K" and the like; with the artist when the title doesn't carry one (YouTube's
 * auto-made "Artist - Topic" channels).
 */
export function searchText(title, channel = "") {
  let s = String(title ?? "")
    .replace(/[([{][^)\]}]*[)\]}]/g, " ")
    .replace(/\|.*$/, " ")
    .replace(/\b(official|music|lyric|lyrics|video|audio|visualizer|videoclip|hd|hq|4k|letra|oficial|con letra|remastered|remaster)\b/gi, " ")
    .replace(/\b(ft|feat)\.?\s/gi, " ")
    .replace(/["“”]/g, " ")
    .replace(/\s+-\s+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const artist = String(channel ?? "").replace(/\s*-\s*Topic$/i, "").replace(/VEVO$/i, "").trim();
  if (artist && /-\s*Topic$/i.test(String(channel)) && !s.toLowerCase().includes(artist.toLowerCase())) s = `${artist} ${s}`;
  return s.slice(0, 120);
}

/** The best Spotify track among `items` for a video `seconds` long (null when none is close). */
export function pickMatch(items, seconds) {
  const list = (items ?? []).filter((i) => i?.uri && Number(i.duration_ms) > 0);
  if (list.length === 0) return null;
  if (!(seconds > 0)) return list[0];
  const near = list.filter((i) => Math.abs(i.duration_ms / 1000 - seconds) <= MATCH_WINDOW_S);
  return near[0] ?? null;
}

/** The Spotify track for a radio song ({ yt, title, channel, duration }), remembered per video. */
export async function matchTrack(track) {
  const cache = read(K.matches) ?? {};
  if (track.yt in cache) return cache[track.yt];
  const out = await call(`/search?${new URLSearchParams({ q: searchText(track.title, track.channel), type: "track", limit: "5" })}`);
  if (out.status !== 200) return null; // not remembered: try again next time
  const hit = pickMatch(out.body?.tracks?.items, track.duration);
  const found = hit ? { uri: hit.uri, name: hit.name, artist: hit.artists?.[0]?.name ?? "", ms: hit.duration_ms } : null;
  const keys = Object.keys(cache);
  if (keys.length > 300) for (const k of keys.slice(0, 100)) delete cache[k];
  cache[track.yt] = found;
  write(K.matches, cache);
  return found;
}

/** Pauses the person's Spotify, when the group pauses the radio. Says nothing if it can't. */
export async function pauseSpotify() {
  if (!spotifyConnected()) return;
  try { await call("/me/player/pause", { method: "PUT" }); } catch { /* their Spotify isn't reachable: nothing to pause */ }
}

/**
 * Plays the radio's song in the person's Spotify at `positionMs`, with the next few queued behind
 * it so Spotify carries on by itself while the phone is locked. Leaves Spotify alone when it is
 * already on that song at about that second.
 * @returns {Promise<{ok:true, match?:object} | {ok:false, error:"signIn"|"noMatch"|"noDevice"|"premium"|"notAllowed"|"other"}>}
 */
export async function playOnSpotify(track, positionMs, upcoming = []) {
  if (!spotifyConnected()) return { ok: false, error: "signIn" };
  const match = await matchTrack(track);
  if (!spotifyConnected()) return { ok: false, error: "signIn" };
  if (!match) return { ok: false, error: "noMatch" };
  const now = await call("/me/player");
  if (now.status === 401) return { ok: false, error: "signIn" };
  if (now.status === 200 && now.body?.is_playing && now.body.item?.uri === match.uri && Math.abs((now.body.progress_ms ?? 0) - positionMs) < 3000) return { ok: true, match };
  const next = (await Promise.all(upcoming.slice(0, 4).map((t) => matchTrack(t)))).filter(Boolean).map((m) => m.uri);
  const out = await call("/me/player/play", { method: "PUT", body: JSON.stringify({ uris: [match.uri, ...next], position_ms: Math.max(0, Math.round(positionMs)) }) });
  if (out.status === 204 || out.status === 202 || out.status === 200) return { ok: true, match };
  if (out.status === 404) return { ok: false, error: "noDevice" };
  if (out.status === 401) return { ok: false, error: "signIn" };
  if (out.status === 403) return { ok: false, error: /premium/i.test(JSON.stringify(out.body ?? "")) ? "premium" : "notAllowed" };
  return { ok: false, error: "other" };
}
