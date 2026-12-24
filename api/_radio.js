// api/_radio.js — the group radio: one shared queue of songs per group, played for everyone
// at the same moment while they train. Reached through api/groups.js (op radio*), because the
// plan has no room for another endpoint.
//
// No music touches this server. A song is a YouTube video id; each phone plays it in YouTube's
// own player (or finds the same song in the person's Spotify, js/ui/radio-spotify.js) and
// seeks to "now minus when it started", so everyone hears the same second. The server only
// keeps the queue, when each song started, and who is tuned in.
//
// POST { op: "radio", group?, listening?, source? } -> { ok, group?, now, current, queue, listeners, canSearch, spotifyClientId }
//                                                      (no group: the one of yours with music on, else your first)
// POST { op: "radioAdd", group, url }                -> { ok, track }     a YouTube link or video id
// POST { op: "radioSearch", q }                      -> { ok, results }   needs YOUTUBE_API_KEY
// POST { op: "radioReport", id, duration }           -> { ok }            a phone learned the song's length
// POST { op: "radioSkip", id }                       -> { ok }
// POST { op: "radioPause", id } / "radioResume"      -> { ok }            the song on air, for everyone
// POST { op: "radioNext", id }                       -> { ok }            a waiting song moves up to play next
// POST { op: "radioPlayNow", id }                    -> { ok }            a waiting song starts now, in place of the one on air
// POST { op: "radioRemove", id }                     -> { ok }            your own song, before it plays
// POST { op: "radioLeave", group }                   -> { ok }

import { select, insert, patch, remove, newId, restBase, restHeaders } from "./_rest.js";
import { isMember, membersOf, myGroups } from "./_groups.js";
import { notify, displayName } from "./_push.js";
import { isAdmin } from "./_members.js";
import { useAllowance } from "./_limits.js";
import crypto from "node:crypto";

export const MAX_QUEUE = 30;            // songs waiting in one group
export const MAX_MINE = 10;             // of them, from one person
export const MAX_TRACK_S = 15 * 60;     // a song, not a two-hour mix
const UNKNOWN_LENGTH_S = 8 * 60;        // until a phone reports the real length
const GAP_MS = 20 * 1000;               // the next song follows on if the last ended this recently
export const PAUSE_MAX_MS = 30 * 60 * 1000; // a song left paused this long is over: the queue moves on
const ALIVE_MS = 45 * 1000;             // tuned in = asked within this long
const NOTIFY_EVERY_MS = 2 * 3600 * 1000;
const SEARCHES_PER_HOUR = 30;
const SEARCH_KEEP_MS = 14 * 24 * 3600 * 1000; // a search anyone made in the last two weeks is answered from here
const ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** The 11-character video id in a YouTube link (watch, youtu.be, music, shorts, embed) or by itself. */
export function youtubeId(input) {
  const s = String(input ?? "").trim();
  if (ID_RE.test(s)) return s;
  let url;
  try { url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { return null; }
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  let id = null;
  if (host === "youtu.be") id = url.pathname.slice(1).split("/")[0];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (url.pathname === "/watch") id = url.searchParams.get("v");
    else { const m = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?]+)/); id = m ? m[1] : null; }
  }
  return id && ID_RE.test(id) ? id : null;
}

/** "PT3M42S" -> 222 seconds (YouTube's ISO 8601 durations). */
export function isoSeconds(iso) {
  const m = String(iso ?? "").match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  return m ? (Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0) : 0;
}

/** Where a waiting song stands in the queue: where someone moved it to, else when it was added. */
const placeOf = (t) => String(t.sort_at || t.added_at || "");

/**
 * Where the station is at `now`: which song is playing, what's queued, and what has to be written
 * down (songs that ended, a song that starts). `tracks` are the unfinished ones.
 * A waiting song only starts while someone is tuned in (`listening`), so a queue nobody is
 * hearing waits for the first listener instead of playing to an empty room.
 * A paused song (paused_at) stays on air with its clock standing still, for everyone, until
 * someone resumes it; left paused for PAUSE_MAX_MS it is over and the queue moves on.
 */
export function stationAt(tracks, now, { listening = false } = {}) {
  const changes = [];
  let cursor = null; // when the previous song ended, if it did just now
  let current = null;
  const all = tracks ?? [];
  // songs already started come first (by when they started), then the waiting ones in queue
  // order; a waiting song that was moved up must never jump ahead of the one on air
  const list = [
    ...all.filter((t) => t.started_at).sort((a, b) => String(a.started_at).localeCompare(String(b.started_at))),
    ...all.filter((t) => !t.started_at).sort((a, b) => placeOf(a).localeCompare(placeOf(b)) || String(a.added_at).localeCompare(String(b.added_at))),
  ];
  let i = 0;
  for (; i < list.length; i += 1) {
    const t = { ...list[i] };
    let started = t.started_at ? Date.parse(t.started_at) : null;
    if (started === null) {
      if (!listening) break;
      started = cursor !== null && now - cursor < GAP_MS ? cursor : now;
      t.started_at = new Date(started).toISOString();
      changes.push({ id: t.id, started_at: t.started_at });
    }
    if (t.paused_at) {
      const paused = Date.parse(t.paused_at);
      if (now - paused < PAUSE_MAX_MS) { current = t; i += 1; break; } // on air, standing still
      changes.push({ id: t.id, ended_at: new Date(now).toISOString() });
      cursor = null; // after a pause that long the next song starts afresh
      continue;
    }
    const length = (Number(t.duration_s) > 0 ? Number(t.duration_s) : UNKNOWN_LENGTH_S) * 1000;
    if (started + length <= now) {
      changes.push({ id: t.id, ended_at: new Date(started + length).toISOString() });
      cursor = started + length;
      continue;
    }
    current = t;
    i += 1;
    break;
  }
  return { current, queue: list.slice(i).filter((t) => !t.started_at), changes };
}

/** When a paused song started, counted as if it had never stopped: moved forward by the pause. */
export function resumedStart(startedAt, pausedAt, now) {
  return new Date(Date.parse(startedAt) + Math.max(0, now - Date.parse(pausedAt))).toISOString();
}

/** The place that puts a song ahead of every other waiting one. */
export function frontPlace(waiting) {
  const first = waiting.map(placeOf).filter(Boolean).sort()[0];
  return new Date((first ? Date.parse(first) : Date.now()) - 1000).toISOString();
}

const fail = (errorType, message) => ({ ok: false, errorType, message });
const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const ytKey = () => (process.env.YOUTUBE_API_KEY || "").trim();

async function unfinished(group) {
  return select("snapcal_radio_tracks", { select: "*", group_id: `eq.${group}`, ended_at: "is.null", order: "added_at.asc", limit: String(MAX_QUEUE + 5) });
}

/** Writes down what stationAt found; a start only lands if nobody else started that song first. */
async function apply(changes) {
  for (const c of changes) {
    if (c.started_at) await patch("snapcal_radio_tracks", { id: `eq.${c.id}`, started_at: "is.null" }, { started_at: c.started_at });
    if (c.ended_at) await patch("snapcal_radio_tracks", { id: `eq.${c.id}`, ended_at: "is.null" }, { ended_at: c.ended_at });
  }
}

async function station(group, { listening }) {
  let rows = await unfinished(group);
  let state = stationAt(rows, Date.now(), { listening });
  if (state.changes.length > 0) {
    await apply(state.changes);
    // read again: another phone may have started the same song a moment earlier
    rows = await unfinished(group);
    state = stationAt(rows, Date.now(), { listening: false });
  }
  return state;
}

const publicTrack = (t, names) => (t ? {
  id: t.id, yt: t.yt, title: t.title, channel: t.channel ?? "",
  duration: Number(t.duration_s) > 0 ? Number(t.duration_s) : null,
  startedAt: t.started_at ? Date.parse(t.started_at) : null,
  by: t.added_by, byName: names.get(t.added_by) ?? t.added_by,
  ...(t.paused_at ? { pausedAt: Date.parse(t.paused_at), pausedBy: t.paused_by ?? null, pausedByName: names.get(t.paused_by) ?? t.paused_by ?? null } : {}),
} : null);

/** Title, channel and length of a video: YouTube's Data API when there's a key, else oEmbed (no length). */
async function videoInfo(id) {
  const key = ytKey();
  if (key) {
    const res = await fetch(`https://www.googleapis.com/youtube/v3/videos?${new URLSearchParams({ part: "snippet,contentDetails,status", id, key })}`);
    if (!res.ok) throw new Error(`YouTube ${res.status}`);
    const v = (await res.json()).items?.[0];
    if (!v) return null;
    if (v.status?.embeddable === false) return { blocked: true };
    return { title: clip(v.snippet?.title, 120), channel: clip(v.snippet?.channelTitle, 60), duration: isoSeconds(v.contentDetails?.duration), live: v.snippet?.liveBroadcastContent === "live" };
  }
  const res = await fetch(`https://www.youtube.com/oembed?${new URLSearchParams({ url: `https://www.youtube.com/watch?v=${id}`, format: "json" })}`);
  if (res.status === 401 || res.status === 403) return { blocked: true };
  if (!res.ok) return null;
  const v = await res.json();
  return { title: clip(v.title, 120), channel: clip(v.author_name, 60), duration: 0 };
}

const searchCache = new Map(); // q -> { at, results }
const remember = (q, results) => {
  if (searchCache.size > 200) searchCache.clear();
  searchCache.set(q, { at: Date.now(), results });
};

/** Asks YouTube. Costs 100 of the 10,000 units a day a key gets: about a hundred searches a day. */
async function youtubeSearch(q) {
  const key = ytKey();
  const found = await fetch(`https://www.googleapis.com/youtube/v3/search?${new URLSearchParams({ part: "snippet", type: "video", videoCategoryId: "10", videoEmbeddable: "true", maxResults: "10", q, key })}`);
  if (!found.ok) {
    const body = await found.json().catch(() => null);
    const err = new Error(`YouTube search ${found.status}`);
    err.reason = body?.error?.errors?.[0]?.reason ?? null;
    throw err;
  }
  const items = (await found.json()).items ?? [];
  const ids = items.map((i) => i.id?.videoId).filter((id) => ID_RE.test(id ?? ""));
  let lengths = new Map();
  if (ids.length > 0) {
    const res = await fetch(`https://www.googleapis.com/youtube/v3/videos?${new URLSearchParams({ part: "contentDetails", id: ids.join(","), key })}`);
    if (res.ok) lengths = new Map(((await res.json()).items ?? []).map((v) => [v.id, isoSeconds(v.contentDetails?.duration)]));
  }
  return items
    .map((i) => ({ yt: i.id?.videoId, title: clip(decodeEntities(i.snippet?.title), 120), channel: clip(decodeEntities(i.snippet?.channelTitle), 60), duration: lengths.get(i.id?.videoId) || null }))
    .filter((r) => ID_RE.test(r.yt ?? "") && (!r.duration || r.duration <= MAX_TRACK_S));
}

/** YouTube's search answers with HTML-escaped titles ("Rock &amp; Roll", "Don&#39;t Stop"). */
export function decodeEntities(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return String(text ?? "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return named[code.toLowerCase()] ?? whole;
  });
}

/**
 * Search results for `q`, from memory, then from the saved searches (so the same song looked up
 * by anyone costs YouTube's daily allowance once), then from YouTube.
 */
async function search(q) {
  const hit = searchCache.get(q);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.results;
  const k = crypto.createHash("sha256").update(q).digest("hex");
  try {
    const [row] = await select("snapcal_radio_searches", { select: "results,at", k: `eq.${k}`, limit: "1" });
    if (row && Array.isArray(row.results) && Date.now() - Date.parse(row.at) < SEARCH_KEEP_MS) {
      remember(q, row.results);
      return row.results;
    }
  } catch { /* the saved searches are a saving, never a reason to fail */ }
  const results = await youtubeSearch(q);
  remember(q, results);
  if (results.length > 0) {
    fetch(`${restBase()}/rest/v1/snapcal_radio_searches?on_conflict=k`, {
      method: "POST",
      headers: restHeaders({ Prefer: "resolution=merge-duplicates,return=minimal" }),
      body: JSON.stringify([{ k, q: q.slice(0, 80), results, at: new Date().toISOString() }]),
    }).catch(() => {});
  }
  return results;
}

async function trackOf(id, me) {
  if (!/^[0-9a-zA-Z-]{8,64}$/.test(String(id ?? ""))) return null;
  const [t] = await select("snapcal_radio_tracks", { select: "*", id: `eq.${id}`, limit: "1" });
  return t && (await isMember(me, t.group_id)) ? t : null;
}

export async function handleRadio(op, me, body) {
  if (op === "radioSearch") {
    if (!ytKey()) return fail("noSearch", "Search isn't set up. Paste a YouTube link instead.");
    const q = clip(body.q, 80);
    if (q.length < 2) return { ok: true, results: [] };
    if (!(await useAllowance(`radio:${me}`, SEARCHES_PER_HOUR, 60))) return fail("quota", "That's a lot of searches. Try again in a little while.");
    try { return { ok: true, results: await search(q.toLowerCase()) }; } catch (err) {
      console.error("radio search:", err);
      if (err.reason === "quotaExceeded" || err.reason === "dailyLimitExceeded") return fail("searchSpent", "Search is used up for today. Paste a YouTube link, or search again tomorrow.");
      return fail("other", "YouTube search didn't answer. Paste a link instead.");
    }
  }

  if (op === "radioPause" || op === "radioResume") {
    const t = await trackOf(body.id, me);
    if (!t || !t.started_at || t.ended_at) return fail("notPlaying", "That song isn't playing.");
    // each only lands if the song is still in the state this phone saw: two people pressing
    // at once pause it once, and nobody's stale button un-pauses what another just paused
    if (op === "radioPause") {
      if (!t.paused_at) await patch("snapcal_radio_tracks", { id: `eq.${t.id}`, ended_at: "is.null", paused_at: "is.null" }, { paused_at: new Date().toISOString(), paused_by: me });
    } else if (t.paused_at) {
      await patch("snapcal_radio_tracks", { id: `eq.${t.id}`, ended_at: "is.null", paused_at: `eq.${t.paused_at}` },
        { started_at: resumedStart(t.started_at, t.paused_at, Date.now()), paused_at: null, paused_by: null });
    }
    return { ok: true };
  }

  if (op === "radioNext" || op === "radioPlayNow") {
    const t = await trackOf(body.id, me);
    if (!t || t.ended_at) return fail("notFound", "That song isn't in the queue any more.");
    if (t.started_at) return fail("playing", "That song is already playing.");
    const rows = await unfinished(t.group_id);
    await patch("snapcal_radio_tracks", { id: `eq.${t.id}`, started_at: "is.null" }, { sort_at: frontPlace(rows.filter((r) => !r.started_at && r.id !== t.id)) });
    if (op === "radioPlayNow") {
      // the song on air (paused or not) gives way; the chosen one starts at the next listener's ask
      for (const on of rows.filter((r) => r.started_at)) {
        await patch("snapcal_radio_tracks", { id: `eq.${on.id}`, ended_at: "is.null" }, { ended_at: new Date().toISOString(), skipped_by: me, paused_at: null });
      }
    }
    return { ok: true };
  }

  if (op === "radioReport" || op === "radioSkip" || op === "radioRemove") {
    const t = await trackOf(body.id, me);
    if (!t) return fail("notFound", "That song isn't in the queue any more.");
    if (op === "radioReport") {
      const s = Math.round(Number(body.duration));
      // only fills in a length nobody knew; a phone can't shorten a song for everyone
      if (Number.isFinite(s) && s >= 20 && s <= 3 * 3600 && !(Number(t.duration_s) > 0)) {
        await patch("snapcal_radio_tracks", { id: `eq.${t.id}`, duration_s: "is.null" }, { duration_s: Math.min(s, MAX_TRACK_S) });
      }
      return { ok: true };
    }
    if (op === "radioSkip") {
      if (!t.started_at || t.ended_at) return fail("notPlaying", "That song isn't playing.");
      await patch("snapcal_radio_tracks", { id: `eq.${t.id}`, ended_at: "is.null" }, { ended_at: new Date().toISOString(), skipped_by: me });
      return { ok: true };
    }
    if (t.started_at) return fail("playing", "That song is already playing. Skip it instead.");
    if (t.added_by !== me && !isAdmin(me)) return fail("notYours", "Only the person who added a song can remove it.");
    await remove("snapcal_radio_tracks", { id: `eq.${t.id}`, started_at: "is.null" });
    return { ok: true };
  }

  let group = String(body.group ?? "").trim();
  // The floating radio (js/ui/radio.js) asks without naming a group: it gets the one of theirs
  // that has music on or waiting, else the first group they joined; nothing if they're in none.
  let picked = null;
  if (op === "radio" && !group) {
    const mine = await myGroups(me);
    if (mine.length === 0) return { ok: true, group: null, now: Date.now(), current: null, queue: [], listeners: [], canSearch: Boolean(ytKey()), spotifyClientId: null };
    const busy = mine.length > 1
      ? await select("snapcal_radio_tracks", { select: "group_id", group_id: `in.(${mine.map((g) => `"${g.id}"`).join(",")})`, ended_at: "is.null", limit: "100" })
      : [];
    picked = mine.find((g) => busy.some((t) => t.group_id === g.id)) ?? mine[0];
    group = picked.id;
  } else if (!group || !(await isMember(me, group))) {
    return fail("notMember", "You're not in that group.");
  }

  if (op === "radioLeave") {
    await remove("snapcal_radio_listeners", { group_id: `eq.${group}`, username: `eq.${me}` });
    return { ok: true };
  }

  if (op === "radioAdd") {
    const yt = youtubeId(body.url);
    if (!yt) return fail("badLink", "That isn't a YouTube link. Copy the link from YouTube's Share button.");
    const waiting = await unfinished(group);
    if (waiting.length >= MAX_QUEUE) return fail("full", `The queue is full (${MAX_QUEUE} songs). Let a few play first.`);
    if (waiting.filter((t) => t.added_by === me).length >= MAX_MINE) return fail("tooMany", `You already have ${MAX_MINE} songs waiting. Let the others pick too.`);
    if (waiting.some((t) => t.yt === yt)) return fail("already", "That song is already in the queue.");
    let info;
    try { info = await videoInfo(yt); } catch (err) {
      console.error("radio add:", err);
      return fail("other", "Couldn't reach YouTube. Try again.");
    }
    if (!info) return fail("notFound", "YouTube doesn't have that video (or it's private).");
    if (info.blocked) return fail("blocked", "That video can't be played outside YouTube. Pick another version of the song.");
    if (info.live) return fail("live", "That's a live stream. Pick a song.");
    if (info.duration > MAX_TRACK_S) return fail("tooLong", `That's longer than ${MAX_TRACK_S / 60} minutes. Pick a single song.`);
    const row = { id: newId(), group_id: group, yt, title: info.title || "YouTube", channel: info.channel || null, duration_s: info.duration > 0 ? info.duration : null, added_by: me, added_at: new Date().toISOString() };
    await insert("snapcal_radio_tracks", row);
    // the radio was silent: tell the group someone put music on (not more than now and then)
    if (waiting.length === 0) tellGroup(group, me, row.title).catch(() => {});
    return { ok: true, track: publicTrack(row, new Map([[me, await displayName(me)]])) };
  }

  if (op === "radio") {
    const listening = body.listening === true;
    const source = body.source === "spotify" ? "spotify" : "youtube";
    if (listening) {
      await fetch(`${restBase()}/rest/v1/snapcal_radio_listeners?on_conflict=group_id,username`, {
        method: "POST",
        headers: restHeaders({ Prefer: "resolution=merge-duplicates,return=minimal" }),
        body: JSON.stringify([{ group_id: group, username: me, source, seen_at: new Date().toISOString() }]),
      });
    }
    const [state, seen] = await Promise.all([
      station(group, { listening }),
      select("snapcal_radio_listeners", { select: "username,source", group_id: `eq.${group}`, seen_at: `gte.${new Date(Date.now() - ALIVE_MS).toISOString()}`, limit: "50" }),
    ]);
    const people = [...new Set([...seen.map((l) => l.username), state.current?.added_by, state.current?.paused_by, ...state.queue.map((t) => t.added_by)].filter(Boolean))];
    const names = new Map(await Promise.all(people.map(async (u) => [u, await displayName(u)])));
    return {
      ok: true,
      ...(picked ? { group: picked } : {}),
      now: Date.now(),
      current: publicTrack(state.current, names),
      queue: state.queue.map((t) => publicTrack(t, names)),
      listeners: seen.map((l) => ({ username: l.username, name: names.get(l.username) ?? l.username, source: l.source })),
      canSearch: Boolean(ytKey()),
      spotifyClientId: (process.env.SPOTIFY_CLIENT_ID || "").trim() || null,
    };
  }
  return null;
}

async function tellGroup(group, me, title) {
  const since = new Date(Date.now() - NOTIFY_EVERY_MS).toISOString();
  // quiet if the group already had music in the last couple of hours
  const recent = await select("snapcal_radio_tracks", { select: "id", group_id: `eq.${group}`, added_at: `gte.${since}`, limit: "2" });
  if (recent.length > 1) return;
  const [who, people] = await Promise.all([displayName(me), membersOf(group)]);
  await notify(people.filter((u) => u !== me), (lang) => ({
    title: lang === "es" ? `${who} puso música` : `${who} put the radio on`,
    body: lang === "es" ? `${title} · Entra a escuchar mientras entrenas.` : `${title} · Tune in while you train.`,
    url: "/?radio=1",
    tag: `radio-${group}`,
  }));
}
