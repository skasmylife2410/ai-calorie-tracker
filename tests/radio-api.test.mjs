// radio-api.test.mjs — the radio's server side: members only, one queue, sensible limits.
import test from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_x";
delete process.env.YOUTUBE_API_KEY;

let TRACKS = [];
let LISTENERS = [];
let SAVED = [];
let API_CALLS = [];
let QUOTA_OUT = false;
const MEMBERS = { family: ["ana", "luis"], gym: ["ana"] };
const GROUPS = [{ id: "family", name: "Familia" }, { id: "gym", name: "Gym" }];
const eq = (u, k) => { const v = u.searchParams.get(k); return v?.startsWith("eq.") ? decodeURIComponent(v.slice(3)) : undefined; };
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const method = opts.method ?? "GET";
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => "" });
  if (u.hostname === "www.youtube.com") {
    const id = new URL(u.searchParams.get("url")).searchParams.get("v");
    if (id === "PRIVATE0000") return json({}, 401);
    return json({ title: `Song ${id}`, author_name: "Artist" });
  }
  if (u.hostname === "www.googleapis.com") {
    API_CALLS.push(u.pathname);
    if (QUOTA_OUT) return json({ error: { errors: [{ reason: "quotaExceeded" }] } }, 403);
    if (u.pathname.endsWith("/search")) return json({ items: [
      { id: { videoId: "aaaaaaaaaaa" }, snippet: { title: "KAROL G - PROVENZA (Official Video)", channelTitle: "KAROL G" } },
      { id: { videoId: "bbbbbbbbbbb" }, snippet: { title: "Mix &amp; Match 2 hours", channelTitle: "DJ" } },
    ] });
    return json({ items: [{ id: "aaaaaaaaaaa", contentDetails: { duration: "PT3M30S" } }, { id: "bbbbbbbbbbb", contentDetails: { duration: "PT2H" } }] });
  }
  const table = u.pathname.split("/").pop();
  if (table === "snapcal_radio_searches") {
    if (method === "POST") { SAVED.push(...JSON.parse(opts.body)); return json([]); }
    return json(SAVED.filter((r) => r.k === eq(u, "k")));
  }
  if (table === "snapcal_auth_failures") return json([]);
  if (table === "snapcal_group_members") {
    const g = eq(u, "group_id"), who = eq(u, "username");
    if (!g) return json(Object.keys(MEMBERS).filter((id) => MEMBERS[id].includes(who)).map((group_id) => ({ group_id })));
    return json((MEMBERS[g] ?? []).filter((m) => !who || m === who).map((username) => ({ username })));
  }
  if (table === "snapcal_groups") return json(GROUPS);
  if (table === "snapcal_profile" || table === "snapcal_push_subs") return json([]);
  if (table === "snapcal_radio_listeners") {
    if (method === "POST") { LISTENERS.push(...JSON.parse(opts.body)); return json([]); }
    if (method === "DELETE") { LISTENERS = LISTENERS.filter((l) => l.username !== eq(u, "username")); return json([]); }
    return json(LISTENERS);
  }
  if (table === "snapcal_radio_tracks") {
    const among = u.searchParams.get("group_id")?.startsWith("in.(") ? u.searchParams.get("group_id").slice(4, -1).split(",").map((g) => g.replace(/"/g, "")) : null;
    const match = (t) => (eq(u, "id") === undefined || t.id === eq(u, "id")) && (among ? among.includes(t.group_id) : eq(u, "group_id") === undefined || t.group_id === eq(u, "group_id"))
      && (u.searchParams.get("ended_at") !== "is.null" || !t.ended_at) && (u.searchParams.get("started_at") !== "is.null" || !t.started_at)
      && (u.searchParams.get("duration_s") !== "is.null" || !t.duration_s)
      && (u.searchParams.get("paused_at") !== "is.null" || !t.paused_at)
      && (!u.searchParams.get("paused_at")?.startsWith("eq.") || t.paused_at === eq(u, "paused_at"));
    if (method === "POST") { TRACKS.push(...JSON.parse(opts.body).map((t) => ({ started_at: null, ended_at: null, ...t }))); return json([]); }
    if (method === "PATCH") { const p = JSON.parse(opts.body); TRACKS = TRACKS.map((t) => (match(t) ? { ...t, ...p } : t)); return json([]); }
    if (method === "DELETE") { TRACKS = TRACKS.filter((t) => !match(t)); return json([]); }
    return json(TRACKS.filter(match));
  }
  return json([]);
};

const { handleRadio, stationAt, resumedStart, frontPlace, PAUSE_MAX_MS } = await import("../api/_radio.js");
const link = (id) => `https://youtu.be/${id}`;

test("only members of the group can see or add to its radio", async () => {
  TRACKS = [];
  assert.equal((await handleRadio("radio", "stranger", { group: "family" })).errorType, "notMember");
  assert.equal((await handleRadio("radioAdd", "stranger", { group: "family", url: link("aaaaaaaaaaa") })).errorType, "notMember");
  assert.equal(TRACKS.length, 0);
});

test("add a song by link; no duplicates, no private videos, no junk", async () => {
  TRACKS = [];
  const out = await handleRadio("radioAdd", "ana", { group: "family", url: link("aaaaaaaaaaa") });
  assert.equal(out.ok, true);
  assert.equal(out.track.title, "Song aaaaaaaaaaa");
  assert.equal((await handleRadio("radioAdd", "luis", { group: "family", url: link("aaaaaaaaaaa") })).errorType, "already");
  assert.equal((await handleRadio("radioAdd", "ana", { group: "family", url: link("PRIVATE0000") })).errorType, "blocked");
  assert.equal((await handleRadio("radioAdd", "ana", { group: "family", url: "hola" })).errorType, "badLink");
  assert.equal(TRACKS.length, 1);
});

test("the song starts for the first listener, reports its length once, and can be skipped", async () => {
  TRACKS = []; LISTENERS = [];
  await handleRadio("radioAdd", "ana", { group: "family", url: link("aaaaaaaaaaa") });
  await handleRadio("radioAdd", "luis", { group: "family", url: link("bbbbbbbbbbb") });
  const peek = await handleRadio("radio", "luis", { group: "family" });
  assert.equal(peek.current, null, "looking at the card doesn't start the music");
  assert.equal(peek.queue.length, 2);
  const on = await handleRadio("radio", "luis", { group: "family", listening: true });
  assert.equal(on.current.yt, "aaaaaaaaaaa");
  assert.equal(on.current.duration, null);
  assert.ok(Math.abs(on.current.startedAt - on.now) < 2000);
  assert.equal(on.canSearch, false);
  await handleRadio("radioReport", "luis", { id: on.current.id, duration: 215.4 });
  await handleRadio("radioReport", "ana", { id: on.current.id, duration: 30 }); // can't shorten it afterwards
  assert.equal(TRACKS[0].duration_s, 215);
  // remove: only your own, and only before it plays
  assert.equal((await handleRadio("radioRemove", "ana", { id: TRACKS[1].id })).errorType, "notYours");
  assert.equal((await handleRadio("radioRemove", "ana", { id: TRACKS[0].id })).errorType, "playing");
  assert.equal((await handleRadio("radioSkip", "ana", { id: TRACKS[0].id })).ok, true);
  const next = await handleRadio("radio", "ana", { group: "family", listening: true });
  assert.equal(next.current.yt, "bbbbbbbbbbb");
  assert.equal((await handleRadio("radioSkip", "stranger", { id: next.current.id })).errorType, "notFound");
});

test("search says so when there's no YouTube key", async () => {
  assert.equal((await handleRadio("radioSearch", "ana", { q: "karol g" })).errorType, "noSearch");
});

test("search by name: results from YouTube, songs only, and the same search again costs nothing", async () => {
  process.env.YOUTUBE_API_KEY = "test-key";
  SAVED = []; API_CALLS = []; QUOTA_OUT = false;
  const out = await handleRadio("radioSearch", "ana", { q: "Karol G Provenza" });
  assert.equal(out.ok, true);
  assert.deepEqual(out.results, [{ yt: "aaaaaaaaaaa", title: "KAROL G - PROVENZA (Official Video)", channel: "KAROL G", duration: 210 }], "the two-hour mix is left out");
  assert.equal(API_CALLS.length, 2, "one search and one look-up of the lengths");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(SAVED.length, 1, "kept for next time");
  // again, by someone else, in another capital-letter mood: no call to YouTube
  const again = await handleRadio("radioSearch", "luis", { q: "KAROL G PROVENZA" });
  assert.deepEqual(again.results, out.results);
  assert.equal(API_CALLS.length, 2);
  // the day's allowance is gone: say so, and say what still works
  QUOTA_OUT = true;
  const spent = await handleRadio("radioSearch", "ana", { q: "something new" });
  assert.equal(spent.errorType, "searchSpent");
  QUOTA_OUT = false;
  delete process.env.YOUTUBE_API_KEY;
});

test("the floating radio asks without a group: the one with music on, else the first; nothing for someone in no group", async () => {
  TRACKS = []; LISTENERS = [];
  const quiet = await handleRadio("radio", "ana", {});
  assert.deepEqual(quiet.group, { id: "family", name: "Familia" });
  assert.equal(quiet.current, null);
  await handleRadio("radioAdd", "ana", { group: "gym", url: link("ccccccccccc") });
  const on = await handleRadio("radio", "ana", {});
  assert.deepEqual(on.group, { id: "gym", name: "Gym" }, "the group where a song is waiting");
  assert.equal(on.queue.length, 1);
  assert.equal(on.current, null, "a glance doesn't start the music");
  const none = await handleRadio("radio", "stranger", {});
  assert.equal(none.ok, true);
  assert.equal(none.group, null);
});

test("a paused song stands still for everyone, and resumes at the same second", async () => {
  // the clock: paused 60 s into a 200 s song
  const T = Date.parse("2026-12-24T10:00:00Z");
  const song = { id: "a", added_at: "2026-12-24T09:00:00Z", started_at: new Date(T).toISOString(), duration_s: 200, paused_at: new Date(T + 60000).toISOString(), paused_by: "ana" };
  const next = { id: "b", added_at: "2026-12-24T09:01:00Z", started_at: null, duration_s: 200 };
  // ten minutes later it is still the song on air: it has not run out, and the next has not started
  let st = stationAt([song, next], T + 10 * 60000, { listening: true });
  assert.equal(st.current.id, "a");
  assert.deepEqual(st.changes, []);
  assert.deepEqual(st.queue.map((t) => t.id), ["b"]);
  // resumed after a 10-minute pause: it is 60 s in again, not 11 minutes in
  const start = resumedStart(song.started_at, song.paused_at, T + 10 * 60000 + 60000);
  assert.equal(Date.parse(start), T + 10 * 60000, "started_at moves forward by the length of the pause");
  // left paused too long, it is over and the queue moves on
  st = stationAt([song, next], T + 60000 + PAUSE_MAX_MS + 1, { listening: true });
  assert.equal(st.current.id, "b");
  assert.ok(st.changes.some((c) => c.id === "a" && c.ended_at));

  // through the API: anyone in the group pauses and resumes; a stranger can't
  TRACKS = []; LISTENERS = [];
  await handleRadio("radioAdd", "ana", { group: "family", url: link("aaaaaaaaaaa") });
  const on = await handleRadio("radio", "ana", { group: "family", listening: true });
  assert.equal(on.current.pausedAt, undefined);
  assert.equal((await handleRadio("radioPause", "stranger", { id: on.current.id })).errorType, "notPlaying");
  assert.equal((await handleRadio("radioPause", "luis", { id: on.current.id })).ok, true);
  const paused = await handleRadio("radio", "ana", { group: "family", listening: true });
  assert.ok(paused.current.pausedAt >= paused.current.startedAt);
  assert.equal(paused.current.pausedBy, "luis");
  // pausing twice doesn't move the moment it was paused
  const at = TRACKS[0].paused_at;
  await handleRadio("radioPause", "ana", { id: on.current.id });
  assert.equal(TRACKS[0].paused_at, at);
  assert.equal((await handleRadio("radioResume", "ana", { id: on.current.id })).ok, true);
  const again = await handleRadio("radio", "luis", { group: "family", listening: true });
  assert.equal(again.current.pausedAt, undefined);
  assert.ok(again.current.startedAt >= on.current.startedAt, "its start only ever moves forward");
  // a song that isn't on air can't be paused
  await handleRadio("radioAdd", "luis", { group: "family", url: link("bbbbbbbbbbb") });
  assert.equal((await handleRadio("radioPause", "ana", { id: TRACKS[1].id })).errorType, "notPlaying");
});

test("a waiting song can be moved up to play next, or started now in place of the one on air", async () => {
  // moved to the front, it still never jumps ahead of the song that is playing
  const playing = { id: "p", added_at: "2026-12-24T09:00:00Z", started_at: "2026-12-24T10:00:00Z", duration_s: 300 };
  const w1 = { id: "w1", added_at: "2026-12-24T09:01:00Z", started_at: null };
  const w2 = { id: "w2", added_at: "2026-12-24T09:02:00Z", started_at: null };
  const w3 = { id: "w3", added_at: "2026-12-24T09:03:00Z", started_at: null, sort_at: frontPlace([w1, w2]) };
  const st = stationAt([w1, w2, w3, playing], Date.parse("2026-12-24T10:01:00Z"), { listening: true });
  assert.equal(st.current.id, "p");
  assert.deepEqual(st.queue.map((t) => t.id), ["w3", "w1", "w2"]);
  assert.deepEqual(st.changes, [], "nothing else starts while a song is on air");

  TRACKS = []; LISTENERS = [];
  for (const id of ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd"]) await handleRadio("radioAdd", id < "c" ? "ana" : "luis", { group: "family", url: link(id) });
  let now = await handleRadio("radio", "ana", { group: "family", listening: true });
  assert.equal(now.current.yt, "aaaaaaaaaaa");
  assert.deepEqual(now.queue.map((t) => t.yt), ["bbbbbbbbbbb", "ccccccccccc", "ddddddddddd"]);
  // anyone in the group may pick what's next, not only who added it
  const last = now.queue[2].id;
  assert.equal((await handleRadio("radioNext", "stranger", { id: last })).errorType, "notFound");
  assert.equal((await handleRadio("radioNext", "ana", { id: last })).ok, true);
  now = await handleRadio("radio", "ana", { group: "family", listening: true });
  assert.equal(now.current.yt, "aaaaaaaaaaa", "the song on air carries on");
  assert.deepEqual(now.queue.map((t) => t.yt), ["ddddddddddd", "bbbbbbbbbbb", "ccccccccccc"]);
  // play now: the one on air gives way, the chosen one starts, the rest keep their order
  const pick = now.queue[2].id; // ccccccccccc
  assert.equal((await handleRadio("radioPlayNow", "luis", { id: pick })).ok, true);
  now = await handleRadio("radio", "luis", { group: "family", listening: true });
  assert.equal(now.current.yt, "ccccccccccc");
  assert.ok(Math.abs(now.current.startedAt - now.now) < 2000, "it starts from its beginning");
  assert.deepEqual(now.queue.map((t) => t.yt), ["ddddddddddd", "bbbbbbbbbbb"]);
  assert.equal(TRACKS.find((t) => t.yt === "aaaaaaaaaaa").skipped_by, "luis");
  // the song on air can't be "played now" again
  assert.equal((await handleRadio("radioPlayNow", "ana", { id: now.current.id })).errorType, "playing");
  // play now also works while the radio is paused: the paused song gives way
  await handleRadio("radioPause", "ana", { id: now.current.id });
  await handleRadio("radioPlayNow", "ana", { id: now.queue[0].id });
  now = await handleRadio("radio", "ana", { group: "family", listening: true });
  assert.equal(now.current.yt, "ddddddddddd");
  assert.equal(now.current.pausedAt, undefined);
});
