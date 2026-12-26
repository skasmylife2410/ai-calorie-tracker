// api/_watch.js — the watch link: workouts a watch recorded arrive in Boca0's exercise log.
//
// A web app can't read a watch. Watches keep their data on the phone (Apple Health on an iPhone,
// Health Connect on Android, where Zepp, Samsung Health and the rest write), and only an app
// installed on the phone can read that. So each person gets a private link, and a small app on
// their phone that is allowed to read the phone's health data posts new workouts to it:
// "HC Webhook" on Android and "Health Webhook" on iPhone send the JSON read here; an iPhone
// Shortcut (or anything else) can send the simpler shape below.
//
// Reached through api/sync.js (there is no room for another endpoint):
//   POST /api/sync?watch=<key>            (or the key in an x-api-key header)   <- the phone's app
//     { exercise: [{ type, start_time, end_time, duration_seconds, metadata: { id } }],
//       active_calories: [{ calories, start_time, end_time }], timezone }       (HC Webhook)
//     { workouts: [{ type, start, end?, minutes?, kcal? }] }                    (simple shape)
//     { kcal: 412, steps: 8123 }      today's totals so far, as two numbers     (an iPhone Shortcut)
//       optional: date ("2026-12-26" or a time with its offset), kcal_yesterday, steps_yesterday
//   The link may carry the person's time zone (&tz=America/Chicago; the app adds it): it says
//   which day "today" is for a delivery that doesn't.
//   POST /api/sync { op: "watchLink" }    -> { ok, key, lastSeen, summary }      <- the app, signed in
//   POST /api/sync { op: "watchReset" }   -> the same, with a new key (the old link stops working)
//
// Two things are kept, both as entries in snapcal_exercise (the same rows the app writes), so
// they reach the phone with the next sync and count like exercise logged by hand:
//  - each workout (type and minutes);
//  - for each day, one "day" entry with the watch's steps and active calories for that day.
// The day's active calories are what the watch says the person burned by moving, workouts
// included, so on a day that has that figure the watch's workouts carry no calories of their
// own (they would be counted twice): they are marked `inDay` and show minutes only. The share of
// the burn that is added to the calorie budget is the person's own setting, as for any exercise.
// On a day with no figure from the watch, a workout's burn is the watch's own number when it
// gives one (or the active-calorie readings taken during it); with neither, the phone estimates
// it as it does for exercise logged by hand.

import { createHash, randomBytes } from "node:crypto";
import { select, insert, patch, restBase, restHeaders } from "./_rest.js";

const KEY_RE = /^[A-Za-z0-9_-]{20,64}$/;
const MAX_WORKOUTS = 40;          // per delivery
const MAX_BUCKETS = 1500;         // calorie readings kept (two days at most)
const KEEP_MS = 48 * 3600 * 1000; // how long a calorie reading is kept to price a workout that arrives later
const OLDEST_MS = 8 * 24 * 3600 * 1000; // a workout older than this is not taken (a first sync sends a week at most)
const MAX_DAY_READINGS = 60;      // a day's readings kept on its entry; past that they are folded into one

const fail = (errorType, message) => ({ ok: false, errorType, message });

// Health Connect names a workout's type by number (ExerciseSessionRecord.EXERCISE_TYPE_*), and
// that number is what arrives from Android: "56" is a run, "79" a walk.
const HC_TYPES = {
  0: "OTHER_WORKOUT", 2: "BADMINTON", 4: "BASEBALL", 5: "BASKETBALL", 8: "BIKING", 9: "BIKING_STATIONARY", 10: "BOOT_CAMP", 11: "BOXING",
  13: "CALISTHENICS", 14: "CRICKET", 16: "DANCING", 25: "ELLIPTICAL", 26: "EXERCISE_CLASS", 27: "FENCING", 28: "FOOTBALL_AMERICAN",
  29: "FOOTBALL_AUSTRALIAN", 31: "FRISBEE_DISC", 32: "GOLF", 33: "GUIDED_BREATHING", 34: "GYMNASTICS", 35: "HANDBALL",
  36: "HIGH_INTENSITY_INTERVAL_TRAINING", 37: "HIKING", 38: "ICE_HOCKEY", 39: "ICE_SKATING", 44: "MARTIAL_ARTS", 46: "PADDLING",
  47: "PARAGLIDING", 48: "PILATES", 50: "RACQUETBALL", 51: "ROCK_CLIMBING", 52: "ROLLER_HOCKEY", 53: "ROWING", 54: "ROWING_MACHINE",
  55: "RUGBY", 56: "RUNNING", 57: "RUNNING_TREADMILL", 58: "SAILING", 59: "SCUBA_DIVING", 60: "SKATING", 61: "SKIING", 62: "SNOWBOARDING",
  63: "SNOWSHOEING", 64: "SOCCER", 65: "SOFTBALL", 66: "SQUASH", 68: "STAIR_CLIMBING", 69: "STAIR_CLIMBING_MACHINE", 70: "STRENGTH_TRAINING",
  71: "STRETCHING", 72: "SURFING", 73: "SWIMMING_OPEN_WATER", 74: "SWIMMING_POOL", 75: "TABLE_TENNIS", 76: "TENNIS", 78: "VOLLEYBALL",
  79: "WALKING", 80: "WATER_POLO", 81: "WEIGHTLIFTING", 82: "WHEELCHAIR", 83: "YOGA",
};
/** A workout type as words: Health Connect's number becomes its name; anything else is kept as sent. */
export const typeName = (type) => {
  const s = String(type ?? "").trim();
  return /^\d{1,3}$/.test(s) && HC_TYPES[Number(s)] ? HC_TYPES[Number(s)] : s;
};

/** Boca0's activity for a watch's workout type ("EXERCISE_TYPE_RUNNING_TREADMILL", "Traditional Strength Training", "Fútbol"…). */
export function activityOf(type) {
  const s = String(type ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[_-]+/g, " ");
  if (/soccer|futbol|football(?! (american|australian))/.test(s)) return "soccer";
  if (/swim|natacion|nadar/.test(s)) return "swim";
  if (/bik|cycl|cicl|spinning|bici/.test(s)) return "cycling";
  if (/run|jog|correr|trote|carrera/.test(s)) return "run";
  if (/walk|hik|camin|sender/.test(s)) return "walk";
  if (/strength|weight|gym|pesas|fuerza|calisthen|hiit|interval|cross ?training|crossfit|functional|funcional|pilates|core|ellipt|eliptic|row|remo|stair|escal/.test(s)) return "gym";
  return "other";
}

/** A watch's workout type as a few readable words, or "" when it says nothing ("EXERCISE_TYPE_OTHER_WORKOUT", "56"). */
export function prettyType(type) {
  const s = String(type ?? "").replace(/^EXERCISE_TYPE_/i, "").replace(/^HKWorkoutActivityType/i, "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
  if (!s || /^\d+$/.test(s) || /^(other|other workout|unknown|workout)$/i.test(s)) return "";
  const text = s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40);
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}

/** A number out of whatever a phone sends: 312, "312", "312 kcal", "312,5". NaN when there is none. */
export function numberOf(v) {
  if (typeof v === "number") return v;
  const m = /-?\d+(?:[.,]\d+)?/.exec(String(v ?? ""));
  return m ? Number(m[0].replace(",", ".")) : NaN;
}

/**
 * A whole day's figure sent as one value, as an iPhone Shortcut does: 8123, "8123", "8123.0",
 * "412.337" (calories), and a phone that writes thousands its own way: "8,123", "8.123" (a
 * Spanish phone), "1,234.5", "1.234,5". Steps are whole numbers, so a lone group of three
 * digits is thousands; for calories it is thousands only while that is a believable day
 * ("1.234" is 1234, "412.337" is 412.337). NaN when there is no number.
 */
export function totalOf(v, kind) {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return NaN;
  const s = v.replace(/[^\d.,]/g, "");
  if (!/\d/.test(s)) return NaN;
  const dot = s.lastIndexOf(".");
  const comma = s.lastIndexOf(",");
  if (dot !== -1 && comma !== -1) { // both marks: the later one is the decimal mark
    const dec = Math.max(dot, comma);
    return Number(`${s.slice(0, dec).replace(/[.,]/g, "")}.${s.slice(dec + 1).replace(/[.,]/g, "")}`);
  }
  if (/^\d{1,3}([.,]\d{3})+$/.test(s)) {
    const whole = Number(s.replace(/[.,]/g, ""));
    const groups = s.split(/[.,]/).length - 1;
    if (kind === "steps" || groups > 1 || whole <= 9999) return whole;
  }
  return Number(s.replace(",", "."));
}

/** A time zone name this server knows ("America/Chicago"), or "". A link's "+" arrives as a space. */
export function zoneName(v) {
  const s = String(v ?? "").trim().replace(/ /g, "+");
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/.test(s) || s.length > 40) return "";
  try { new Intl.DateTimeFormat("en-US", { timeZone: s }); return s; } catch { return ""; }
}

/** How far a zone's clock is ahead of UTC at a moment, in ms (0 for no zone or one this server doesn't know). */
export function zoneOffsetMs(zone, ms) {
  if (!zone || zone === "UTC") return 0;
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms));
    const n = (type) => Number(parts.find((x) => x.type === type)?.value);
    return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) - Math.floor(ms / 1000) * 1000;
  } catch {
    return 0;
  }
}

/** Minutes from minutes, seconds, or a "1:02:30" / "45:10" duration. NaN when there is none. */
export function minutesOf(w) {
  const direct = numberOf(w.minutes ?? w.duration_min ?? w.durationMinutes);
  if (Number.isFinite(direct)) return direct;
  const sec = numberOf(w.duration_seconds ?? w.durationSeconds ?? w.seconds);
  if (Number.isFinite(sec)) return sec / 60;
  const d = w.duration;
  if (typeof d === "string" && /^\d+(:\d{1,2}){1,2}$/.test(d.trim())) {
    const parts = d.trim().split(":").map(Number);
    return parts.length === 3 ? parts[0] * 60 + parts[1] + parts[2] / 60 : parts[0] + parts[1] / 60;
  }
  const n = numberOf(d);
  return Number.isFinite(n) ? n / 60 : NaN; // a bare "duration" is seconds, as health apps give it
}

/** The calendar day a moment fell on where the person was: from the time's own offset, else the payload's time zone, else UTC. */
export function localDay(raw, ms, zone) {
  const s = String(raw ?? "");
  if (/^\d{4}-\d{2}-\d{2}T.*[+-]\d{2}:?\d{2}$/.test(s)) return s.slice(0, 10);
  if (zone && zone !== "UTC") {
    try { return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms)); } catch { /* not a zone this server knows */ }
  }
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * What a delivery holds, whatever sent it: workouts { type, start, end, minutes, kcal|null, rid, day }
 * and active-calorie readings [start, end, kcal]. Anything malformed, too old, in the future
 * or absurd is left out.
 */
export function parseWatch(body, now = Date.now(), { zone: linkZone = "" } = {}) {
  const zone = typeof body?.timezone === "string" ? body.timezone : typeof body?.tz === "string" ? body.tz : linkZone;
  const list = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? [v] : []);
  const when = (v) => {
    if (typeof v === "number") return v > 1e11 ? v : v * 1000; // ms, or seconds
    const t = Date.parse(String(v ?? ""));
    return Number.isNaN(t) ? NaN : t;
  };
  const workouts = [];
  for (const w of [...list(body?.exercise), ...list(body?.workouts), ...list(body?.exercises)].slice(0, MAX_WORKOUTS * 2)) {
    if (!w || typeof w !== "object") continue;
    const rawStart = w.start_time ?? w.start ?? w.startDate ?? w.start_date;
    const start = when(rawStart);
    if (!Number.isFinite(start) || start < now - OLDEST_MS || start > now + 3600 * 1000) continue;
    let minutes = minutesOf(w);
    let end = when(w.end_time ?? w.end ?? w.endDate ?? w.end_date);
    if (!Number.isFinite(minutes) && Number.isFinite(end)) minutes = (end - start) / 60000;
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 24 * 60) continue;
    if (!Number.isFinite(end) || end <= start) end = start + minutes * 60000;
    const kcal = numberOf(w.kcal ?? w.calories ?? w.active_calories ?? w.activeKcal ?? w.energy ?? w.active_energy);
    const type = typeName(String(w.type ?? w.name ?? w.activity ?? w.workout_type ?? "").slice(0, 80));
    workouts.push({
      type, start, end, minutes: Math.round(minutes),
      kcal: Number.isFinite(kcal) && kcal > 0 && kcal < 6000 ? Math.round(kcal) : null,
      rid: String(w.metadata?.id ?? w.id ?? "").slice(0, 80),
      day: localDay(rawStart, start, zone),
    });
    if (workouts.length >= MAX_WORKOUTS) break;
  }
  const buckets = [];
  for (const c of list(body?.active_calories).slice(0, MAX_BUCKETS * 2)) {
    const start = when(c?.start_time ?? c?.start);
    const end = when(c?.end_time ?? c?.end ?? c?.start_time ?? c?.start);
    const kcal = numberOf(c?.calories ?? c?.kcal);
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(kcal) || kcal <= 0 || kcal > 6000 || end < start || end < now - KEEP_MS) continue;
    buckets.push([start, end, Math.round(kcal * 10) / 10]);
  }
  // the day's totals: steps and active calories, each reading filed under the day it began on
  const days = {};
  const file = (items, valueOf, max, kind) => {
    for (const c of list(items).slice(0, 4000)) {
      const rawStart = c?.start_time ?? c?.start;
      const start = when(rawStart);
      const end = when(c?.end_time ?? c?.end ?? rawStart);
      const value = numberOf(valueOf(c));
      if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(value) || value <= 0 || value > max || end < start) continue;
      if (start < now - OLDEST_MS || start > now + 3600 * 1000 || end - start > 26 * 3600 * 1000) continue;
      const day = localDay(rawStart, start, zone);
      ((days[day] ??= { kcal: [], steps: [] })[kind]).push([start, end, Math.round(value * 10) / 10]);
    }
  };
  file(body?.active_calories, (c) => c?.calories ?? c?.kcal, 10000, "kcal");
  file(body?.steps, (c) => c?.count ?? c?.steps, 200000, "steps");

  // The day's totals so far as two plain numbers (an iPhone Shortcut: Health's sum for today).
  // Each is a reading from the start of that day to now, so a later one replaces an earlier one.
  const plain = (keys, from = body) => { for (const k of keys) { const v = from?.[k]; if (typeof v === "number" || typeof v === "string") return v; } return undefined; };
  const KCAL = ["kcal", "active_kcal", "activeKcal", "active_energy", "activeEnergy", "active_calories", "activeCalories", "calories", "energy", "calorias"];
  const STEPS = ["steps", "step_count", "stepCount", "pasos"];
  const rawAt = plain(["date", "day", "at", "time", "timestamp"]);
  const text = typeof rawAt === "string" ? rawAt.trim() : "";
  const bareDay = /^\d{4}-\d{2}-\d{2}$/.test(text);
  const at = bareDay || rawAt === undefined ? now : when(rawAt);
  const sent = Number.isFinite(at) && at <= now + 3600 * 1000 ? Math.min(at, now) : now;
  const stated = /([+-])(\d{2}):?(\d{2})$/.exec(text); // the time's own offset, when it has one
  const offset = stated && !bareDay ? (stated[1] === "-" ? -1 : 1) * (Number(stated[2]) * 60 + Number(stated[3])) * 60000 : zoneOffsetMs(zone, sent);
  const day = bareDay ? text : new Date(sent + offset).toISOString().slice(0, 10);
  const dayStart = Date.parse(`${day}T00:00:00Z`) - offset;
  const DAY = 24 * 3600 * 1000;
  const total = (value, max, kind, theDay, start, end) => {
    if (!Number.isFinite(value) || value <= 0 || value > max || !Number.isFinite(start) || start < now - OLDEST_MS || start > now + 3600 * 1000 || end <= start) return;
    ((days[theDay] ??= { kcal: [], steps: [] })[kind]).push([start, end, Math.round(value * 10) / 10]);
  };
  const untilNow = Math.min(Math.max(sent, dayStart + 60000), dayStart + DAY - 1000);
  total(totalOf(plain(KCAL), "kcal"), 10000, "kcal", day, dayStart, untilNow);
  total(totalOf(plain(STEPS), "steps"), 200000, "steps", day, dayStart, untilNow);
  // yesterday's final figures, if the Shortcut sends them too: what happened after its last run of the day
  const before = body?.yesterday && typeof body.yesterday === "object" ? body.yesterday : null;
  const dayBefore = new Date(Date.parse(`${day}T00:00:00Z`) - DAY).toISOString().slice(0, 10);
  total(totalOf(plain(["kcal_yesterday", "kcalYesterday", "yesterday_kcal"]) ?? plain(KCAL, before), "kcal"), 10000, "kcal", dayBefore, dayStart - DAY, dayStart - 1000);
  total(totalOf(plain(["steps_yesterday", "stepsYesterday", "yesterday_steps"]) ?? plain(STEPS, before), "steps"), 200000, "steps", dayBefore, dayStart - DAY, dayStart - 1000);
  return { workouts, buckets, days };
}

/**
 * The names in a delivery, never its values: each top-level key with what kind of thing it holds
 * and, for a list or an object, the keys of its first item. Kept with the link's last delivery so
 * a phone app whose format isn't known yet can be understood from what it sent.
 */
export function shapeOf(body) {
  const out = {};
  if (!body || typeof body !== "object") return out;
  const name = (k) => String(k).slice(0, 40);
  for (const k of Object.keys(body).slice(0, 16)) {
    const v = body[k];
    if (Array.isArray(v)) out[name(k)] = { list: v.length, keys: v[0] && typeof v[0] === "object" ? Object.keys(v[0]).slice(0, 16).map(name) : typeof v[0] };
    else if (v && typeof v === "object") out[name(k)] = { keys: Object.keys(v).slice(0, 16).map(name) };
    else out[name(k)] = typeof v;
  }
  return out;
}

/**
 * A day's total from its readings, however the watch's app cuts the day up. Readings that
 * follow one another are added. Readings that cover the same stretch are the same figure told
 * again (Zepp keeps one for the day and makes it longer as the day goes on): the one that
 * reaches later stands, and of two that end together, the larger.
 */
export function spanTotal(readings) {
  const kept = [];
  for (const r of [...readings].sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    const i = kept.findIndex((k) => {
      const shorter = Math.min(k[1] - k[0], r[1] - r[0]);
      if (shorter <= 0) return k[0] === r[0] && k[1] === r[1];
      return Math.min(k[1], r[1]) - Math.max(k[0], r[0]) > shorter * 0.5;
    });
    if (i === -1) kept.push(r);
    else if (r[1] > kept[i][1] || (r[1] === kept[i][1] && r[2] > kept[i][2])) kept[i] = r;
  }
  const total = kept.reduce((sum, r) => sum + r[2], 0);
  // a watch that reports by the minute: the day's readings are folded into one, so the entry stays small
  const folded = kept.length > MAX_DAY_READINGS ? [[Math.min(...kept.map((r) => r[0])), Math.max(...kept.map((r) => r[1])), Math.round(total * 10) / 10]] : kept;
  return { total, kept: folded };
}

/** The day entry's id: one per person per day. */
export const dayId = (owner, day) => `wd-${createHash("sha256").update(`${owner}|${day}`).digest("hex").slice(0, 32)}`;

/** The day's entry (the app's exercise shape, with no minutes): the watch's active calories and steps. */
export function dayEntryFor(owner, day, readings, now = Date.now()) {
  const kcal = spanTotal(readings.kcal ?? []);
  const steps = spanTotal(readings.steps ?? []);
  const all = [...kcal.kept, ...steps.kept];
  if (all.length === 0) return null;
  const burned = Math.round(kcal.total);
  const count = Math.round(steps.total);
  return {
    id: dayId(owner, day),
    kind: "day",
    source: "watch",
    name: "",
    activity: "other",
    minutes: 0,
    intensity: "moderate",
    caloriesBurned: burned,
    kcalEntered: true, // the watch's own figure: never re-estimated
    steps: count,
    timestamp: Math.min(...all.map((r) => r[0])) + 60000, // inside that day, wherever the phone is
    updatedAt: now,
    watch: { fp: `${burned}|${count}`, kcal: kcal.kept, steps: steps.kept },
  };
}

/**
 * What a workout burned according to the active-calorie readings taken during it. Only readings
 * that lie inside the workout count (a couple of minutes' slack at each end). A reading that
 * spans more than the workout says nothing about it: Zepp writes one figure for the whole day,
 * and a share of that by the clock gave a 35-minute run 7 kcal.
 */
const SLACK_MS = 2 * 60000;
export function kcalInside(start, end, buckets) {
  let sum = 0;
  for (const [bs, be, kcal] of buckets) {
    if (bs >= start - SLACK_MS && be <= end + SLACK_MS) sum += kcal;
  }
  return Math.round(sum);
}

/** Readings kept for later: the new ones and the stored ones, no repeats, the last two days, newest first. */
export function mergeBuckets(stored, fresh, now = Date.now()) {
  const seen = new Set();
  const out = [];
  for (const b of [...fresh, ...(Array.isArray(stored) ? stored : [])]) {
    if (!Array.isArray(b) || b.length < 3 || !(b[1] >= now - KEEP_MS)) continue;
    const k = `${b[0]}|${b[1]}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push([b[0], b[1], b[2]]);
  }
  return out.sort((a, b) => b[0] - a[0]).slice(0, MAX_BUCKETS);
}

/** The row's id: the same workout sent again lands on the same row (ids are letters, digits and hyphens). */
export const workoutId = (owner, start) => `wt-${createHash("sha256").update(`${owner}|${Math.round(start / 60000)}`).digest("hex").slice(0, 32)}`;

/** The exercise entry (the app's own shape) for one workout. */
export function entryFor(owner, w, kcal, now = Date.now()) {
  const activity = activityOf(w.type);
  const name = activity === "other" || activity === "gym" ? prettyType(w.type) : ""; // the app's own word for running, walking…
  return {
    id: workoutId(owner, w.start),
    name,
    activity,
    minutes: w.minutes,
    intensity: "moderate",
    caloriesBurned: kcal > 0 ? kcal : 0, // 0: the phone estimates it, as for exercise logged by hand
    kcalEntered: kcal > 0,
    timestamp: w.start,
    updatedAt: now,
    source: "watch",
    watch: { fp: `${w.start}|${w.end}|${w.minutes}|${kcal > 0 ? kcal : ""}|${w.type}`, rid: w.rid, type: w.type, kcal: kcal > 0 ? kcal : null },
  };
}

async function upsertRows(rows) {
  if (rows.length === 0) return;
  const res = await fetch(`${restBase()}/rest/v1/snapcal_exercise?on_conflict=id`, {
    method: "POST",
    headers: restHeaders({ Prefer: "resolution=merge-duplicates,return=minimal" }),
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`Supabase snapcal_exercise write failed (${res.status})`);
}

/** The time zone a link carries (&tz=America/Chicago), or "". */
export function watchZoneOf(req) {
  let fromUrl = "";
  try { fromUrl = new URL(req.url ?? "", "https://x").searchParams.get("tz") ?? ""; } catch { /* no usable url */ }
  return zoneName(req.query?.tz ?? fromUrl);
}

/** The key a request carries: ?watch=… in the link, or an x-api-key header. "" when there is none. */
export function watchKeyOf(req) {
  let fromUrl = "";
  try { fromUrl = new URL(req.url ?? "", "https://x").searchParams.get("watch") ?? ""; } catch { /* no usable url */ }
  const key = String(req.query?.watch ?? fromUrl ?? "").trim() || String(req.headers?.["x-api-key"] ?? req.headers?.["x-boca0-watch"] ?? "").trim();
  return key;
}

/** A delivery from the phone's app. Answers with what it did, never with anything about the person. */
export async function watchIn(key, body, { zone = "" } = {}) {
  if (!KEY_RE.test(key)) return { status: 401, body: fail("unauthorized", "This link isn't valid.") };
  const [link] = await select("snapcal_watch", { select: "owner,recent", key: `eq.${key}`, limit: "1" });
  if (!link) return { status: 401, body: fail("unauthorized", "This link isn't valid any more.") };
  const owner = link.owner;
  const now = Date.now();
  const { workouts, buckets, days } = parseWatch(body, now, { zone });
  const recent = mergeBuckets(link.recent, buckets, now);

  // what is already there: this delivery's workouts, and the last days' ones still waiting for their calories
  const since = new Date(now - KEEP_MS).toISOString().slice(0, 10);
  const ids = workouts.map((w) => workoutId(owner, w.start));
  const [byId, lately] = await Promise.all([
    ids.length ? select("snapcal_exercise", { select: "id,data", owner: `eq.${owner}`, id: `in.(${ids.join(",")})`, limit: "100" }) : [],
    select("snapcal_exercise", { select: "id,day,data", owner: `eq.${owner}`, day: `gte.${since}`, limit: "200" }),
  ]);
  const have = new Map(byId.map((r) => [r.id, r.data]));
  const stamp = new Date(now).toISOString();
  const rows = [];
  let added = 0;
  for (const w of workouts) {
    const kcal = w.kcal ?? kcalInside(w.start, w.end, recent);
    const entry = entryFor(owner, w, kcal, now);
    const old = have.get(entry.id);
    if (old?.watch?.fp === entry.watch.fp) continue; // sent before, nothing new about it
    if (old?.watch?.inDay) { entry.caloriesBurned = 0; entry.kcalEntered = true; entry.watch.inDay = true; } // its calories are in the day's figure
    if (old) {
      // sent before and now different (its calories arrived, or it was corrected on the watch):
      // a number the phone already estimated stays unless the watch now has its own
      if (!(kcal > 0) && old.caloriesBurned > 0) { entry.caloriesBurned = old.caloriesBurned; entry.kcalEntered = old.kcalEntered === true; }
    } else added += 1;
    rows.push({ owner, id: entry.id, day: w.day, data: entry, updated_at: stamp });
  }
  // a workout that came without calories gets them when the readings for its time arrive later
  const taken = new Set(rows.map((r) => r.id));
  for (const r of lately) {
    const d = r.data;
    if (taken.has(r.id) || d?.source !== "watch" || d.kind === "day" || d.watch?.inDay || d.watch?.kcal || !(d.timestamp > 0) || !(d.minutes > 0)) continue;
    const kcal = kcalInside(d.timestamp, d.timestamp + d.minutes * 60000, recent);
    if (!(kcal > 0)) continue;
    const parts = String(d.watch?.fp ?? "").split("|");
    const fp = parts.length >= 5 ? [parts[0], parts[1], parts[2], kcal, parts.slice(4).join("|")].join("|") : `${d.timestamp}|||${kcal}|`;
    rows.push({ owner, id: r.id, day: r.day, data: { ...d, caloriesBurned: kcal, kcalEntered: true, updatedAt: now, watch: { ...d.watch, fp, kcal } }, updated_at: stamp });
  }
  // the days this delivery says something about: their entry, and their workouts
  // (a workout's own day is looked at too: it may already have its figure from an earlier delivery)
  const dayKeys = [...new Set([...Object.keys(days), ...workouts.map((w) => w.day)])].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 16);
  let dayRows = 0;
  const saved = []; // what each day now stands at, told back to the sender (the numbers it sent, added up)
  if (dayKeys.length) {
    const there = await select("snapcal_exercise", { select: "id,day,data", owner: `eq.${owner}`, day: `in.(${dayKeys.join(",")})`, limit: "500" });
    const withFigure = new Set();
    for (const day of dayKeys) {
      const old = there.find((r) => r.id === dayId(owner, day))?.data;
      const entry = dayEntryFor(owner, day, {
        kcal: [...(old?.watch?.kcal ?? []), ...(days[day]?.kcal ?? [])],
        steps: [...(old?.watch?.steps ?? []), ...(days[day]?.steps ?? [])],
      }, now);
      if (!entry) continue;
      if (entry.caloriesBurned > 0) withFigure.add(day);
      if (days[day]) saved.push({ day, kcal: entry.caloriesBurned, steps: entry.steps });
      if (old?.watch?.fp === entry.watch.fp) continue; // nothing new about that day
      rows.push({ owner, id: entry.id, day, data: entry, updated_at: stamp });
      dayRows += 1;
    }
    // On a day with the watch's own figure, its workouts are inside that figure: they keep their
    // minutes and carry no calories of their own.
    const inDay = (d) => ({ ...d, caloriesBurned: 0, kcalEntered: true, updatedAt: now, watch: { ...d.watch, inDay: true } });
    for (const r of rows) {
      if (withFigure.has(r.day) && r.data.source === "watch" && r.data.kind !== "day") r.data = inDay(r.data);
    }
    const writing = new Set(rows.map((r) => r.id));
    for (const r of there) {
      const d = r.data;
      if (writing.has(r.id) || !withFigure.has(r.day) || d?.source !== "watch" || d.kind === "day") continue;
      if (d.watch?.inDay === true && !(d.caloriesBurned > 0)) continue; // already so
      rows.push({ owner, id: r.id, day: r.day, data: inDay(d), updated_at: stamp });
    }
  }
  await upsertRows(rows);
  const understood = workouts.length > 0 || buckets.length > 0 || saved.length > 0;
  const summary = { at: stamp, workouts: workouts.length, added, updated: rows.length - added, days: dayRows, readings: buckets.length, types: [...new Set(workouts.map((w) => w.type))].slice(0, 6), keys: Object.keys(body ?? {}).slice(0, 20), shape: shapeOf(body), understood };
  await patch("snapcal_watch", { owner: `eq.${owner}` }, { last_seen: stamp, summary, recent });
  console.log("[watch]", JSON.stringify({ who: owner, workouts: workouts.length, added, updated: rows.length - added, days: dayRows, readings: buckets.length, keys: summary.keys, understood }));
  const out = { ok: true, workouts: workouts.length, added, updated: rows.length - added };
  if (saved.length) out.days = saved.sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, 3);
  // someone setting up a Shortcut sees this reply on their screen: say so when nothing could be read
  if (!understood) out.message = "Nothing in that could be read. Send today's totals as numbers, for example {\"kcal\": 412, \"steps\": 8123}.";
  return { status: 200, body: out };
}

/** The signed-in person's own link: made the first time it's asked for; "watchReset" replaces it. */
export async function watchOp(op, owner) {
  const fresh = () => randomBytes(24).toString("base64url");
  let [link] = await select("snapcal_watch", { select: "key,last_seen,summary", owner: `eq.${owner}`, limit: "1" });
  if (!link) {
    link = { key: fresh(), last_seen: null, summary: null };
    await insert("snapcal_watch", { owner, key: link.key });
  } else if (op === "watchReset") {
    link = { key: fresh(), last_seen: link.last_seen, summary: link.summary };
    await patch("snapcal_watch", { owner: `eq.${owner}` }, { key: link.key });
  }
  const s = link.summary;
  return { ok: true, key: link.key, lastSeen: link.last_seen ?? null, summary: s ? { at: s.at, workouts: s.workouts ?? 0, added: s.added ?? 0 } : null };
}
