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

const { spanTotal, dayId, dayEntryFor, typeName, activityOf, prettyType, numberOf, minutesOf, localDay, parseWatch, kcalInside, mergeBuckets, workoutId, watchIn, watchOp, watchKeyOf, watchZoneOf, totalOf, zoneName, zoneOffsetMs, shapeOf } = await import("../api/_watch.js");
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
  assert.deepEqual(hc.days, { "2026-12-24": { kcal: [[Date.parse("2026-12-24T12:00:00Z"), Date.parse("2026-12-24T12:20:00Z"), 120.4]], steps: [] }, "2026-12-20": { kcal: [[Date.parse("2026-12-20T12:00:00Z"), Date.parse("2026-12-20T12:20:00Z"), 80]], steps: [] } }, "each reading is filed under the day it began on, where the person was");

  const simple = parseWatch({ workouts: [{ type: "Traditional Strength Training", start: "2026-12-24T18:00:00-05:00", minutes: "55", kcal: "310 kcal" }] }, NOW + 5 * 3600 * 1000);
  assert.equal(simple.workouts.length, 1);
  assert.equal(simple.workouts[0].minutes, 55);
  assert.equal(simple.workouts[0].kcal, 310);
  assert.equal(simple.workouts[0].end - simple.workouts[0].start, 55 * 60000, "no end given: start plus the minutes");
  assert.deepEqual(parseWatch(null, NOW), { workouts: [], buckets: [], days: {} });
  assert.deepEqual(parseWatch({ exercise: "x", active_calories: "lots", steps: "many" }, NOW), { workouts: [], buckets: [], days: {} });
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

test("a day's total, however the watch's app cuts the day up", () => {
  const t = (hm) => Date.parse(`2026-12-24T${hm}:00Z`);
  assert.equal(spanTotal([]).total, 0);
  // one figure for the day that grows as the day goes on (Zepp): the latest stands, they are not added
  assert.equal(spanTotal([[t("08:00"), t("15:00"), 173.6], [t("08:00"), t("18:00"), 250], [t("08:00"), t("12:00"), 90]]).total, 250);
  // pieces that follow one another are added
  assert.equal(spanTotal([[t("08:00"), t("15:00"), 173.6], [t("15:00"), t("18:00"), 76.4]]).total, 250);
  // the same piece told twice counts once; of two that end together, the larger
  assert.equal(spanTotal([[t("08:00"), t("15:00"), 173.6], [t("08:00"), t("15:00"), 173.6], [t("08:00"), t("15:00"), 180]]).total, 180);
  // a small piece inside a figure that already covers it adds nothing
  assert.equal(spanTotal([[t("08:00"), t("15:00"), 173.6], [t("14:00"), t("15:00"), 20]]).total, 173.6);
  // a watch that reports by the minute: added up, and folded into one reading so the entry stays small
  const minutes = Array.from({ length: 300 }, (_, i) => [t("08:00") + i * 60000, t("08:00") + (i + 1) * 60000, 1.5]);
  const folded = spanTotal(minutes);
  assert.equal(folded.total, 450);
  assert.deepEqual(folded.kept, [[t("08:00"), t("13:00"), 450]]);
  assert.equal(spanTotal([...folded.kept, [t("09:00"), t("09:01"), 1.5], [t("13:00"), t("13:01"), 2]]).total, 452, "a minute it already has adds nothing; a new one does");

  const entry = dayEntryFor("aelson", "2026-12-24", { kcal: [[t("08:00"), t("18:00"), 319.4]], steps: [[t("08:00"), t("18:00"), 8000]] }, NOW);
  assert.equal(entry.id, dayId("aelson", "2026-12-24"));
  assert.match(entry.id, /^[0-9a-zA-Z-]{1,64}$/);
  assert.equal(entry.kind, "day");
  assert.equal(entry.caloriesBurned, 319);
  assert.equal(entry.steps, 8000);
  assert.equal(entry.minutes, 0, "a day is not a session");
  assert.equal(entry.kcalEntered, true, "the watch's own figure is never re-estimated");
  assert.equal(entry.timestamp, t("08:00") + 60000, "inside that day");
  assert.equal(dayEntryFor("aelson", "2026-12-24", { kcal: [], steps: [] }, NOW), null);
});

test("what Zepp really sends: numbered types, and one calorie figure and one step count for the day", async () => {
  reset();
  const { key } = await watchOp("watchLink", "aelson");
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const dayStart = now - 15 * 3600 * 1000;
  const day = iso(dayStart).slice(0, 10);
  const run = now - 8 * 3600 * 1000;
  const runDay = iso(run).slice(0, 10);
  const first = await quiet(() => watchIn(key, {
    timestamp: iso(now), app_version: "1.9.40", timezone: "UTC",
    steps: [{ count: 6100, start_time: iso(dayStart), end_time: iso(now - 3600 * 1000) }],
    active_calories: [{ calories: 173.6, start_time: iso(dayStart), end_time: iso(now - 3600 * 1000) }],
    total_calories: [{ calories: 1900, start_time: iso(dayStart), end_time: iso(now - 3600 * 1000) }],
    exercise: [{ type: "56", start_time: iso(run), end_time: iso(run + 35 * 60000), duration_seconds: 2111, metadata: { id: "a271" } }],
  }));
  assert.equal(first.status, 200);
  assert.equal(first.body.workouts, 1);
  const byKind = () => ({ day: DB.snapcal_exercise.find((r) => r.id === dayId("aelson", day))?.data, run: DB.snapcal_exercise.find((r) => r.id === workoutId("aelson", run))?.data });
  let got = byKind();
  assert.equal(got.day.caloriesBurned, 174, "the watch's active calories for the day");
  assert.equal(got.day.steps, 6100);
  assert.equal(got.run.activity, "run", "56 is a run");
  assert.equal(got.run.minutes, 35);
  assert.equal(got.run.watch.type, "RUNNING");
  if (runDay === day) {
    assert.equal(got.run.caloriesBurned, 0, "the run is inside the day's figure: no calories of its own");
    assert.equal(got.run.kcalEntered, true, "and nothing re-estimates it");
    assert.equal(got.run.watch.inDay, true);
  }

  // later the same day: the day's figure has grown; the run is not sent again
  const dayStamp = DB.snapcal_exercise.find((r) => r.id === dayId("aelson", day)).updated_at;
  await new Promise((r) => setTimeout(r, 5));
  await quiet(() => watchIn(key, {
    steps: [{ count: 8000, start_time: iso(dayStart), end_time: iso(now) }],
    active_calories: [{ calories: 319, start_time: iso(dayStart), end_time: iso(now) }],
  }));
  got = byKind();
  assert.equal(got.day.caloriesBurned, 319, "the later figure replaces the earlier one, it is not added to it");
  assert.equal(got.day.steps, 8000);
  assert.notEqual(DB.snapcal_exercise.find((r) => r.id === dayId("aelson", day)).updated_at, dayStamp, "so the phone is told");
  assert.equal(DB.snapcal_exercise.filter((r) => r.data.kind === "day" && r.day === day).length, 1, "still one entry for the day");

  // the same figures again: nothing is written
  const before = JSON.stringify(DB.snapcal_exercise);
  await quiet(() => watchIn(key, { steps: [{ count: 8000, start_time: iso(dayStart), end_time: iso(now) }], active_calories: [{ calories: 319, start_time: iso(dayStart), end_time: iso(now) }] }));
  assert.equal(JSON.stringify(DB.snapcal_exercise), before);

  // a phone on an older version estimated the run and sent that back: the next delivery puts it right
  if (runDay === day) {
    const row = DB.snapcal_exercise.find((r) => r.id === workoutId("aelson", run));
    row.data = { ...row.data, caloriesBurned: 391, kcalEntered: false };
    await quiet(() => watchIn(key, { active_calories: [{ calories: 330, start_time: iso(dayStart), end_time: iso(now + 60000) }] }));
    got = byKind();
    assert.equal(got.day.caloriesBurned, 330);
    assert.equal(got.run.caloriesBurned, 0, "counted once, inside the day");
    // a new workout on a day that already has its figure, in a delivery that says nothing new about the day
    const walk = now - 2 * 3600 * 1000;
    if (iso(walk).slice(0, 10) === day) {
      await quiet(() => watchIn(key, { exercise: [{ type: "79", start_time: iso(walk), end_time: iso(walk + 30 * 60000), duration_seconds: 1800 }] }));
      const w = DB.snapcal_exercise.find((r) => r.id === workoutId("aelson", walk)).data;
      assert.equal(w.activity, "walk");
      assert.equal(w.caloriesBurned, 0);
      assert.equal(w.watch.inDay, true);
    }
  }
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
  // a workout that comes with its own calories, and nothing about the day as a whole
  const delivery = { timezone: "UTC", exercise: [{ type: "EXERCISE_TYPE_RUNNING", start_time: iso(start), end_time: iso(start + 40 * 60000), duration_seconds: 2400, calories: 350, metadata: { id: "hc-1" } }] };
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
  assert.equal(row.data.caloriesBurned, 350, "the watch's own number for the workout");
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

test("a workout with no calories is estimated by the phone until the day's figure arrives, then it sits inside that", async () => {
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
  assert.equal(row.data.watch.inDay, undefined);
  assert.equal(row.data.activity, "gym");
  assert.equal(row.data.name, "Traditional strength training");

  // the phone estimated it and synced that back
  row.data = { ...row.data, caloriesBurned: 240, kcalEntered: false };
  // the workout is sent again, still without calories: the phone's estimate stays
  await quiet(() => watchIn(key, { exercise: [workout] }));
  assert.equal(DB.snapcal_exercise[0].data.caloriesBurned, 240);

  // later the watch's active calories for that day arrive: the day gets its line, the workout goes inside it
  const out = await quiet(() => watchIn(key, { active_calories: [{ calories: 300, start_time: iso(start), end_time: iso(start + 50 * 60000) }] }));
  assert.equal(out.status, 200);
  const day = DB.snapcal_exercise.find((r) => r.data.kind === "day");
  assert.equal(day.data.caloriesBurned, 300);
  row = DB.snapcal_exercise.find((r) => r.id === workoutId("aelson", start));
  if (row.day === day.day) {
    assert.equal(row.data.caloriesBurned, 0, "counted once: in the day's line");
    assert.equal(row.data.kcalEntered, true);
    assert.equal(row.data.watch.inDay, true);
    assert.equal(row.data.minutes, 50, "its minutes stay");
    // and the workout sent once more changes nothing
    const before = JSON.stringify(DB.snapcal_exercise);
    await quiet(() => watchIn(key, { exercise: [workout] }));
    assert.equal(JSON.stringify(DB.snapcal_exercise), before);
  }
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
  // one whose calories are inside the watch's figure for the day is not estimated: that would count it twice
  store.applyRemoteExercise({ id: "wt-in", name: "", activity: "run", minutes: 35, intensity: "moderate", caloriesBurned: 0, kcalEntered: true, timestamp: stamp, source: "watch", watch: { fp: "y", inDay: true } }, stamp);
  assert.equal(store.allExerciseEntries().find((e) => e.id === "wt-in").caloriesBurned, 0);
  // the day's own line: the watch's figure as it came, counted in the day's burn, and not as a session
  store.applyRemoteExercise({ id: "wd-day", kind: "day", name: "", activity: "other", minutes: 0, intensity: "moderate", caloriesBurned: 319, kcalEntered: true, steps: 8000, timestamp: stamp, source: "watch" }, stamp);
  assert.equal(store.allExerciseEntries().find((e) => e.id === "wd-day").caloriesBurned, 319);
  const energy = store.dayEnergy(new Date(stamp));
  assert.ok(energy.burned >= 319, "the watch's active calories are in the day's burn");
  const summary = store.daySummary(new Date(stamp));
  assert.equal(summary.sessions, store.exerciseForDay(new Date(stamp)).filter((e) => e.kind !== "day").length, "a day's total is not a workout");
  assert.equal(summary.burned, Math.round(store.exerciseForDay(new Date(stamp)).reduce((n, e) => n + (e.caloriesBurned || 0), 0)));
  // and exercise logged by hand on another phone is not touched either
  store.applyRemoteExercise({ id: "by-hand", name: "", activity: "walk", minutes: 20, intensity: "easy", caloriesBurned: 0, kcalEntered: false, timestamp: stamp }, stamp);
  assert.equal(store.allExerciseEntries().find((e) => e.id === "by-hand").caloriesBurned, 0);
});

test("the watch screen's link and status", async () => {
  const { watchUrl, watchStatus, phoneZone } = await import("../js/ui/watch-link.js");
  assert.equal(watchUrl("AbC_-123", "https://boca0.example", ""), "https://boca0.example/api/sync?watch=AbC_-123");
  // the link carries the phone's time zone, and the server reads it back as the same zone
  const link = watchUrl("AbC_-123", "https://boca0.example", "America/Argentina/Buenos_Aires");
  assert.equal(link, "https://boca0.example/api/sync?watch=AbC_-123&tz=America/Argentina/Buenos_Aires");
  assert.equal(watchZoneOf({ url: link.replace("https://boca0.example", ""), headers: {} }), "America/Argentina/Buenos_Aires");
  assert.equal(watchKeyOf({ url: link.replace("https://boca0.example", ""), headers: {} }), "AbC_-123");
  assert.equal(watchUrl("k", "https://x", phoneZone()), `https://x/api/sync?watch=k${phoneZone() ? `&tz=${phoneZone()}` : ""}`);
  assert.equal(zoneName(phoneZone()), phoneZone(), "this machine's own zone passes the server's check");
  // the iPhone steps build a Shortcut: every step has its words in both languages
  const { readFile } = await import("node:fs/promises");
  for (const lang of ["es", "en"]) {
    const words = JSON.parse(await readFile(new URL(`../i18n/${lang}.json`, import.meta.url), "utf8")).watch;
    for (let i = 1; i <= 6; i++) assert.ok(words[`ios${i}`]?.length > 20, `${lang} ios${i}`);
    assert.match(words.ios4, /<b>kcal<\/b>/, "the field's name is the one the server reads");
    assert.match(words.ios5, /<b>steps<\/b>/);
    assert.ok(words.iosNote?.length > 20);
    assert.equal(words.getIos, undefined, "no paid iPhone app is pointed to");
  }
  assert.equal(typeof watchStatus(null, "es"), "string");
  assert.notEqual(watchStatus({ lastSeen: "2026-12-24T19:05:00Z", summary: { added: 2 } }, "es"), watchStatus(null, "es"));
});

test("the group's page counts a watch day once, and not as a workout", async () => {
  const { burnOf } = await import("../api/compare.js");
  const body = { weightKg: 78, heightCm: 178, age: 30, sex: "male" };
  assert.equal(burnOf({ kind: "day", activity: "other", minutes: 0, caloriesBurned: 319, kcalEntered: true }, body), 319);
  assert.equal(burnOf({ activity: "run", minutes: 35, intensity: "moderate", caloriesBurned: 0, kcalEntered: true, watch: { inDay: true } }, body), 0, "a workout inside the day's figure is not estimated again");
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../api/compare.js", import.meta.url), "utf8");
  assert.match(src, /if \(x\.data\?\.kind !== "day"\) d\.sessions \+= 1;/);
});

// ---- an iPhone Shortcut: the day's totals so far, as two plain numbers --------------------

test("a day's total sent as one value is read however the phone writes numbers", () => {
  assert.equal(totalOf(8123, "steps"), 8123);
  assert.equal(totalOf("8123", "steps"), 8123);
  assert.equal(totalOf("8123.0", "steps"), 8123);
  assert.equal(totalOf("8,123", "steps"), 8123, "an English phone's thousands");
  assert.equal(totalOf("8.123", "steps"), 8123, "a Spanish phone's thousands");
  assert.equal(totalOf("12 345 pasos", "steps"), 12345);
  assert.equal(totalOf("1.234.567", "steps"), 1234567);
  assert.equal(totalOf(412.337, "kcal"), 412.337);
  assert.equal(totalOf("412.337", "kcal"), 412.337, "three decimals, not four hundred thousand");
  assert.equal(totalOf("412,3 kcal", "kcal"), 412.3);
  assert.equal(totalOf("1.234", "kcal"), 1234, "a very active day on a Spanish phone");
  assert.equal(totalOf("1,234.5", "kcal"), 1234.5);
  assert.equal(totalOf("1.234,5", "kcal"), 1234.5);
  for (const junk of ["", "many", null, undefined, {}, [412], true]) assert.ok(Number.isNaN(totalOf(junk, "kcal")), `no number in ${JSON.stringify(junk)}`);
});

test("the link's time zone says which day it is where the person is", () => {
  assert.equal(zoneName("America/Chicago"), "America/Chicago");
  assert.equal(zoneName("America/Argentina/Buenos_Aires"), "America/Argentina/Buenos_Aires");
  assert.equal(zoneName("Etc/GMT 5"), "Etc/GMT+5", "a + in a link arrives as a space");
  for (const bad of ["", "Mars/Olympus", "America/Chicago; drop", "../etc", "x".repeat(60), null]) assert.equal(zoneName(bad), "", `not a zone: ${bad}`);
  assert.equal(watchZoneOf({ url: "/api/sync?watch=k&tz=America/Bogota", headers: {} }), "America/Bogota");
  assert.equal(watchZoneOf({ url: "/api/sync?watch=k&tz=America%2FBogota", headers: {} }), "America/Bogota");
  assert.equal(watchZoneOf({ url: "/api/sync?watch=k", query: { tz: "Europe/Madrid" }, headers: {} }), "Europe/Madrid");
  assert.equal(watchZoneOf({ url: "/api/sync?watch=k", headers: {} }), "");
  assert.equal(zoneOffsetMs("America/Bogota", NOW), -5 * 3600 * 1000);
  assert.equal(zoneOffsetMs("Asia/Kolkata", NOW), 5.5 * 3600 * 1000);
  assert.equal(zoneOffsetMs("", NOW), 0);
  assert.equal(zoneOffsetMs("Nowhere/Land", NOW), 0);
});

test("an iPhone Shortcut's two numbers become the day's readings, from the start of her day until now", () => {
  // 20:00 UTC on the 24th is 15:00 in Bogotá
  const day0 = Date.parse("2026-12-24T05:00:00Z"); // midnight there
  const a = parseWatch({ kcal: 412.337, steps: 8123 }, NOW, { zone: "America/Bogota" });
  assert.deepEqual(a, { workouts: [], buckets: [], days: { "2026-12-24": { kcal: [[day0, NOW, 412.3]], steps: [[day0, NOW, 8123]] } } });
  // late in the evening there it is already tomorrow in UTC: still her own day
  const late = Date.parse("2026-12-25T03:30:00Z"); // 22:30 on the 24th in Bogotá
  assert.deepEqual(Object.keys(parseWatch({ kcal: 600 }, late, { zone: "America/Bogota" }).days), ["2026-12-24"]);
  assert.deepEqual(Object.keys(parseWatch({ kcal: 600 }, late).days), ["2026-12-25"], "no zone anywhere: the UTC day");
  assert.deepEqual(Object.keys(parseWatch({ kcal: 600, timezone: "Asia/Tokyo" }, late, { zone: "America/Bogota" }).days), ["2026-12-25"], "the delivery's own zone comes first");
  // only one of the two, text instead of numbers, other names
  assert.deepEqual(parseWatch({ steps: "8.123" }, NOW, { zone: "America/Bogota" }).days, { "2026-12-24": { kcal: [], steps: [[day0, NOW, 8123]] } });
  assert.deepEqual(parseWatch({ activeEnergy: "412,3 kcal", pasos: "8123" }, NOW, { zone: "America/Bogota" }).days, { "2026-12-24": { kcal: [[day0, NOW, 412.3]], steps: [[day0, NOW, 8123]] } });
  // a date of its own: the time with its offset, or just the day
  const withOffset = parseWatch({ kcal: 300, date: "2026-12-24T09:15:00-06:00" }, NOW);
  assert.deepEqual(withOffset.days, { "2026-12-24": { kcal: [[Date.parse("2026-12-24T06:00:00Z"), Date.parse("2026-12-24T15:15:00Z"), 300]], steps: [] } });
  const bare = parseWatch({ kcal: 512, steps: 9000, date: "2026-12-23" }, NOW, { zone: "America/Bogota" });
  assert.deepEqual(bare.days, { "2026-12-23": { kcal: [[day0 - 864e5, day0 - 1000, 512]], steps: [[day0 - 864e5, day0 - 1000, 9000]] } }, "a past day: its whole length");
  // yesterday's final figures along with today's
  const both = parseWatch({ kcal: 100, steps: 2000, kcal_yesterday: 640, steps_yesterday: 11000 }, NOW, { zone: "America/Bogota" });
  assert.deepEqual(both.days["2026-12-23"], { kcal: [[day0 - 864e5, day0 - 1000, 640]], steps: [[day0 - 864e5, day0 - 1000, 11000]] });
  assert.deepEqual(parseWatch({ kcal: 100, yesterday: { kcal: 640, steps: 11000 } }, NOW, { zone: "America/Bogota" }).days["2026-12-23"], both.days["2026-12-23"]);
  // nonsense is left out
  for (const junk of [{ kcal: 0 }, { kcal: -40 }, { kcal: 50000 }, { steps: 900000 }, { kcal: "none" }, { kcal: 300, date: "2026-11-01" }, { kcal: 300, date: "2027-03-01" }]) {
    assert.deepEqual(parseWatch(junk, NOW, { zone: "America/Bogota" }).days, {}, JSON.stringify(junk));
  }
  // and the Android app's lists are still lists, not totals
  const android = parseWatch({ timezone: "America/Bogota", steps: [{ count: 500, start_time: "2026-12-24T08:00:00-05:00", end_time: "2026-12-24T09:00:00-05:00" }], active_calories: [] }, NOW);
  assert.deepEqual(android.days, { "2026-12-24": { kcal: [], steps: [[Date.parse("2026-12-24T13:00:00Z"), Date.parse("2026-12-24T14:00:00Z"), 500]] } });
});

test("a Shortcut's deliveries through the day: one line for the day, the latest total stands", async () => {
  reset();
  const { key } = await watchOp("watchLink", "mibaby");
  const now = Date.now();
  const zone = "America/Bogota";
  const today = new Date(now + zoneOffsetMs(zone, now)).toISOString().slice(0, 10);
  const post = async (body) => { const res = mockRes(); await quiet(() => syncHandler({ method: "POST", url: `/api/sync?watch=${key}&tz=${zone}`, headers: {}, body }, res)); return res; };

  const first = await post({ kcal: 120.6, steps: 2400 });
  assert.equal(first.code, 200);
  assert.deepEqual(first.body, { ok: true, workouts: 0, added: 0, updated: 1, days: [{ day: today, kcal: 121, steps: 2400 }] });
  assert.equal(DB.snapcal_exercise.length, 1);
  const row = DB.snapcal_exercise[0];
  assert.equal(row.owner, "mibaby");
  assert.equal(row.day, today);
  assert.equal(row.id, dayId("mibaby", today));
  assert.equal(row.data.kind, "day");
  assert.equal(row.data.source, "watch");
  assert.equal(row.data.caloriesBurned, 121);
  assert.equal(row.data.steps, 2400);
  assert.equal(new Date(row.data.timestamp + zoneOffsetMs(zone, now)).toISOString().slice(0, 10), today, "its time is inside her day");

  // later the same day: more of both; the same line, the new totals (not the two added up)
  await new Promise((r) => setTimeout(r, 5));
  const second = await post({ kcal: 388, steps: 7900 });
  assert.deepEqual(second.body.days, [{ day: today, kcal: 388, steps: 7900 }]);
  assert.equal(DB.snapcal_exercise.length, 1);
  assert.equal(DB.snapcal_exercise[0].data.caloriesBurned, 388);
  assert.equal(DB.snapcal_exercise[0].data.steps, 7900);

  // only the calories this time (the steps action failed, say): the steps stay
  await new Promise((r) => setTimeout(r, 5));
  await post({ kcal: 402 });
  assert.equal(DB.snapcal_exercise[0].data.caloriesBurned, 402);
  assert.equal(DB.snapcal_exercise[0].data.steps, 7900);

  // the same numbers again change nothing
  await new Promise((r) => setTimeout(r, 5));
  const stamp = DB.snapcal_exercise[0].updated_at;
  const again = await post({ kcal: 402 });
  assert.equal(again.body.updated, 0);
  assert.equal(DB.snapcal_exercise[0].updated_at, stamp);

  // what is kept about the delivery: the names in it, never the numbers
  const link = DB.snapcal_watch[0];
  assert.deepEqual(link.summary.shape, { kcal: "number" });
  assert.equal(link.summary.understood, true);
  assert.ok(!JSON.stringify(link.summary).includes("402"));

  // something that can't be read says so to whoever is setting the Shortcut up, and changes nothing
  const lost = await post({ energia: "mucha" });
  assert.equal(lost.code, 200);
  assert.match(lost.body.message, /kcal/);
  assert.equal(DB.snapcal_exercise[0].data.caloriesBurned, 402);
  assert.equal(DB.snapcal_watch[0].summary.understood, false);
  assert.deepEqual(DB.snapcal_watch[0].summary.shape, { energia: "string" });
});

test("the names in a delivery are kept, never its values", () => {
  const shape = shapeOf({ timezone: "America/Bogota", data: { metrics: [{ name: "secret-1" }], workouts: [] }, exercise: [{ type: "56", start_time: "x", metadata: { id: "secret-2" } }], steps: [], kcal: 412, note: "secret-3" });
  assert.deepEqual(shape, { timezone: "string", data: { keys: ["metrics", "workouts"] }, exercise: { list: 1, keys: ["type", "start_time", "metadata"] }, steps: { list: 0, keys: "undefined" }, kcal: "number", note: "string" });
  assert.ok(!JSON.stringify(shape).includes("secret"));
  assert.deepEqual(shapeOf(null), {});
  assert.deepEqual(shapeOf("text"), {});
});
