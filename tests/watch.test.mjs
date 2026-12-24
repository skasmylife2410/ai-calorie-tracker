// watch.test.mjs — the watch link: an app on the phone posts the workouts a watch recorded to
// the person's private link, and they become entries in the exercise log (api/_watch.js).
import test from "node:test";
import assert from "node:assert/strict";

process.env.APP_SECRET = "test-secret";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_x";

class MemoryStorage {
  constructor() { this._d = new Map(); }
  getItem(k) { return this._d.has(k) ? this._d.get(k) : null; }
  setItem(k, v) { this._d.set(k, String(v)); }
  removeItem(k) { this._d.delete(k); }
  clear() { this._d.clear(); }
  key(i) { return [...this._d.keys()][i]; }
  get length() { return this._d.size; }
}
globalThis.localStorage = new MemoryStorage();

// a small stand-in for the database's REST interface: the two tables the watch link touches
let DB;
const reset = () => { DB = { snapcal_watch: [], snapcal_exercise: [] }; };
const matches = (row, k, v) => {
  const [op, ...rest] = v.split("."); const val = rest.join(".");
  if (op === "eq") return String(row[k]) === val;
  if (op === "gte") return String(row[k]) >= val;
  if (op === "in") return val.replace(/[()"]/g, "").split(",").includes(String(row[k]));
  throw new Error(`mock: unknown filter ${k}=${v}`);
};
let writes = 0;
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const table = u.pathname.split("/").pop();
  const rows = DB[table];
  if (!rows) return { ok: false, status: 404, json: async () => ({}), text: async () => "no such table" };
  const filters = [...u.searchParams].filter(([k]) => !["select", "limit", "order", "on_conflict"].includes(k));
  const hit = (r) => filters.every(([k, v]) => matches(r, k, v));
  const method = opts.method ?? "GET";
  if (method === "GET") return { ok: true, status: 200, json: async () => rows.filter(hit).map((r) => ({ ...r })) };
  writes += 1;
  if (method === "POST") {
    const key = u.searchParams.get("on_conflict");
    for (const r of JSON.parse(opts.body)) {
      const i = key ? rows.findIndex((x) => x[key] === r[key]) : -1;
      if (i >= 0) rows[i] = { ...rows[i], ...r }; else rows.push({ ...r });
    }
    return { ok: true, status: 201, json: async () => ({}), text: async () => "" };
  }
  if (method === "PATCH") { rows.filter(hit).forEach((r) => Object.assign(r, JSON.parse(opts.body))); return { ok: true, status: 204, json: async () => ({}) }; }
  throw new Error(`mock: ${method}`);
};

const { typeName, activityOf, prettyType, numberOf, minutesOf, localDay, parseWatch, kcalInside, mergeBuckets, workoutId, watchIn, watchOp, watchKeyOf } = await import("../api/_watch.js");
const { default: syncHandler } = await import("../api/sync.js");
const mockRes = () => ({ code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });

const NOW = Date.parse("2026-12-24T20:00:00Z");
const quiet = async (fn) => { const real = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = real; } };

test("a watch's workout type becomes one of Boca0's activities", () => {
  assert.equal(activityOf("EXERCISE_TYPE_RUNNING_TREADMILL"), "run");
  assert.equal(activityOf("Outdoor Walk"), "walk");
  assert.equal(activityOf("HKWorkoutActivityTypeCycling"), "cycling");
  assert.equal(activityOf("Pool Swim"), "swim");
  assert.equal(activityOf("Fútbol"), "soccer");
  assert.equal(activityOf("Traditional Strength Training"), "gym");
  assert.equal(activityOf("EXERCISE_TYPE_HIGH_INTENSITY_INTERVAL_TRAINING"), "gym");
  assert.equal(activityOf("Yoga"), "other");
  assert.equal(activityOf(undefined), "other");
  // Android sends Health Connect's number for the type (this is what Zepp's workouts arrived as)
  assert.equal(typeName("56"), "RUNNING");
  assert.equal(typeName("79"), "WALKING");
  assert.equal(typeName(70), "STRENGTH_TRAINING");
  assert.equal(typeName("999"), "999", "a number it doesn't know is kept as it came");
  assert.equal(typeName("Outdoor Walk"), "Outdoor Walk");
  assert.equal(activityOf(typeName("56")), "run");
  assert.equal(activityOf(typeName("79")), "walk");
  assert.equal(activityOf(typeName("8")), "cycling");
  assert.equal(activityOf(typeName("64")), "soccer");
  assert.equal(activityOf(typeName("74")), "swim");
  assert.equal(activityOf(typeName("81")), "gym");
  assert.equal(activityOf(typeName("37")), "walk", "a hike");
  assert.equal(activityOf(typeName("28")), "other", "American football is not soccer");
  assert.equal(prettyType(typeName("83")), "Yoga");
  assert.equal(prettyType(typeName("0")), "");
  assert.equal(prettyType("EXERCISE_TYPE_STRENGTH_TRAINING"), "Strength training");
  assert.equal(prettyType("HKWorkoutActivityTypeYoga"), "Yoga");
  assert.equal(prettyType("EXERCISE_TYPE_OTHER_WORKOUT"), "", "a type that says nothing leaves the app's own word");
  assert.equal(prettyType("56"), "");
  assert.doesNotMatch(prettyType("<b>Dance</b>"), /[<>]/, "whatever it is, it has no markup in it");
  assert.doesNotMatch(prettyType("<img src=x onerror=1>"), /[<>="]/);
});

test("numbers and durations are read however the phone writes them", () => {
  assert.equal(numberOf(312), 312);
  assert.equal(numberOf("312 kcal"), 312);
  assert.equal(numberOf("312,5"), 312.5);
  assert.ok(Number.isNaN(numberOf("none")));
  assert.equal(minutesOf({ minutes: 42 }), 42);
  assert.equal(minutesOf({ duration_seconds: 1800 }), 30);
  assert.equal(minutesOf({ duration: "1:02:30" }), 62.5);
  assert.equal(minutesOf({ duration: "45:00" }), 45);
  assert.equal(minutesOf({ duration: 600 }), 10, "a bare duration is seconds");
  assert.ok(Number.isNaN(minutesOf({})));
  assert.equal(localDay("2026-12-23T23:30:00-05:00", Date.parse("2026-12-23T23:30:00-05:00"), ""), "2026-12-23", "the day where the person was, not the server's");
  assert.equal(localDay("2026-12-24T04:30:00Z", Date.parse("2026-12-24T04:30:00Z"), "America/Bogota"), "2026-12-23");
  assert.equal(localDay("2026-12-24T04:30:00Z", Date.parse("2026-12-24T04:30:00Z"), "UTC"), "2026-12-24");
});

test("a delivery is read whichever app sent it, and junk is left out", () => {
  const hc = parseWatch({
    timestamp: "2026-12-24T19:59:00Z", app_version: "2.1", timezone: "America/Bogota",
    exercise: [
      { type: "EXERCISE_TYPE_RUNNING", start_time: "2026-12-24T07:00:00-05:00", end_time: "2026-12-24T07:42:00-05:00", duration_seconds: 2520, metadata: { id: "abc-1" } },
      { type: "EXERCISE_TYPE_WALKING", start_time: "2026-11-01T07:00:00-05:00", end_time: "2026-11-01T07:30:00-05:00", duration_seconds: 1800 }, // weeks old
      { type: "EXERCISE_TYPE_WALKING", start_time: "2026-12-26T07:00:00-05:00", end_time: "2026-12-26T07:30:00-05:00", duration_seconds: 1800 }, // in the future
      { type: "EXERCISE_TYPE_WALKING", start_time: "nonsense", duration_seconds: 1800 },
      { type: "EXERCISE_TYPE_WALKING", start_time: "2026-12-24T09:00:00-05:00", end_time: "2026-12-24T09:00:20-05:00", duration_seconds: 20 }, // 20 seconds
      "not a workout",
    ],
    active_calories: [
      { calories: 120.4, start_time: "2026-12-24T07:00:00-05:00", end_time: "2026-12-24T07:20:00-05:00" },
      { calories: -3, start_time: "2026-12-24T07:20:00-05:00", end_time: "2026-12-24T07:40:00-05:00" },
      { calories: 80, start_time: "2026-12-20T07:00:00-05:00", end_time: "2026-12-20T07:20:00-05:00" }, // older than is kept
    ],
    heart_rate: [{ bpm: 150, time: "2026-12-24T07:10:00-05:00" }],
  }, NOW);
  assert.equal(hc.workouts.length, 1);
  assert.deepEqual({ ...hc.workouts[0] }, { type: "EXERCISE_TYPE_RUNNING", start: Date.parse("2026-12-24T12:00:00Z"), end: Date.parse("2026-12-24T12:42:00Z"), minutes: 42, kcal: null, rid: "abc-1", day: "2026-12-24" });
  assert.deepEqual(hc.buckets, [[Date.parse("2026-12-24T12:00:00Z"), Date.parse("2026-12-24T12:20:00Z"), 120.4]]);

  const simple = parseWatch({ workouts: [{ type: "Traditional Strength Training", start: "2026-12-24T18:00:00-05:00", minutes: "55", kcal: "310 kcal" }] }, NOW + 5 * 3600 * 1000);
  assert.equal(simple.workouts.length, 1);
  assert.equal(simple.workouts[0].minutes, 55);
  assert.equal(simple.workouts[0].kcal, 310);
  assert.equal(simple.workouts[0].end - simple.workouts[0].start, 55 * 60000, "no end given: start plus the minutes");
  assert.deepEqual(parseWatch(null, NOW), { workouts: [], buckets: [] });
  assert.deepEqual(parseWatch({ exercise: "x", active_calories: 5 }, NOW), { workouts: [], buckets: [] });
});

test("what a workout burned is the active-calorie readings taken during it, never a share of a longer one", () => {
  const t = (hm) => Date.parse(`2026-12-24T${hm}:00Z`);
  const buckets = [[t("12:00"), t("12:20"), 100], [t("12:20"), t("12:40"), 120], [t("12:40"), t("13:00"), 60], [t("09:00"), t("09:20"), 500]];
  assert.equal(kcalInside(t("12:00"), t("12:40"), buckets), 220);
  assert.equal(kcalInside(t("12:01"), t("12:39"), buckets), 220, "a couple of minutes' slack at each end");
  assert.equal(kcalInside(t("12:10"), t("12:50"), buckets), 120, "readings that reach outside the workout are left out");
  assert.equal(kcalInside(t("15:00"), t("15:30"), buckets), 0);
  // Zepp writes one figure for the whole day: it says nothing about a 35-minute run
  const day = [[Date.parse("2026-12-24T08:00:00Z"), Date.parse("2026-12-24T23:00:00Z"), 173.6], [Date.parse("2026-12-23T08:00:00Z"), Date.parse("2026-12-24T08:00:00Z"), 186]];
  assert.equal(kcalInside(Date.parse("2026-12-24T14:46:00Z"), Date.parse("2026-12-24T15:21:00Z"), day), 0);
  const kept = mergeBuckets([[t("12:00"), t("12:20"), 100], [1, 2, 9]], [[t("12:00"), t("12:20"), 100], [t("12:20"), t("12:40"), 120]], NOW);
  assert.deepEqual(kept, [[t("12:20"), t("12:40"), 120], [t("12:00"), t("12:20"), 100]], "no repeats, nothing older than two days, newest first");
});

test("what Zepp really sends: numbered types and one calorie figure for the day", async () => {
  reset();
  const { key } = await watchOp("watchLink", "aelson");
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const run = now - 8 * 3600 * 1000;
  const out = await quiet(() => watchIn(key, {
    timestamp: iso(now), app_version: "1.9.40", timezone: "UTC",
    steps: [{ count: 9000, start_time: iso(now - 15 * 3600 * 1000), end_time: iso(now) }],
    active_calories: [{ calories: 173.6, start_time: iso(now - 15 * 3600 * 1000), end_time: iso(now) }],
    total_calories: [{ calories: 1900, start_time: iso(now - 15 * 3600 * 1000), end_time: iso(now) }],
    exercise: [{ type: "56", start_time: iso(run), end_time: iso(run + 35 * 60000), duration_seconds: 2111, metadata: { id: "a271" } }],
  }));
  assert.deepEqual(out.body, { ok: true, workouts: 1, added: 1, updated: 0 });
  const d = DB.snapcal_exercise[0].data;
  assert.equal(d.activity, "run", "56 is a run");
  assert.equal(d.minutes, 35);
  assert.equal(d.caloriesBurned, 0, "the day's figure is not shared out by the clock: the phone estimates the run");
  assert.equal(d.kcalEntered, false);
  assert.equal(d.watch.type, "RUNNING");
});

test("each person has one private link; changing it stops the old one", async () => {
  reset();
  const first = await watchOp("watchLink", "aelson");
  assert.equal(first.ok, true);
  assert.match(first.key, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(first.lastSeen, null);
  assert.equal((await watchOp("watchLink", "aelson")).key, first.key, "asking again gives the same link");
  assert.notEqual((await watchOp("watchLink", "mibaby")).key, first.key);
  const changed = await watchOp("watchReset", "aelson");
  assert.notEqual(changed.key, first.key);
  assert.equal((await quiet(() => watchIn(first.key, { workouts: [] }))).status, 401, "the old link no longer works");
  assert.equal((await quiet(() => watchIn(changed.key, { workouts: [] }))).status, 200);
  assert.equal((await watchIn("short", {})).status, 401);
  assert.equal((await watchIn("x".repeat(32), {})).status, 401, "a key nobody has");
});

test("a delivery becomes exercise entries, once", async () => {
  reset();
  const { key } = await watchOp("watchLink", "aelson");
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const start = now - 3 * 3600 * 1000;
  const delivery = {
    timezone: "UTC",
    exercise: [{ type: "EXERCISE_TYPE_RUNNING", start_time: iso(start), end_time: iso(start + 40 * 60000), duration_seconds: 2400, metadata: { id: "hc-1" } }],
    active_calories: [{ calories: 180, start_time: iso(start), end_time: iso(start + 20 * 60000) }, { calories: 170, start_time: iso(start + 20 * 60000), end_time: iso(start + 40 * 60000) }],
  };
  const out = await quiet(() => watchIn(key, delivery));
  assert.deepEqual(out, { status: 200, body: { ok: true, workouts: 1, added: 1, updated: 0 } });
  assert.equal(DB.snapcal_exercise.length, 1);
  const row = DB.snapcal_exercise[0];
  assert.equal(row.owner, "aelson");
  assert.equal(row.id, workoutId("aelson", start));
  assert.match(row.id, /^[0-9a-zA-Z-]{1,64}$/, "an id the app's sync accepts");
  assert.equal(row.day, iso(start).slice(0, 10));
  assert.equal(row.data.activity, "run");
  assert.equal(row.data.minutes, 40);
  assert.equal(row.data.caloriesBurned, 350, "the readings inside the workout's time");
  assert.equal(row.data.kcalEntered, true);
  assert.equal(row.data.source, "watch");
  assert.equal(row.data.timestamp, start);
  assert.equal(row.data.name, "", "running is said in the app's own words");

  // the same delivery again (the phone's app resends, or overlaps): nothing is written to the log
  const stamp = row.updated_at;
  const again = await quiet(() => watchIn(key, delivery));
  assert.deepEqual(again.body, { ok: true, workouts: 1, added: 0, updated: 0 });
  assert.equal(DB.snapcal_exercise.length, 1);
  assert.equal(DB.snapcal_exercise[0].updated_at, stamp, "untouched, so the phone isn't told it changed");

  const link = await watchOp("watchLink", "aelson");
  assert.ok(link.lastSeen);
  assert.deepEqual(Object.keys(link.summary).sort(), ["added", "at", "workouts"], "the app is told when and how many, nothing else");
  // someone else's key never writes into this person's log
  const other = await watchOp("watchLink", "mibaby");
  await quiet(() => watchIn(other.key, delivery));
  assert.deepEqual(DB.snapcal_exercise.map((r) => r.owner).sort(), ["aelson", "mibaby"]);
  assert.notEqual(DB.snapcal_exercise[0].id, DB.snapcal_exercise[1].id);
});

test("a workout that arrives without calories gets them when the readings come later", async () => {
  reset();
  const { key } = await watchOp("watchLink", "aelson");
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const start = now - 2 * 3600 * 1000;
  const workout = { type: "Traditional Strength Training", start_time: iso(start), end_time: iso(start + 50 * 60000), duration_seconds: 3000 };
  await quiet(() => watchIn(key, { exercise: [workout] }));
  let row = DB.snapcal_exercise[0];
  assert.equal(row.data.caloriesBurned, 0, "no number from the watch: the phone will estimate it");
  assert.equal(row.data.kcalEntered, false);
  assert.equal(row.data.activity, "gym");
  assert.equal(row.data.name, "Traditional strength training");

  // the phone estimated it and synced that back
  row.data = { ...row.data, caloriesBurned: 240, kcalEntered: false };
  // the workout is sent again, still without calories: the phone's estimate stays
  await quiet(() => watchIn(key, { exercise: [workout] }));
  assert.equal(DB.snapcal_exercise[0].data.caloriesBurned, 240);

  // later the watch's calorie readings for that time arrive on their own
  const out = await quiet(() => watchIn(key, { active_calories: [{ calories: 300, start_time: iso(start), end_time: iso(start + 50 * 60000) }] }));
  assert.deepEqual(out.body, { ok: true, workouts: 0, added: 0, updated: 1 });
  row = DB.snapcal_exercise[0];
  assert.equal(row.data.caloriesBurned, 300, "the watch's own number replaces the estimate");
  assert.equal(row.data.kcalEntered, true);
  assert.equal(row.data.watch.kcal, 300);
  // and the workout sent once more with those readings on file changes nothing
  const before = row.updated_at;
  await quiet(() => watchIn(key, { exercise: [workout] }));
  assert.equal(DB.snapcal_exercise[0].updated_at, before);
  assert.equal(DB.snapcal_exercise.length, 1);
});

test("the link is reached through the sync endpoint, with the key and nothing else", async () => {
  reset();
  const { key } = await watchOp("watchLink", "aelson");
  assert.equal(watchKeyOf({ url: `/api/sync?watch=${key}`, headers: {} }), key);
  assert.equal(watchKeyOf({ url: "/api/sync", headers: { "x-api-key": key } }), key);
  assert.equal(watchKeyOf({ url: "/api/sync", query: { watch: key }, headers: {} }), key);
  assert.equal(watchKeyOf({ url: "/api/sync", headers: {} }), "");

  const now = Date.now();
  const body = { workouts: [{ type: "Run", start: new Date(now - 3600 * 1000).toISOString(), minutes: 30, kcal: 280 }] };
  const ok = mockRes();
  await quiet(() => syncHandler({ method: "POST", url: `/api/sync?watch=${key}`, headers: {}, body }, ok));
  assert.equal(ok.code, 200);
  assert.deepEqual(ok.body, { ok: true, workouts: 1, added: 1, updated: 0 });
  assert.equal(DB.snapcal_exercise[0].data.caloriesBurned, 280);

  const asText = mockRes();
  await quiet(() => syncHandler({ method: "POST", url: "/api/sync", headers: { "x-api-key": key }, body: JSON.stringify(body) }, asText));
  assert.equal(asText.code, 200, "the key in a header, the body as text");
  assert.equal(DB.snapcal_exercise.length, 1, "the same workout: still one entry");

  const bad = mockRes();
  await syncHandler({ method: "POST", url: `/api/sync?watch=${"z".repeat(32)}`, headers: {}, body }, bad);
  assert.equal(bad.code, 401);
  assert.deepEqual(Object.keys(bad.body).sort(), ["errorType", "message", "ok"]);

  const get = mockRes();
  await syncHandler({ method: "GET", url: `/api/sync?watch=${key}`, headers: {} }, get);
  assert.equal(get.code, 405, "opened in a browser, it says what the link is for and shows nothing");
  assert.equal(DB.snapcal_exercise.length, 1);
});

test("the phone estimates a watch workout that came without calories, and sends the number back", async () => {
  const store = await import("../js/store.js");
  store.setProfile({ weightKg: 78, heightCm: 178, age: 30, sex: "male" });
  const stamp = Date.now() - 60000;
  store.applyRemoteExercise({ id: "wt-abc", name: "", activity: "gym", minutes: 50, intensity: "moderate", caloriesBurned: 0, kcalEntered: false, timestamp: stamp, source: "watch", watch: { fp: "x", kcal: null } }, stamp);
  const got = store.allExerciseEntries().find((e) => e.id === "wt-abc");
  assert.ok(got.caloriesBurned > 0, "estimated like exercise logged by hand");
  assert.equal(got.kcalEntered, false);
  assert.ok(got.updatedAt > stamp, "newer than the server's copy, so the next sync sends it back");
  assert.equal(got.watch.fp, "x", "what the watch said is kept, so the same workout isn't taken for a new one");

  // one that came with the watch's own number is left exactly as it is
  store.applyRemoteExercise({ id: "wt-def", name: "", activity: "run", minutes: 30, intensity: "moderate", caloriesBurned: 310, kcalEntered: true, timestamp: stamp, source: "watch" }, stamp);
  const kept = store.allExerciseEntries().find((e) => e.id === "wt-def");
  assert.equal(kept.caloriesBurned, 310);
  assert.equal(kept.updatedAt, stamp);
  // and exercise logged by hand on another phone is not touched either
  store.applyRemoteExercise({ id: "by-hand", name: "", activity: "walk", minutes: 20, intensity: "easy", caloriesBurned: 0, kcalEntered: false, timestamp: stamp }, stamp);
  assert.equal(store.allExerciseEntries().find((e) => e.id === "by-hand").caloriesBurned, 0);
});

test("the watch screen's link and status", async () => {
  const { watchUrl, watchStatus } = await import("../js/ui/watch-link.js");
  assert.equal(watchUrl("AbC_-123", "https://boca0.example"), "https://boca0.example/api/sync?watch=AbC_-123");
  assert.equal(typeof watchStatus(null, "es"), "string");
  assert.notEqual(watchStatus({ lastSeen: "2026-12-24T19:05:00Z", summary: { added: 2 } }, "es"), watchStatus(null, "es"));
});
