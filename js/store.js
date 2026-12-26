// store.js — localStorage data layer for FoodEntry / WaterEntry / UserProfile / SavedFood.
// Mirrors the SwiftData persistence semantics described in SPEC-LOGIC.md §1, §13.
// Uses `globalThis.localStorage` so it can be exercised under Node with a mock (see tests).

import { GOALS_VERSION, startOfDay, addDays, computeStreak, resolveUserGoals, normalizeEntrySource, normalizeSex, normalizeActivityLevel, localDateString, normalizeActivity, normalizeIntensity, estimateCaloriesBurned, exerciseCredit, learnedMaintenance, monthlyReview, streakFromDays, nextStreakState, REVIEW_EVERY_DAYS, REVIEW_MAX_MAINT_STEP_KCAL, WATER_WEEK_DAYS, EXERCISE_CREDIT_CHOICES, EXERCISE_CREDIT_RATIO, creditRatioFor, cleanMicros, scaleMicros, sumMicros, microTargets, MICRO_KEYS, MEAL_TYPES, mealTypeOf } from "./nutrition.js";
import { mealName } from "./meal-builder.js";
import { goalsV1 } from "./goals-v1.js";

export const STORAGE_KEYS = Object.freeze({
  foodEntries: "snapcal.foodEntries",
  waterEntries: "snapcal.waterEntries",
  userProfile: "snapcal.userProfile",
  savedFoods: "snapcal.savedFoods",
  exerciseEntries: "snapcal.exerciseEntries",
  weightEntries: "snapcal.weightEntries",
  notifyBannerDismissed: "snapcal.notifyBannerDismissed",
  deletedEntryTombstones: "snapcal.deletedEntryTombstones",
});

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function ls() {
  if (typeof globalThis.localStorage === "undefined") {
    throw new Error("store.js requires a localStorage implementation on globalThis");
  }
  const storage = globalThis.localStorage;
  if (storage !== watchedStorage) watchStorage(storage);
  return storage;
}

// Parsed copies of what's in localStorage. Parsing the whole meal log (photos included, often
// megabytes) on every lookup made one redraw do it hundreds of times (seconds on an older phone).
// Now each key is parsed once and kept until it's written. Writes go through writeJSON below;
// another tab's writes arrive as "storage" events; a stand-in storage (tests, old browsers
// without the Storage type) is watched directly so writes that skip this file are noticed too.
const parsed = new Map();
let watchedStorage = null;
function watchStorage(storage) {
  watchedStorage = storage;
  parsed.clear();
  const isRealStorage = typeof globalThis.Storage === "function" && storage instanceof globalThis.Storage;
  if (isRealStorage) return; // (assigning methods on real Storage would store them as keys)
  for (const name of ["setItem", "removeItem", "clear"]) {
    const original = storage[name];
    if (typeof original !== "function" || original.snapcalWatched) continue;
    const watched = function (...args) {
      if (name === "clear") parsed.clear(); else forget(String(args[0]));
      return original.apply(this, args);
    };
    watched.snapcalWatched = true;
    storage[name] = watched;
  }
}
if (typeof globalThis.addEventListener === "function") {
  globalThis.addEventListener("storage", (e) => { if (e.key === null) parsed.clear(); else forget(e.key); });
}
/** A key was written outside readJSON/writeJSON: its parsed copy is stale (and the meals', when it is one of their parts). */
function forget(key) {
  parsed.delete(key);
  if (key === MONTHS_KEY || key.startsWith(MONTH_PREFIX) || key.startsWith(PHOTO_PREFIX)) parsed.delete(STORAGE_KEYS.foodEntries);
}

function readJSON(key, fallback) {
  const storage = ls();
  if (!parsed.has(key)) {
    const raw = storage.getItem(key);
    let value = null;
    if (raw != null) {
      try { value = JSON.parse(raw); } catch { value = null; }
    }
    parsed.set(key, value);
  }
  return parsed.get(key) ?? fallback;
}

function writeJSON(key, value) {
  try {
    ls().setItem(key, JSON.stringify(value));
  } catch (err) {
    parsed.delete(key); // not saved (storage full): the next read goes back to what is
    throw err;
  }
  parsed.set(key, value);
}

function generateId() {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  // Fallback id generator (non-cryptographic) for environments without crypto.randomUUID.
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// ---------------------------------------------------------------------------
// Pub/sub
// ---------------------------------------------------------------------------

const listeners = new Set();

/** Subscribe to any store mutation. Returns an unsubscribe function. */
export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      console.error("store.js: subscriber threw", err);
    }
  }
}

// ---------------------------------------------------------------------------
// FoodEntry
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} FoodEntry
 * @property {string} id
 * @property {string} name
 * @property {number} calories
 * @property {number} proteinG
 * @property {number} carbsG
 * @property {number} fatG
 * @property {number} timestamp - ms since epoch
 * @property {string|null} photoDataUrl - JPEG as a data: URL, or null
 * @property {"manual"|"barcode"|"photo"|"text"} source
 * @property {boolean|null} isPending
 * @property {boolean|null} analysisFailed
 * @property {Array|null} analysisItems - AnalyzedFoodItem[] once analysis completes
 * @property {string|null} analysisFailureReason
 * @property {"meal"|"label"|"text"|null} analysisMode
 * @property {string|null} analysisDescription
 * @property {number} updatedAt - ms since epoch, bumped on create/update; used for sync LWW merge
 */

// Where the meals are kept. One key used to hold every meal with its photo: megabytes, written
// again in full on every change, so each save paused the app, longer as the months went by. Now:
//   snapcal.meals.YYYY-MM    one month's meals, without their photos
//   snapcal.mealMonths       which months there are
//   snapcal.photo.<meal id>  one meal's photo
// A save writes only the parts that changed: nearly always just this month, and a photo only
// when it is new. A meal never moves from one key to another (its month doesn't change), so
// nothing ever has to be stored twice to be safe. In memory nothing changes: one list of meals,
// each with its photoDataUrl.
// The old single key (snapcal.foodEntries) is still read: a phone that holds it is moved over
// at its next save (migrateMealStorage does it at a quiet moment), and so is anything an older
// copy of the app, still open in another tab, writes there.
const MONTH_PREFIX = "snapcal.meals.";
const PHOTO_PREFIX = "snapcal.photo.";
const MONTHS_KEY = "snapcal.mealMonths";
const UNDATED = "0000-00";     // meals with no usable time (never written by the app, kept all the same)
const written = new Map();     // key -> fingerprint of what is stored under it
const photoStored = new Map(); // meal id -> the photo stored under its key
// For each month, the meals as they were when the month was last written. A meal that changes is
// replaced by a new object (every change here does that), so a month whose meals are all the
// very same objects, in the same order, has nothing new to write, and isn't even turned into
// text. Photos coming and going are counted too (dropping a photo changes the meal in place).
// flushMealStorage looks at every month the long way, as a safety net.
const monthAsWritten = new Map(); // month -> { refs, photos, trimmed }
let oldKeyHolds = false;       // the old single key still holds meals
let foodVersion = 0;           // goes up whenever the meals may have changed (the day lookups below are kept per version)

/** Length and a 32-bit hash: enough to tell whether a part needs writing again. */
function fingerprint(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `${text.length}:${h >>> 0}`;
}
/** "2026-12" for a meal's month on this phone; UNDATED when it has no usable time. */
function monthKey(timestamp) {
  const d = new Date(timestamp);
  const y = d.getFullYear();
  return Number.isFinite(y) && y > 0 ? `${String(y).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}` : UNDATED;
}
function storedMonths(storage) {
  try {
    const list = JSON.parse(storage.getItem(MONTHS_KEY) || "[]");
    return Array.isArray(list) ? list.filter((m) => typeof m === "string" && /^\d{4}-\d{2}$/.test(m)) : [];
  } catch { return []; }
}
/** A meal as it is stored: its photo lives under its own key, so here it is only marked. */
const withoutPhoto = (e) => (e && typeof e.id === "string" && typeof e.photoDataUrl === "string" && e.photoDataUrl ? { ...e, photoDataUrl: null, photoRef: 1 } : e);
const hasPhoto = (e) => Boolean(e) && typeof e.id === "string" && typeof e.photoDataUrl === "string" && e.photoDataUrl.length > 0;

function allFoodEntriesRaw() {
  const storage = ls(); // (first: a storage that was swapped for another forgets what was parsed)
  if (parsed.has(STORAGE_KEYS.foodEntries)) return parsed.get(STORAGE_KEYS.foodEntries) ?? [];
  written.clear();
  photoStored.clear();
  monthAsWritten.clear();
  oldKeyHolds = false;
  foodVersion += 1;
  const byId = new Map();
  const loose = []; // entries without an id (never written by the app; kept as they are)
  const read = (key) => {
    const raw = storage.getItem(key);
    if (raw == null) return 0;
    let list = null;
    try { list = JSON.parse(raw); } catch { list = null; }
    if (!Array.isArray(list)) return 0;
    written.set(key, fingerprint(raw));
    for (const e of list) {
      if (!e || typeof e !== "object") continue;
      if (typeof e.id !== "string") { loose.push(e); continue; }
      // the same meal under two keys (a move from the old key was cut short, or an older copy of
      // the app wrote it again): the newer one stands
      const twin = byId.get(e.id);
      if (!twin || (e.updatedAt ?? 0) > (twin.updatedAt ?? 0)) byId.set(e.id, e);
    }
    return list.length;
  };
  for (const m of storedMonths(storage)) read(MONTH_PREFIX + m);
  oldKeyHolds = read(STORAGE_KEYS.foodEntries) > 0;
  const all = [...byId.values(), ...loose];
  for (const e of all) {
    if (!e.photoRef) continue;
    delete e.photoRef;
    const photo = typeof e.id === "string" ? storage.getItem(PHOTO_PREFIX + e.id) : null;
    if (typeof photo === "string" && photo) { e.photoDataUrl = photo; photoStored.set(e.id, photo); }
    else { e.photoDataUrl = null; e.photoTrimmed = true; } // its photo didn't make it to storage: the server keeps its own
  }
  parsed.set(STORAGE_KEYS.foodEntries, all);
  return all;
}

/** Writes the meals: only the parts that changed. Throws what the storage throws (full: see saveFoodEntries). */
function persistFoodEntries(entries, { everyMonth = false } = {}) {
  const storage = ls();
  const put = (key, text) => {
    const fp = fingerprint(text);
    if (written.get(key) === fp) return;
    storage.setItem(key, text);
    written.set(key, fp);
  };
  // photos that are gone go first: that is the room a full phone needs for everything below
  const live = new Set();
  for (const e of entries) if (hasPhoto(e)) live.add(e.id);
  for (const id of [...photoStored.keys()]) if (!live.has(id)) { storage.removeItem(PHOTO_PREFIX + id); photoStored.delete(id); }
  const putPhotos = () => {
    for (const e of entries) {
      if (!hasPhoto(e) || photoStored.get(e.id) === e.photoDataUrl) continue;
      storage.setItem(PHOTO_PREFIX + e.id, e.photoDataUrl);
      photoStored.set(e.id, e.photoDataUrl);
    }
  };
  const putMonths = () => {
    const parts = new Map();
    for (const e of entries) {
      const m = monthKey(e?.timestamp);
      if (!parts.has(m)) parts.set(m, []);
      parts.get(m).push(e);
    }
    const months = [...parts.keys()].sort();
    const before = storedMonths(storage);
    // a month is listed before it is written, so a save cut short never leaves one that isn't read
    const listed = [...new Set([...before, ...months])].sort();
    if (listed.length !== before.length) storage.setItem(MONTHS_KEY, JSON.stringify(listed));
    for (const m of months) {
      const list = parts.get(m);
      let photos = 0, trimmed = 0;
      for (const e of list) { if (hasPhoto(e)) photos += 1; if (e?.photoTrimmed === true) trimmed += 1; }
      const was = monthAsWritten.get(m);
      if (!everyMonth && was && was.photos === photos && was.trimmed === trimmed && was.refs.length === list.length && list.every((e, i) => e === was.refs[i])) continue;
      put(MONTH_PREFIX + m, JSON.stringify(list.map(withoutPhoto)));
      monthAsWritten.set(m, { refs: list, photos, trimmed });
    }
    const emptied = listed.filter((m) => !parts.has(m));
    for (const m of emptied) { storage.removeItem(MONTH_PREFIX + m); written.delete(MONTH_PREFIX + m); monthAsWritten.delete(m); }
    if (emptied.length) storage.setItem(MONTHS_KEY, JSON.stringify(months));
  };
  if (oldKeyHolds) {
    // Moving over from the old single key, which fills the storage (its photos are inside it):
    // there is no room to write anything beside it. So, in this order, each step leaving every
    // meal readable: the old key is rewritten with every meal and no photos (one write replaces
    // the other, and frees the photos' room); the months are written; the old key goes; and
    // last, with the room it left, the photos go under their own keys.
    put(STORAGE_KEYS.foodEntries, JSON.stringify(entries.map(withoutPhoto)));
    putMonths();
    storage.removeItem(STORAGE_KEYS.foodEntries);
    written.delete(STORAGE_KEYS.foodEntries);
    oldKeyHolds = false;
    putPhotos();
  } else {
    // a new photo is stored before the meal that points at it, so a save cut short between the
    // two leaves a photo nobody points at (harmless), never a meal whose photo isn't there
    putPhotos();
    putMonths();
  }
  parsed.set(STORAGE_KEYS.foodEntries, entries);
}

/**
 * Moves a phone that still holds the old single key over to the new parts, at a quiet moment
 * (app.js calls it a few seconds after opening) instead of in the middle of logging a meal.
 * True when it did.
 */
export function migrateMealStorage() {
  const entries = allFoodEntriesRaw();
  if (!oldKeyHolds) return false;
  saveFoodEntries(entries);
  return true;
}

/**
 * Looks at every month the long way and writes any that differs from what is stored. Saves skip
 * months whose meals are the same objects as before; this catches a meal changed in place by
 * mistake, at the latest when the app goes to the background (app.js). Never throws.
 */
export function flushMealStorage() {
  try {
    if (!parsed.has(STORAGE_KEYS.foodEntries)) return; // nothing was read, so nothing can have changed
    persistFoodEntries(allFoodEntriesRaw(), { everyMonth: true });
  } catch { /* storage full or gone: the next ordinary save deals with it */ }
}

// The app's storage on a phone is about 5 MB, and Safari counts every character twice: a few
// weeks of meal photos fill it, and then a new meal (with its photo) can't be saved at all. The
// server keeps every photo, so when the meals don't fit, the oldest let go of their copy here
// (photoTrimmed; api/sync.js keeps the server's) until they do. The newest keep theirs, and so
// does a meal still being analysed.
const KEEP_PHOTOS = 8;

function saveFoodEntries(entries) {
  foodVersion += 1;
  for (;;) {
    try {
      persistFoodEntries(entries);
      break;
    } catch (err) {
      if (!trimOldPhotos(entries)) {
        parsed.delete(STORAGE_KEYS.foodEntries); // not saved (storage full): the next read goes back to what is
        throw err;
      }
    }
  }
  notify();
}

/** Drops the local photo of the older half of the meals that can spare one; false if none can. */
export function trimOldPhotos(entries) {
  const withPhoto = entries
    .filter((e) => typeof e.photoDataUrl === "string" && e.photoDataUrl.length > 0 && e.isPending !== true && e.analysisFailed !== true)
    .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  const spare = withPhoto.slice(0, Math.max(0, withPhoto.length - KEEP_PHOTOS));
  if (spare.length === 0) return false;
  // updatedAt stays: nothing to send, the server's meal is unchanged
  for (const e of spare.slice(0, Math.ceil(spare.length / 2))) {
    e.photoDataUrl = null;
    e.photoTrimmed = true;
  }
  return true;
}

/** Default field values, mirrors FoodEntry init defaults in Models.swift. */
export function makeFoodEntry(fields) {
  const now = Date.now();
  return {
    id: fields.id ?? generateId(),
    name: fields.name ?? "",
    calories: fields.calories ?? 0,
    proteinG: fields.proteinG ?? 0,
    carbsG: fields.carbsG ?? 0,
    fatG: fields.fatG ?? 0,
    timestamp: fields.timestamp ?? now,
    photoDataUrl: fields.photoDataUrl ?? null,
    // its photo was let go here to make room; the server still has it (trimOldPhotos)
    ...(fields.photoTrimmed === true && !fields.photoDataUrl ? { photoTrimmed: true } : {}),
    source: normalizeEntrySource(fields.source ?? "manual"),
    isPending: fields.isPending ?? null,
    analysisFailed: fields.analysisFailed ?? null,
    analysisItems: fields.analysisItems ?? null,
    analysisFailureReason: fields.analysisFailureReason ?? null,
    analysisMode: fields.analysisMode ?? null,
    analysisDescription: fields.analysisDescription ?? null,
    // How much was eaten, so the edit screen can rescale by grams/ml rather than only by kcal.
    amount: Number.isFinite(Number(fields.amount)) && Number(fields.amount) > 0 ? Number(fields.amount) : null,
    amountUnit: ["g", "ml", "serving"].includes(fields.amountUnit) ? fields.amountUnit : null,
    servings: normalizeServings(fields.servings),
    // grams in one serving, when known, so an amount in servings can be shown in grams again
    ...(Number(fields.servingGrams) > 0 ? { servingGrams: Number(fields.servingGrams) } : {}),
    // made by grouping meals or from a saved meal — shown with its own icon in lists
    grouped: fields.grouped === true,
    // fiber, sugars, sat fat, sodium, potassium for the whole entry; null = not known
    micros: cleanMicros(fields.micros),
    // how sure the analysis was, its open questions and cooking fat (see queue.metaFields)
    // saved while the AI was under repair, to be analysed once it's back (queue.retryWaiting)
    ...(fields.analysisWaiting === true ? { analysisWaiting: true } : {}),
    ...(fields.analysisConfidence !== undefined ? { analysisConfidence: fields.analysisConfidence } : {}),
    ...(fields.analysisQuestions !== undefined ? { analysisQuestions: fields.analysisQuestions } : {}),
    ...(fields.questionsAnswered !== undefined ? { questionsAnswered: fields.questionsAnswered } : {}),
    ...(fields.cookingFat !== undefined ? { cookingFat: fields.cookingFat } : {}),
    ...(fields.cookingFatChoice !== undefined ? { cookingFatChoice: fields.cookingFatChoice } : {}),
    ...(fields.autoRetries !== undefined ? { autoRetries: fields.autoRetries } : {}),
    // breakfast, lunch, dinner or snack, once it's been picked (nutrition.mealTypeOf guesses otherwise)
    ...(MEAL_TYPES.includes(fields.mealType) ? { mealType: fields.mealType } : {}),
    // when it was shared to the feed, so the list can show it's there
    ...(Number(fields.sharedAt) > 0 ? { sharedAt: Number(fields.sharedAt) } : {}),
    base: fields.base ?? {
      calories: fields.calories ?? 0,
      proteinG: fields.proteinG ?? 0,
      carbsG: fields.carbsG ?? 0,
      fatG: fields.fatG ?? 0,
      micros: cleanMicros(fields.micros),
    },
    updatedAt: fields.updatedAt ?? now,
  };
}

/** Servings are 0.5-step multipliers between 0.5 and 20. */
export function normalizeServings(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(20, Math.max(0.5, Math.round(n * 2) / 2));
}

/**
 * Reads an entry's one-serving numbers (macros + micros).
 * - Meals with analysisItems: the items ARE one serving, so they are the truth. (Scanned meals
 *   start life as a 0 kcal placeholder, so their stored `base` can be stale zeros.)
 * - Otherwise the stored `base`, or — for entries older than servings — totals ÷ servings.
 */
export function baseMacros(entry) {
  const servings = normalizeServings(entry?.servings);
  const items = Array.isArray(entry?.analysisItems) ? entry.analysisItems : null;
  if (items && items.length > 0) {
    const sum = (k) => items.reduce((a, i) => a + (Number(i?.[k]) || 0), 0);
    return {
      calories: sum("calories"),
      proteinG: sum("proteinG"),
      carbsG: sum("carbsG"),
      fatG: sum("fatG"),
      micros: sumMicros(items.map((i) => i?.micros)),
    };
  }
  const b = entry?.base;
  if (b && typeof b === "object") {
    return { ...b, micros: b.micros !== undefined ? cleanMicros(b.micros) : scaleMicros(entry?.micros, 1 / servings) };
  }
  return {
    calories: (entry?.calories ?? 0) / servings,
    proteinG: (entry?.proteinG ?? 0) / servings,
    carbsG: (entry?.carbsG ?? 0) / servings,
    fatG: (entry?.fatG ?? 0) / servings,
    micros: scaleMicros(entry?.micros, 1 / servings),
  };
}

/** Whole-entry numbers for one-serving `base` × `servings`, rounded the way entries store them. */
export function totalsFor(base, servings = 1) {
  const n = normalizeServings(servings);
  return {
    calories: Math.round((base?.calories ?? 0) * n),
    proteinG: Math.round((base?.proteinG ?? 0) * n * 10) / 10,
    carbsG: Math.round((base?.carbsG ?? 0) * n * 10) / 10,
    fatG: Math.round((base?.fatG ?? 0) * n * 10) / 10,
    micros: scaleMicros(base?.micros, n),
  };
}

/** Sets the serving multiplier, rescaling the stored totals from the one-serving base. */
export function setServings(id, servings) {
  const entry = getFoodEntry(id);
  if (!entry) return null;
  const n = normalizeServings(servings);
  const b = baseMacros(entry);
  return updateFoodEntry(id, { servings: n, base: b, ...totalsFor(b, n) });
}

/**
 * The fields to store after a meal's items change (scan finished, "Fix results", Edit Meal):
 * items are one serving, totals are items × the entry's current servings.
 */
export function fieldsFromItems(items, servings = 1) {
  const list = Array.isArray(items) ? items : [];
  const sum = (k) => list.reduce((a, i) => a + (Number(i?.[k]) || 0), 0);
  const base = {
    calories: sum("calories"),
    proteinG: sum("proteinG"),
    carbsG: sum("carbsG"),
    fatG: sum("fatG"),
    micros: sumMicros(list.map((i) => i?.micros)),
  };
  return { base, ...totalsFor(base, servings) };
}

/** All food entries (no ordering guarantee). */
export function allFoodEntries() {
  return allFoodEntriesRaw();
}

export function getFoodEntry(id) {
  return allFoodEntriesRaw().find((e) => e.id === id) ?? null;
}

const loggedListeners = new Set();

/**
 * Called with each meal logged on this phone (js/ui/meal-type.js asks which meal it was).
 * Meals arriving from sync and meals put back by an undo don't count.
 */
export function onMealLogged(fn) {
  loggedListeners.add(fn);
  return () => loggedListeners.delete(fn);
}

/** Insert a fully-formed entry (or field subset — defaults are applied). Returns the stored entry. */
export function addFoodEntry(fields, { quiet = false } = {}) {
  const entry = makeFoodEntry(fields);
  const entries = allFoodEntriesRaw();
  entries.push(entry);
  saveFoodEntries(entries);
  if (!quiet) {
    for (const fn of loggedListeners) {
      try { fn(entry); } catch (err) { console.error("store.js: onMealLogged listener threw", err); }
    }
  }
  return entry;
}

/** Files a meal under breakfast, lunch, dinner or snack. */
export function setMealType(id, mealType) {
  if (!MEAL_TYPES.includes(mealType)) return null;
  return updateFoodEntry(id, { mealType });
}

/** Shallow-merge patch into an existing entry by id. Returns the updated entry, or null if not found. */
export function updateFoodEntry(id, patch) {
  const entries = allFoodEntriesRaw();
  const idx = entries.findIndex((e) => e.id === id);
  if (idx === -1) return null;
  entries[idx] = { ...entries[idx], ...patch, updatedAt: patch.updatedAt ?? Date.now() };
  saveFoodEntries(entries);
  return entries[idx];
}

/**
 * Deletes an entry. UX is unchanged (the entry vanishes from allFoodEntries/entriesForDay etc.
 * exactly as before) but a lightweight tombstone {id, day, deletedAt} is recorded separately so
 * sync.js can propagate the deletion — see allDeletedTombstones()/clearDeletedTombstones().
 */
export function deleteFoodEntry(id) {
  const entries = allFoodEntriesRaw();
  const idx = entries.findIndex((e) => e.id === id);
  if (idx === -1) return false;
  const [removed] = entries.splice(idx, 1);
  saveFoodEntries(entries);

  const tombstones = allDeletedTombstonesRaw();
  tombstones.push({ id, day: localDateString(removed.timestamp), deletedAt: Date.now() });
  saveDeletedTombstones(tombstones);
  return true;
}

/**
 * Puts a just-deleted entry back exactly as it was (photo, items, nutrients, time), under a new
 * id: the old id's deletion may already have synced, and a fresh id can't collide with it.
 */
export function restoreFoodEntry(snapshot) {
  if (!snapshot) return null;
  const entry = { ...snapshot, id: generateId(), updatedAt: Date.now() };
  const entries = allFoodEntriesRaw();
  entries.push(entry);
  saveFoodEntries(entries);
  return entry;
}

// ---------------------------------------------------------------------------
// Grouping — drop one logged meal onto another and they become one meal whose foods are the
// items, so Edit Meal still shows each food and a grouped meal can be hearted and re-logged.
// ---------------------------------------------------------------------------

const r1 = (v) => Math.round((Number(v) || 0) * 10) / 10;

/**
 * Shown as a group in lists: meals you combined (dragged together, added foods to, logged from a
 * saved meal) and multi-food plates built in the food search — but not an AI scan that simply
 * found several ingredients on one plate.
 */
export function isGroupedEntry(entry) {
  if (entry?.grouped === true) return true;
  const n = Array.isArray(entry?.analysisItems) ? entry.analysisItems.length : 0;
  return n > 1 && !entry?.analysisMode;
}

/** An item times `f`: calories, macros, micros, grams and its amount all scale together. */
export function scaleItem(item, f) {
  return {
    ...item,
    calories: (Number(item?.calories) || 0) * f,
    proteinG: r1((Number(item?.proteinG) || 0) * f),
    carbsG: r1((Number(item?.carbsG) || 0) * f),
    fatG: r1((Number(item?.fatG) || 0) * f),
    micros: scaleMicros(item?.micros, f),
    gramsEstimate: Math.round((Number(item?.gramsEstimate) || 0) * f),
    ...(Number(item?.amount) > 0 ? { amount: r1(Number(item.amount) * f) } : {}),
  };
}

/** An entry's foods as items for exactly what was eaten (servings already applied). */
export function itemsOfEntry(entry) {
  const n = normalizeServings(entry?.servings);
  const items = Array.isArray(entry?.analysisItems) ? entry.analysisItems : [];
  if (items.length > 0) {
    return items.map((i) => ({ ...scaleItem(i, n), id: i.id ?? generateId() }));
  }
  const unit = entry?.amountUnit ?? null;
  const amount = Number(entry?.amount) > 0 ? Number(entry.amount) : null;
  const measured = (unit === "g" || unit === "ml") && amount;
  // in servings: how many were eaten, and what one weighs when that's known (never "1 g")
  const count = measured ? null : r1(unit === "serving" && amount ? amount : n);
  const perServing = Number(entry?.servingGrams) > 0 ? Number(entry.servingGrams) : null;
  return [{
    id: generateId(),
    name: String(entry?.name ?? "").trim() || "Food",
    calories: Number(entry?.calories) || 0,
    proteinG: Number(entry?.proteinG) || 0,
    carbsG: Number(entry?.carbsG) || 0,
    fatG: Number(entry?.fatG) || 0,
    micros: cleanMicros(entry?.micros),
    unit: measured ? unit : "serving",
    amount: measured ? amount : count,
    gramsEstimate: measured ? (unit === "g" ? amount : 0) : perServing ? Math.round(count * perServing) : 0,
    ...(!measured && perServing ? { gramsPerServing: perServing } : {}),
    confidence: 1,
    grounded: false,
  }];
}

/** An entry's foods for ONE serving of it (what Favourites › Recent offers), to add elsewhere. */
export function oneServingItems(entry) {
  const n = normalizeServings(entry?.servings);
  return itemsOfEntry(entry).map((i) => scaleItem(i, 1 / n));
}

/**
 * Moves `sourceId` INTO `targetId`: the target now holds both meals' foods, the source is removed.
 * Returns { entry, undo } — call undo() to put both meals back exactly as they were.
 */
export function groupEntries(sourceId, targetId) {
  if (!sourceId || !targetId || sourceId === targetId) return null;
  const source = getFoodEntry(sourceId);
  const target = getFoodEntry(targetId);
  if (!source || !target || source.isPending === true || target.isPending === true) return null;
  if (source.analysisFailed === true || target.analysisFailed === true) return null;

  const beforeTarget = JSON.parse(JSON.stringify(target));
  const beforeSource = JSON.parse(JSON.stringify(source));
  const items = [...itemsOfEntry(target), ...itemsOfEntry(source)];

  const entry = updateFoodEntry(targetId, {
    name: mealName(items).slice(0, 90),
    ...fieldsFromItems(items, 1),
    servings: 1,
    analysisItems: items,
    grouped: true,
    photoDataUrl: target.photoDataUrl ?? source.photoDataUrl ?? null,
    amount: null,
    amountUnit: null,
  });
  deleteFoodEntry(sourceId);

  const undo = () => {
    const { id, updatedAt, ...restTarget } = beforeTarget;
    if (getFoodEntry(targetId)) updateFoodEntry(targetId, { ...restTarget, grouped: beforeTarget.grouped === true });
    // the source's id now has a deletion recorded for sync, so it comes back under a new id
    const { id: _sid, updatedAt: _su, ...restSource } = beforeSource;
    addFoodEntry(restSource, { quiet: true });
  };
  return { entry, undo };
}

/**
 * Takes one food back out of a stacked meal: it becomes its own meal again, at the same time and
 * meal of the day; the stack keeps the rest (and its photo). For a stack made by mistake.
 * `index` is the food's place in itemsOfEntry(entry). Returns { entry, detached, undo }, or null
 * when there's nothing to take out.
 */
export function detachItem(entryId, index) {
  const entry = getFoodEntry(entryId);
  if (!entry || entry.isPending === true || entry.analysisFailed === true) return null;
  const items = itemsOfEntry(entry); // `index` is the food's place in this list
  const item = items[index];
  if (!item || items.length < 2) return null;
  const before = JSON.parse(JSON.stringify(entry));
  const rest = items.filter((i) => i !== item);
  const mealType = MEAL_TYPES.includes(entry.mealType) ? entry.mealType : mealTypeOf(entry);
  const kept = updateFoodEntry(entryId, {
    name: (rest.length === 1 ? String(rest[0].name ?? "") : mealName(rest)).slice(0, 90),
    ...fieldsFromItems(rest, 1),
    servings: 1,
    analysisItems: rest,
    grouped: rest.length > 1,
    amount: null,
    amountUnit: null,
    mealType,
  });
  const detached = addFoodEntry({
    name: String(item.name ?? "").slice(0, 90) || "Food",
    ...fieldsFromItems([item], 1),
    analysisItems: [item],
    source: entry.source,
    timestamp: entry.timestamp,
    mealType,
  }, { quiet: true });
  const undo = () => {
    const { id, updatedAt, ...restBefore } = before;
    deleteFoodEntry(detached.id);
    if (getFoodEntry(entryId)) updateFoodEntry(entryId, { ...restBefore, grouped: before.grouped === true });
  };
  return { entry: kept, detached, undo };
}

/**
 * Stacks several meals into one (the first in `ids` keeps its place and time). Returns
 * { entry, undo } or null when fewer than two can be stacked.
 */
export function groupMany(ids) {
  const list = [...new Set(ids ?? [])].filter((id) => getFoodEntry(id));
  if (list.length < 2) return null;
  const [target, ...rest] = list;
  const undos = [];
  let entry = null;
  for (const src of rest) {
    const out = groupEntries(src, target);
    if (!out) continue;
    entry = out.entry;
    undos.push(out.undo);
  }
  if (!entry) return null;
  return { entry, undo: () => undos.reverse().forEach((u) => u()) };
}

/**
 * Logs a meal again at another time (an earlier day's meal for today): the same foods, amounts,
 * photo and servings, as a new meal. Questions, size checks and leftovers aren't carried over.
 */
export function copyEntryTo(entryId, timestamp = Date.now(), { mealType: keepAs = null, quiet = false } = {}) {
  const e = getFoodEntry(entryId);
  if (!e || e.isPending === true || e.analysisFailed === true) return null;
  // a new meal at a new time: its mealtime is asked again (unless it's copied as part of a whole
  // breakfast, lunch…, which stays one), and it isn't shared yet
  const { id, updatedAt, timestamp: _t, analysisQuestions, questionsAnswered, analysisSizeCheck, sizeChecked, leftovers, leftoversFailed, mealType, sharedAt, ...rest } = JSON.parse(JSON.stringify(e));
  return addFoodEntry({ ...rest, timestamp, analysisItems: rest.analysisItems ?? null, ...(keepAs ? { mealType: keepAs } : {}) }, { quiet });
}

/**
 * Copies a whole breakfast, lunch, dinner or snack to another day (today, by default), kept as
 * that mealtime and in its order. Meals still being analysed or that failed are left out.
 * @returns {object[]} the new entries (delete them to undo)
 */
export function copyMealtimeTo(entryIds, mealType, timestamp = Date.now()) {
  if (!MEAL_TYPES.includes(mealType)) return [];
  const out = [];
  (entryIds ?? []).forEach((entryId, i) => {
    // a second apart, so the copies keep their order within the mealtime
    // quietly: its mealtime is already known, and the toast says where it went
    const copy = copyEntryTo(entryId, timestamp + i * 1000, { mealType, quiet: true });
    if (copy) out.push(copy);
  });
  return out;
}

/**
 * Favourites a selection: one meal is hearted as it is; several are saved as one meal made of
 * all their foods. Returns the saved food.
 */
export function favouriteMany(ids) {
  const entries = (ids ?? []).map(getFoodEntry).filter(Boolean);
  if (entries.length === 0) return null;
  if (entries.length === 1) {
    if (!isFavorited(entries[0])) toggleFavorite(entries[0].id);
    return entries[0];
  }
  const items = entries.flatMap((e) => itemsOfEntry(e));
  return saveMealTemplate({ items, photoDataUrl: entries.find((e) => e.photoDataUrl)?.photoDataUrl ?? null });
}

// ---------------------------------------------------------------------------
// Sync support — tombstones (deletions) + LWW merge of remote records.
// Never called from UI code; see js/sync.js.
// ---------------------------------------------------------------------------

function allDeletedTombstonesRaw() {
  return readJSON(STORAGE_KEYS.deletedEntryTombstones, []);
}

function saveDeletedTombstones(list) {
  writeJSON(STORAGE_KEYS.deletedEntryTombstones, list);
}

/** Pending deletions not yet confirmed pushed to the sync server. */
export function allDeletedTombstones() {
  return allDeletedTombstonesRaw();
}

/** Drops tombstones once sync.js has confirmed they were pushed successfully. */
export function clearDeletedTombstones(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const set = new Set(ids);
  const remaining = allDeletedTombstonesRaw().filter((t) => !set.has(t.id));
  saveDeletedTombstones(remaining);
}

/**
 * Merges one remote FoodEntry record (from a sync pull) into local storage using last-write-wins
 * on updatedAt (ms epoch). `remote.data` is the full FoodEntry object as originally pushed;
 * `remote.deleted` is a tombstone flag. A tie (equal updatedAt) keeps the local copy.
 */
export function applyRemoteFoodEntry(remote) {
  const entries = allFoodEntriesRaw();
  const idx = entries.findIndex((e) => e.id === remote.id);
  const remoteUpdatedAt = remote.updatedAt ?? 0;
  const localUpdatedAt = idx !== -1 ? entries[idx].updatedAt ?? 0 : -1;

  if (remote.deleted) {
    if (idx !== -1 && localUpdatedAt <= remoteUpdatedAt) {
      entries.splice(idx, 1);
      saveFoodEntries(entries);
    }
    return;
  }

  // A deletion made on this device that hasn't reached the server yet must survive the pull that
  // precedes every push (sync.js runs pull first). Without this, the entry is absent locally, so
  // localUpdatedAt is -1, remote always wins, and the row below puts the deleted meal straight
  // back on screen — the "I deleted it and it came back" bug.
  const pendingDelete = allDeletedTombstonesRaw().find((t) => t.id === remote.id);
  if (pendingDelete && (pendingDelete.deletedAt ?? 0) >= remoteUpdatedAt) return;

  const data = remote.data ?? {};
  const unfinished = (e) => e?.isPending === true || e?.analysisFailed === true;
  const finished = (e) => e && !unfinished(e) && (Number(e.calories) > 0 || (Array.isArray(e.analysisItems) && e.analysisItems.length > 0));
  const local = idx !== -1 ? entries[idx] : null;
  // A finished meal always beats an unfinished copy of it (still analysing, or failed), whatever
  // the clocks say: a stale "analysing" copy retried days later used to zero real meals.
  if (local && finished(local) && unfinished(data)) return;
  const remoteWins = localUpdatedAt < remoteUpdatedAt || (local && unfinished(local) && finished(data));
  if (!remoteWins) return; // local is newer or tied — keep local

  const merged = makeFoodEntry({ ...data, id: remote.id, updatedAt: Math.max(remoteUpdatedAt, localUpdatedAt) });
  if (idx === -1) entries.push(merged);
  else entries[idx] = merged;
  saveFoodEntries(entries);
}

/**
 * Meals showing 0 kcal although their foods add up to more (left over from the sync race above,
 * or any half-saved edit): take the totals from the foods again. Returns how many were fixed.
 */
export function healZeroEntries() {
  const entries = allFoodEntriesRaw();
  let fixed = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.isPending === true || e.analysisFailed === true || Number(e.calories) > 0) continue;
    const items = Array.isArray(e.analysisItems) ? e.analysisItems : [];
    const fromItems = items.reduce((a, it) => a + (Number(it?.calories) || 0), 0);
    if (fromItems > 0) {
      entries[i] = { ...e, ...fieldsFromItems(items, e.servings), updatedAt: Date.now() };
      fixed += 1;
    } else if (Number(e.base?.calories) > 0) {
      entries[i] = { ...e, ...totalsFor(e.base, e.servings), updatedAt: Date.now() };
      fixed += 1;
    }
  }
  if (fixed) saveFoodEntries(entries);
  return fixed;
}

// Lookups by day, worked out once per change to the meals instead of on every call: drawing
// Home asks for a day's meals, the days with a meal and the streak dozens of times, and each
// used to go through every meal ever logged.
let dayLookup = { version: -1, list: null, byDay: null, days: null, keys: null, streaks: new Map() };
function lookups() {
  const list = allFoodEntriesRaw();
  if (dayLookup.version === foodVersion && dayLookup.list === list) return dayLookup;
  const byDay = new Map();
  for (const e of list) {
    const day = startOfDay(e.timestamp);
    const of = byDay.get(day);
    if (of) of.push(e); else byDay.set(day, [e]);
  }
  dayLookup = { version: foodVersion, list, byDay, days: null, keys: null, streaks: new Map() };
  return dayLookup;
}

/** Entries whose calendar day (device-local) matches `date`. No midnight cron — recomputed live. */
export function entriesForDay(date = new Date()) {
  return (lookups().byDay.get(startOfDay(date)) ?? []).slice(); // a copy: callers sort and filter it
}

/** Sum of calories/macros for a given day. */
export function totalsForDay(date = new Date()) {
  return entriesForDay(date).reduce(
    (acc, e) => ({
      calories: acc.calories + e.calories,
      proteinG: acc.proteinG + e.proteinG,
      carbsG: acc.carbsG + e.carbsG,
      fatG: acc.fatG + e.fatG,
    }),
    { calories: 0, proteinG: 0, carbsG: 0, fatG: 0 }
  );
}

/**
 * The day's fiber / sugars / sat fat / sodium / potassium, plus how many logged meals have no
 * nutrient data (older entries, or foods whose source didn't report them), so the screen can say
 * the total is partial instead of showing a falsely low number.
 */
export function microsForDay(date = new Date()) {
  const logged = entriesForDay(date).filter((e) => e.isPending !== true && e.analysisFailed !== true);
  const known = logged.filter((e) => cleanMicros(e.micros) !== null);
  return {
    totals: sumMicros(known.map((e) => e.micros)),
    meals: logged.length,
    // a meal counts as missing when any real food in it has no nutrient data (a scanned tortilla
    // beside an egg that has some), since its totals are then short too
    missing: logged.filter((e) => !microsComplete(e)).length,
    targets: microTargets({ targetCalories: computeGoals().targetCalories, sex: getProfile().sex }),
  };
}

/** True when the entry, and every food in it worth counting (15 kcal or more), has nutrient data. */
export function microsComplete(entry) {
  if (cleanMicros(entry?.micros) === null) return false;
  const items = Array.isArray(entry?.analysisItems) ? entry.analysisItems : [];
  return items.every((i) => (Number(i?.calories) || 0) < 15 || cleanMicros(i?.micros) !== null);
}

/** Set of start-of-day timestamps that have at least one logged entry (streak + week-strip dots). */
export function loggedDaySet() {
  const l = lookups();
  if (!l.days) l.days = new Set(l.byDay.keys());
  return new Set(l.days);
}

/** Day keys ("YYYY-MM-DD") with at least one finished meal. */
export function loggedDayKeys() {
  const l = lookups();
  if (!l.keys) l.keys = new Set(l.list.filter((e) => e.isPending !== true).map((e) => localDateString(e.timestamp)));
  return new Set(l.keys);
}

/** Current streak in days, as of `today`: days in a row with a meal, freezes included. */
export function streak(today = new Date()) {
  const l = lookups();
  const frozen = getProfile().streak?.frozenDays ?? [];
  const todayKey = localDateString(today.getTime?.() ?? today);
  const key = `${todayKey}|${frozen.join(",")}`;
  if (!l.streaks.has(key)) l.streaks.set(key, streakFromDays(loggedDayKeys(), frozen, todayKey));
  return l.streaks.get(key);
}

/**
 * Brings the streak state on the profile up to date (freezes used and earned, best, milestone
 * to celebrate; nutrition.nextStreakState) and saves it when it changed, so every phone and the
 * evening reminder agree. Returns what happened.
 */
export function syncStreak(now = Date.now()) {
  const p = getProfile();
  const out = nextStreakState(p.streak ?? {}, loggedDayKeys(), localDateString(now));
  if (JSON.stringify(out.state) !== JSON.stringify(p.streak ?? null)) setProfile({ streak: out.state });
  return out;
}

/** The milestone was celebrated: don't show it again. */
export function markMilestoneSeen(n) {
  const st = getProfile().streak ?? {};
  if ((Number(st.celebrated) || 0) < n) setProfile({ streak: { ...st, celebrated: n } });
}

/** allEntries sorted timestamp-descending, capped to the first `limit` (default 10). */
export function recentlyUploaded(limit = 10) {
  return [...allFoodEntriesRaw()].sort((a, b) => b.timestamp - a.timestamp).slice(0, limit);
}

/**
 * History grouped by calendar day, newest bucket first, newest entry first within a bucket.
 * @returns {Array<{dayStart:number, total:{calories:number,proteinG:number,carbsG:number,fatG:number}, entries:FoodEntry[]}>}
 */
export function historyGroupedByDay() {
  const byDay = new Map();
  for (const entry of allFoodEntriesRaw()) {
    const day = startOfDay(entry.timestamp);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(entry);
  }
  const buckets = [...byDay.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([dayStart, entries]) => {
      const sorted = [...entries].sort((a, b) => b.timestamp - a.timestamp);
      const total = sorted.reduce(
        (acc, e) => ({
          calories: acc.calories + e.calories,
          proteinG: acc.proteinG + e.proteinG,
          carbsG: acc.carbsG + e.carbsG,
          fatG: acc.fatG + e.fatG,
        }),
        { calories: 0, proteinG: 0, carbsG: 0, fatG: 0 }
      );
      return { dayStart, total, entries: sorted };
    });
  return buckets;
}

/**
 * Monday-start week strip (7 columns Mon->Sun) for the week containing `referenceDate`.
 * daysSinceMonday = (swiftWeekday + 5) % 7, swiftWeekday = JS getDay() + 1 (1=Sunday), matching
 * Calendar.component(.weekday) semantics from the spec so Monday is always column 0.
 * @returns {Array<{dayStart:number, hasLog:boolean}>}
 */
export function weekStrip(referenceDate = new Date()) {
  const startToday = startOfDay(referenceDate);
  const jsDay = new Date(startToday).getDay(); // 0=Sunday..6=Saturday
  const swiftWeekday = jsDay + 1; // 1=Sunday..7=Saturday
  const daysSinceMonday = (swiftWeekday + 5) % 7;
  const monday = addDays(startToday, -daysSinceMonday);
  const logged = loggedDaySet();
  return Array.from({ length: 7 }, (_, i) => {
    const dayStart = addDays(monday, i);
    return { dayStart, hasLog: logged.has(dayStart) };
  });
}

/**
 * Home's day strip: every day from the first meal (at most `max` days back, at least a week) to
 * today, oldest first, each with whether something was logged and whether it went over budget
 * (Home's own count, the same that turns its big number red).
 */
export function dayStrip(max = 90, today = new Date()) {
  const end = startOfDay(today);
  const logged = loggedDaySet();
  const first = logged.size ? Math.min(...logged) : end;
  const start = Math.min(Math.max(first, addDays(end, -(max - 1))), addDays(end, -6));
  const days = [];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const hasLog = logged.has(d);
    days.push({ dayStart: d, hasLog, over: hasLog && dayEnergy(new Date(d)).remaining < 0 });
  }
  return days;
}

// ---------------------------------------------------------------------------
// WaterEntry — one row per calendar day, created lazily on first "+" tap
// ---------------------------------------------------------------------------

function allWaterEntriesRaw() {
  return readJSON(STORAGE_KEYS.waterEntries, []);
}

function saveWaterEntries(entries) {
  writeJSON(STORAGE_KEYS.waterEntries, entries);
  notify();
}

/** All stored WaterEntry rows (no ordering guarantee). */
export function allWaterEntries() {
  return allWaterEntriesRaw();
}

/** Returns the stored WaterEntry for `date`, or a transient {date, glasses:0} if none exists yet. */
export function getWaterEntryForDay(date = new Date()) {
  const day = startOfDay(date);
  const found = allWaterEntriesRaw().find((w) => w.date === day);
  return found ?? { date: day, glasses: 0 };
}

/** Increments glasses for `date`, creating the row lazily if it doesn't exist yet. */
export function incrementWater(date = new Date()) {
  const day = startOfDay(date);
  const entries = allWaterEntriesRaw();
  const idx = entries.findIndex((w) => w.date === day);
  if (idx === -1) {
    entries.push({ date: day, glasses: 1, updatedAt: Date.now() });
  } else {
    entries[idx] = { ...entries[idx], glasses: entries[idx].glasses + 1, updatedAt: Date.now() };
  }
  saveWaterEntries(entries);
  return getWaterEntryForDay(day);
}

/** Sets the glasses for `date` to `glasses` (0 or more), creating the row if needed. */
export function setWater(date = new Date(), glasses = 0) {
  const day = startOfDay(date);
  const n = Math.max(0, Math.round(Number(glasses) || 0));
  const entries = allWaterEntriesRaw();
  const idx = entries.findIndex((w) => w.date === day);
  if (idx === -1 && n === 0) return { date: day, glasses: 0 };
  if (idx === -1) entries.push({ date: day, glasses: n, updatedAt: Date.now() });
  else entries[idx] = { ...entries[idx], glasses: n, updatedAt: Date.now() };
  saveWaterEntries(entries);
  return getWaterEntryForDay(day);
}

/** Decrements glasses for `date`, clamped >=0. No-op (never creates a row) if none exists yet. */
export function decrementWater(date = new Date()) {
  const day = startOfDay(date);
  const entries = allWaterEntriesRaw();
  const idx = entries.findIndex((w) => w.date === day);
  if (idx === -1) return { date: day, glasses: 0 };
  const nextGlasses = Math.max(0, entries[idx].glasses - 1);
  entries[idx] = { ...entries[idx], glasses: nextGlasses, updatedAt: Date.now() };
  saveWaterEntries(entries);
  return entries[idx];
}

/** Sync-only: merges a remote water row (LWW on updatedAt, ms epoch). `day` is "YYYY-MM-DD". */
export function applyRemoteWater(day, glasses, updatedAt) {
  const [y, m, d] = String(day).split("-").map(Number);
  const dayStart = startOfDay(new Date(y, m - 1, d));
  const entries = allWaterEntriesRaw();
  const idx = entries.findIndex((w) => w.date === dayStart);
  const localUpdatedAt = idx !== -1 ? entries[idx].updatedAt ?? 0 : -1;
  if (localUpdatedAt >= (updatedAt ?? 0)) return;
  const merged = { date: dayStart, glasses, updatedAt };
  if (idx === -1) entries.push(merged);
  else entries[idx] = merged;
  saveWaterEntries(entries);
}

// ---------------------------------------------------------------------------
// UserProfile — singleton row
// ---------------------------------------------------------------------------

const DEFAULT_PROFILE = Object.freeze({
  weightKg: 0,
  heightCm: 0,
  age: 0,
  sex: "male",
  activityLevel: "sedentary",
  targetDeltaKcal: 0,
  customTargetKcal: null,
  customProteinG: null,
  customCarbsG: null,
  customFatG: null,
});

export function getProfile() {
  const stored = readJSON(STORAGE_KEYS.userProfile, null);
  if (!stored) return { ...DEFAULT_PROFILE };
  return {
    ...DEFAULT_PROFILE,
    ...stored,
    sex: normalizeSex(stored.sex),
    activityLevel: normalizeActivityLevel(stored.activityLevel),
  };
}

/** Shallow-merges `patch` into the singleton profile and persists it. */
export function setProfile(patch) {
  const next = { ...getProfile(), ...patch, updatedAt: Date.now() };
  writeJSON(STORAGE_KEYS.userProfile, next);
  notify();
  return next;
}

// ---------------------------------------------------------------------------------------------
// Context notes: being sick, travelling, a celebration… on some days. Kept on the profile (so they
// sync to every phone and the server's Friday check-in reads them, api/_week.js weekNotes) and
// shown only to their owner and the AI coach.
// ---------------------------------------------------------------------------------------------

export const CONTEXT_KINDS = Object.freeze(["sick", "travel", "celebration", "period", "stress", "training", "other"]);
const CONTEXT_KEEP_DAYS = 60;
const CONTEXT_MAX = 30;

/** Every note, newest first. */
export function contextNotes(profile = getProfile()) {
  const list = Array.isArray(profile.contextNotes) ? profile.contextNotes : [];
  return list.filter((n) => n && Array.isArray(n.days) && n.days.length > 0).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

/** The notes that cover a day ("2026-11-17" or a Date/timestamp). */
export function contextNotesForDay(day) {
  const key = typeof day === "string" ? day : localDateString(day);
  return contextNotes().filter((n) => n.days.includes(key));
}

/** Adds or (with `id`) replaces a note. Days are local day keys; text is capped at 200 chars. */
export function saveContextNote({ id = null, kind, days, text = "" }) {
  const clean = [...new Set((days ?? []).filter((d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
  if (clean.length === 0) return null;
  const note = {
    id: id ?? generateId(),
    kind: CONTEXT_KINDS.includes(kind) ? kind : "other",
    days: clean.slice(-14),
    text: String(text ?? "").trim().slice(0, 200),
    createdAt: Date.now(),
  };
  // old notes go: the check-in only ever looks at the last week
  const oldest = localDateString(addDays(startOfDay(new Date()), -CONTEXT_KEEP_DAYS));
  const others = contextNotes().filter((n) => n.id !== note.id && n.days[n.days.length - 1] >= oldest);
  setProfile({ contextNotes: [note, ...others].slice(0, CONTEXT_MAX) });
  return note;
}

export function deleteContextNote(id) {
  const list = contextNotes();
  const next = list.filter((n) => n.id !== id);
  if (next.length === list.length) return false;
  setProfile({ contextNotes: next });
  return true;
}

/**
 * The maintenance the targets use when it's measured from the person's own logs: saved on the
 * profile and only replaced at the 30-day check-in (or when they turn it on in Profile), so a
 * weigh-in or a meal never moves the day's target. One morning's water weight used to swing it
 * by 200+ kcal. Null: the formula is used.
 */
export function maintenanceLock(profile = getProfile()) {
  if (profile.useLearnedTdee === false) return null;
  const lock = profile.maintenanceLock;
  return lock && Number(lock.tdee) > 0 ? lock : null;
}

/**
 * Measures maintenance now and saves it for the targets, when there's enough data (medium
 * confidence or better). Returns the saved lock, or null if it couldn't be measured.
 * @param {{source?:string, now?:number, weightsBefore?:number}} [opts]
 */
export function lockMaintenanceNow({ source = "checkin", now = Date.now(), weightsBefore } = {}) {
  const learned = learnedMaintenanceNow({ now, weightsBefore });
  if (!learned || learned.confidence === "low") return null;
  const lock = { tdee: learned.tdee, at: now, confidence: learned.confidence, source };
  setProfile({ maintenanceLock: lock });
  return lock;
}

/** TDEE/goals helper — custom-first resolution per NutritionMath.resolveUserGoals. */
export function computeGoals() {
  const profile = getProfile();
  return resolveUserGoals(profile, { learnedTdee: maintenanceLock(profile)?.tdee ?? null });
}

/** Share of exercise burn added back to the day's budget: this person's setting, else Auto. */
export function exerciseCreditRatio() {
  return creditRatioFor(getProfile());
}

/**
 * Records on the profile whether the target is using a learned maintenance, so Auto exercise
 * credit (here and on the Us page, which reads the synced profile) can account for it.
 * Writes only when it changes.
 */
export function syncLearnedTdeeFlag() {
  let profile = getProfile();
  // The switch to check-in-only maintenance first re-measured it for people already using it
  // ("kept"), from whatever the last couple of weeks of weigh-ins said: 2,900 kcal for one
  // person, 350 more than they'd had the day before. Those go back to the formula until their
  // next check-in measures it properly; nobody gets a measured maintenance outside a check-in
  // (or turning it on in Profile).
  if (profile.maintenanceLock?.source === "kept") {
    setProfile({ maintenanceLock: null });
    profile = getProfile();
  }
  const lock = maintenanceLock(profile);
  const on = Boolean(lock);
  const learned = lock;
  // The goals this phone really uses (learned maintenance included), so the Us board shows the
  // same budget as Home instead of working one out from the profile alone.
  const g = resolveUserGoals(profile, { learnedTdee: on ? learned.tdee : null });
  const appliedGoals = {
    calories: Math.round(g.targetCalories), proteinG: Math.round(g.proteinTargetG),
    carbsG: Math.round(g.carbsTargetG), fatG: Math.round(g.fatTargetG),
  };
  const valid = Object.values(appliedGoals).every((n) => Number.isFinite(n) && n > 0);
  const old = profile.appliedGoals ?? {};
  const goalsChanged = valid && (profile.appliedGoalsV !== GOALS_VERSION || Object.keys(appliedGoals).some((k) => old[k] !== appliedGoals[k]));
  const patch = {};
  if ((profile.learnedTdeeOn === true) !== on) patch.learnedTdeeOn = on;
  if (goalsChanged) { patch.appliedGoals = appliedGoals; patch.appliedGoalsV = GOALS_VERSION; }
  // Someone set up under an older method: note what their targets were and what they are now, once,
  // so the app can show them the change and why (js/ui/goals-update.js).
  if (valid && profile.goalsMethodV !== GOALS_VERSION && profileComplete(profile)) {
    const before = profile.appliedGoalsV === undefined && profile.appliedGoals ? old : goalsV1(profile, { learnedTdee: on ? learned.tdee : null });
    patch.goalsMethodV = GOALS_VERSION;
    patch.goalsChange = { v: GOALS_VERSION, at: Date.now(), from: before, to: appliedGoals };
  }
  if (Object.keys(patch).length) setProfile(patch);
  return on;
}

/**
 * How much more (or less) they eat at weekends than on weekdays, from the last few weeks of
 * complete days. Used for the weekend heads-up, so it quotes their own number instead of
 * lecturing. Friday, Saturday and Sunday count as the weekend.
 * @returns {null|{gap:number, weekend:number, weekday:number, weekends:number}}
 */
export function weekendGap({ now = Date.now(), weeks = 6 } = {}) {
  if (!(weeks > 0)) return null;
  const from = addDays(startOfDay(now), -(weeks * 7));
  const perDay = new Map();
  for (const e of allFoodEntries()) {
    if (e.isPending === true || e.analysisFailed === true) continue;
    if (e.timestamp < from || e.timestamp >= startOfDay(now)) continue;
    const key = localDateString(e.timestamp);
    perDay.set(key, (perDay.get(key) ?? 0) + (Number(e.calories) || 0));
  }
  const formula = resolveUserGoals(getProfile()).formulaTdee || 0;
  const weekend = [];
  const weekday = [];
  for (const [day, kcal] of perDay) {
    if (formula > 0 && kcal < formula * 0.5) continue; // half-logged day: not comparable
    const dow = new Date(`${day}T12:00:00`).getDay();
    (dow === 0 || dow === 5 || dow === 6 ? weekend : weekday).push(kcal);
  }
  if (weekend.length < 2 || weekday.length < 4) return null;
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  return {
    gap: Math.round(mean(weekend) - mean(weekday)),
    weekend: Math.round(mean(weekend)),
    weekday: Math.round(mean(weekday)),
    weekends: weekend.length,
  };
}

/**
 * The end of the first week after the first weigh-in ever. A new diet's first week drops mostly
 * water and glycogen (often 1–2 kg), which would read as a huge deficit, so weight trends start
 * after it.
 */
function waterWeekEnd() {
  const first = allWeightRaw().reduce((min, w) => Math.min(min, Number(w.timestamp) || Infinity), Infinity);
  return Number.isFinite(first) ? first + WATER_WEEK_DAYS * 86400000 : 0;
}

/**
 * Learned maintenance from the last 28 complete days (today is excluded: it isn't over).
 * Days logged at under half the formula maintenance are treated as incomplete and skipped,
 * because a forgotten dinner would otherwise make maintenance look far lower than it is.
 */
export function learnedMaintenanceNow({ now = Date.now(), windowDays = 28, weightsBefore } = {}) {
  const profile = getProfile();
  const formula = resolveUserGoals(profile).formulaTdee;
  if (!(formula > 0)) return null;

  const todayStart = startOfDay(now);
  const from = addDays(todayStart, -windowDays);
  const perDay = new Map();
  for (const e of allFoodEntries()) {
    if (e.isPending === true || e.analysisFailed === true) continue;
    if (e.timestamp < from || e.timestamp >= todayStart) continue;
    const key = localDateString(e.timestamp);
    perDay.set(key, (perDay.get(key) ?? 0) + (Number(e.calories) || 0));
  }
  const days = [...perDay.values()].filter((kcal) => kcal >= formula * 0.5).map((calories) => ({ calories }));

  const weights = allWeightEntries()
    .filter((w) => w.timestamp >= Math.max(from, waterWeekEnd()) && w.timestamp < (weightsBefore ?? todayStart + 86400000))
    .map((w) => ({ t: w.timestamp, kg: w.kg }));

  const out = learnedMaintenance({ days, weights, formulaTdee: formula });
  return out ? { ...out, formulaTdee: Math.round(formula), skippedDays: perDay.size - days.length } : null;
}

// ---------------------------------------------------------------------------
// Monthly review (nutrition.monthlyReview): every 30 days the weight trend is checked against the
// goal and the targets adjust themselves. The person sees what changed and can undo it.
// ---------------------------------------------------------------------------

const DAY_MS = 86400000;
const goalNumbers = (g) => ({
  calories: Math.round(g.targetCalories), proteinG: Math.round(g.proteinTargetG),
  carbsG: Math.round(g.carbsTargetG), fatG: Math.round(g.fatTargetG),
});

/** When the next check-in is due (ms), or null before the first weigh-in. */
export function reviewDueAt(profile = getProfile()) {
  if (Number(profile.nextReviewAt) > 0) return Number(profile.nextReviewAt);
  if (Number(profile.lastReviewAt) > 0) return Number(profile.lastReviewAt) + REVIEW_EVERY_DAYS * DAY_MS;
  // never reviewed: a month after the first weigh-in, so there's a month to look at
  const first = allWeightRaw().reduce((min, w) => Math.min(min, Number(w.timestamp) || Infinity), Infinity);
  return Number.isFinite(first) ? first + REVIEW_EVERY_DAYS * DAY_MS : null;
}

export function reviewIsDue(now = Date.now()) {
  const profile = getProfile();
  if (!profileComplete(profile)) return false;
  const due = reviewDueAt(profile);
  return due !== null && now >= due;
}

/** The check-in for the last 30 days, worked out but not applied. */
export function monthlyReviewNow({ now = Date.now() } = {}) {
  const profile = getProfile();
  const from = Math.max(now - REVIEW_EVERY_DAYS * DAY_MS, waterWeekEnd());
  const weights = allWeightRaw()
    .filter((w) => w.timestamp >= from && w.timestamp <= now)
    .map((w) => ({ t: w.timestamp, kg: w.kg }));
  // the check-in is when maintenance is measured again, from the last 30 days
  const fresh = profile.useLearnedTdee === false ? null : learnedMaintenanceNow({ now, windowDays: REVIEW_EVERY_DAYS });
  const measured = fresh && fresh.confidence !== "low" ? fresh : null;
  const learnedOn = Boolean(measured);
  const out = monthlyReview({ profile, weights, now, learnedOn });
  if (out.status === "ready" && measured) {
    // one check-in moves maintenance by 150 kcal at most: a month of data still carries noise,
    // and if the measurement is right the next check-in carries on in the same direction
    const current = maintenanceLock(profile)?.tdee ?? Math.round(resolveUserGoals(profile).formulaTdee);
    const step = Math.max(-REVIEW_MAX_MAINT_STEP_KCAL, Math.min(REVIEW_MAX_MAINT_STEP_KCAL, measured.tdee - current));
    const to = Math.round(current + step);
    out.patch.maintenanceLock = { tdee: to, at: now, confidence: measured.confidence, source: "checkin", measured: measured.tdee };
    out.maintenanceFrom = current;
    out.maintenanceTo = to;
    out.maintenanceMeasured = measured.tdee;
    out.maintenanceCapped = to !== measured.tdee;
  }
  return { ...out, learnedOn };
}

/** Applies a ready review to the profile and records it (with what to restore on undo). */
export function applyMonthlyReview(review, { now = Date.now() } = {}) {
  if (review?.status !== "ready") return null;
  const profile = getProfile();
  const from = goalNumbers(computeGoals());
  const prev = {};
  for (const k of Object.keys(review.patch)) prev[k] = profile[k] ?? null;
  setProfile({ ...review.patch, lastReviewAt: now, nextReviewAt: null });
  const to = goalNumbers(computeGoals());
  const { patch, status, ...facts } = review;
  const record = { ...facts, at: now, from, to, prev, undone: false };
  setProfile({ lastReview: record });
  return record;
}

/**
 * The check-in opens with the app, often before that morning's weigh-in. A weigh-in saved later
 * the same day is counted: the check-in is worked out again from where it started (its `prev`),
 * keeping its date and its Undo. Returns the new record, or null when there's nothing to count.
 */
export function recountMonthlyReview(now = Date.now()) {
  const r = getProfile().lastReview;
  if (!r || r.undone || !r.prev || !(Number(r.at) > 0) || startOfDay(r.at) !== startOfDay(now)) return null;
  const counted = Number(r.countedTo) || Number(r.at);
  if (!allWeightRaw().some((w) => Number(w.updatedAt ?? w.timestamp) > counted)) return null;
  const before = getProfile();
  setProfile({ ...r.prev });
  const review = monthlyReviewNow({ now });
  if (review.status !== "ready") {
    setProfile(Object.fromEntries(Object.keys(r.prev).map((k) => [k, before[k] ?? null])));
    return null;
  }
  const record = { ...applyMonthlyReview(review, { now: r.at }), countedTo: now };
  setProfile({ lastReview: record });
  return record;
}

/** Puts back what the last review changed. The check-in stays done; the next is in 30 days. */
export function undoMonthlyReview() {
  const r = getProfile().lastReview;
  if (!r || r.undone || !r.prev) return false;
  setProfile({ ...r.prev, lastReview: { ...r, undone: true } });
  return true;
}

/**
 * What the next check-in has to work with: the readings it will count (from 30 days before it,
 * after the first week of water weight), and how many days away it is. Null before any weigh-in.
 */
export function checkinWeighIns(now = Date.now()) {
  const due = reviewDueAt();
  if (!due) return null;
  const from = Math.max(due - REVIEW_EVERY_DAYS * DAY_MS, waterWeekEnd());
  const have = allWeightRaw().filter((w) => w.timestamp >= from && w.timestamp <= Math.max(now, from)).length;
  return { have, due, days: Math.max(0, Math.round((startOfDay(due) - startOfDay(now)) / DAY_MS)) };
}

/**
 * Home's weigh-in line, or null when there's nothing to say: weighed in today already, or it's
 * been under three days and no check-in is near. Kinds: "checkin" (one is within a week),
 * "gap" (3+ days since the last reading) and "never".
 */
export function weighInPrompt(now = Date.now()) {
  const weights = allWeightRaw();
  const today = startOfDay(now);
  if (weights.some((w) => w.timestamp >= today)) return null;
  const next = checkinWeighIns(now);
  if (next && next.days <= 7) return { kind: "checkin", days: next.days };
  // Friday's review is written from the week's weigh-ins: a reading this morning goes into it
  if (new Date(now).getDay() === 5) return { kind: "friday" };
  const last = weights.reduce((max, w) => Math.max(max, Number(w.timestamp) || 0), 0);
  if (!last) return { kind: "never" };
  const days = Math.round((today - startOfDay(last)) / DAY_MS);
  return days >= 3 ? { kind: "gap", days } : null;
}

/** Not enough weigh-ins yet: look again in a week. */
export function snoozeMonthlyReview({ now = Date.now(), days = 7 } = {}) {
  setProfile({ nextReviewAt: now + days * DAY_MS });
}

/** Sync-only: merges a remote profile row (LWW on updatedAt, ms epoch). */
export function applyRemoteProfile(data, updatedAt) {
  const stored = readJSON(STORAGE_KEYS.userProfile, null);
  const localUpdatedAt = stored?.updatedAt ?? -1;
  if (localUpdatedAt >= (updatedAt ?? 0)) return;
  writeJSON(STORAGE_KEYS.userProfile, { ...data, updatedAt });
  notify();
}

// ---------------------------------------------------------------------------
// Saved foods (quick re-log)
// ---------------------------------------------------------------------------

function allSavedFoodsRaw() {
  return readJSON(STORAGE_KEYS.savedFoods, []);
}

function saveSavedFoods(list) {
  writeJSON(STORAGE_KEYS.savedFoods, list);
  notify();
}

export function allSavedFoods() {
  return allSavedFoodsRaw();
}

/** Saves a food for quick re-logging later. `source` is copied but analysisItems is NEVER copied. */
export function addSavedFood({ name, calories, proteinG = 0, carbsG = 0, fatG = 0, micros = null, items = null, source = "manual", photoDataUrl = null, servings = 1, favorite = true, fromEntryId = null }) {
  const saved = {
    id: generateId(),
    name,
    calories,
    proteinG,
    carbsG,
    fatG,
    micros: cleanMicros(micros),
    // a grouped meal keeps its foods (one serving), so re-logging it keeps them editable
    items: Array.isArray(items) && items.length > 1 ? items : null,
    source: normalizeEntrySource(source),
    photoDataUrl,
    servings: normalizeServings(servings),
    favorite: favorite !== false,
    fromEntryId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const list = allSavedFoodsRaw();
  list.push(saved);
  saveSavedFoods(list);
  return saved;
}

export function deleteSavedFood(id) {
  const list = allSavedFoodsRaw();
  const next = list.filter((f) => f.id !== id);
  const changed = next.length !== list.length;
  if (changed) saveSavedFoods(next);
  return changed;
}

/**
 * Logs a saved food as a brand-new FoodEntry. `source` is copied from the saved food, but
 * `analysisItems` is intentionally left null so this never opens the AI results screen
 * (detection is on analysisItems presence, not on `source === "photo"` — see spec §6 state 3).
 */
export function logSavedFood(id, { timestamp = Date.now(), servings } = {}) {
  const saved = allSavedFoodsRaw().find((f) => f.id === id);
  if (!saved) return null;
  // A saved food's macros are always ONE serving; the multiplier is applied here.
  const n = normalizeServings(servings ?? saved.servings ?? 1);
  if (Array.isArray(saved.items) && saved.items.length > 0) {
    const items = saved.items.map((i) => ({ ...i, id: generateId() }));
    return addFoodEntry({
      name: saved.name,
      ...fieldsFromItems(items, n),
      servings: n,
      grouped: items.length > 1,
      source: saved.source,
      photoDataUrl: saved.photoDataUrl ?? null,
      timestamp,
      analysisItems: items,
    });
  }
  const base = {
    calories: saved.calories,
    proteinG: saved.proteinG,
    carbsG: saved.carbsG,
    fatG: saved.fatG,
    micros: cleanMicros(saved.micros),
  };
  return addFoodEntry({
    name: saved.name,
    ...totalsFor(base, n),
    base,
    servings: n,
    source: saved.source,
    photoDataUrl: saved.photoDataUrl ?? null,
    timestamp,
    analysisItems: null,
  });
}

/**
 * Creates or updates a saved (recurring) meal from one serving's items. With no `name`, the meal
 * is named after its foods. Nothing is logged.
 */
export function saveMealTemplate({ id = null, name = null, items, photoDataUrl = null }) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (list.length === 0) return null;
  const clean = list.map((i) => ({ ...i }));
  const { base } = fieldsFromItems(clean, 1);
  const fields = {
    name: (String(name ?? "").trim() || mealName(clean)).slice(0, 90),
    calories: Math.round(base.calories),
    proteinG: r1(base.proteinG),
    carbsG: r1(base.carbsG),
    fatG: r1(base.fatG),
    micros: base.micros,
    items: clean.length > 1 ? clean : null,
  };
  if (id) {
    const all = allSavedFoodsRaw();
    const idx = all.findIndex((f) => f.id === id);
    if (idx !== -1) {
      all[idx] = { ...all[idx], ...fields, updatedAt: Date.now() };
      saveSavedFoods(all);
      return all[idx];
    }
  }
  return addSavedFood({ ...fields, photoDataUrl, source: "manual", servings: 1 });
}

/**
 * The person's own foods, newest-favourite first then recently eaten, shaped like search results
 * (one serving each) so the food search can offer them before anything is typed.
 */
export function quickFoods(limit = 12) {
  const out = [];
  const seen = new Set();
  const push = (p) => {
    const key = String(p.name ?? "").trim().toLowerCase();
    if (!key || seen.has(key) || out.length >= limit) return;
    seen.add(key);
    out.push(p);
  };
  const favs = allSavedFoodsRaw().filter((f) => f.favorite !== false).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  for (const f of favs) {
    push({ barcode: null, name: f.name, brand: null, servingDescription: "1 serving", calories: f.calories, proteinG: f.proteinG, carbsG: f.carbsG, fatG: f.fatG, micros: f.micros ?? null, source: "mine", items: f.items ?? null });
  }
  const recent = allFoodEntriesRaw()
    .filter((e) => e.isPending !== true && e.analysisFailed !== true)
    .sort((a, b) => b.timestamp - a.timestamp);
  for (const e of recent) {
    const b = baseMacros(e);
    // a meal of several foods brings them along (one serving), so it unpacks back into
    // separate foods you can each edit, as a favourite does
    const items = Array.isArray(e.analysisItems) && e.analysisItems.length > 1 ? e.analysisItems : null;
    push({ barcode: null, name: e.name, brand: null, servingDescription: "1 serving", calories: Math.round(b.calories), proteinG: r1(b.proteinG), carbsG: r1(b.carbsG), fatG: r1(b.fatG), micros: b.micros ?? null, source: "mine", servingGrams: servingGramsOf(e), items });
  }
  return out;
}

/** What one serving of a logged meal weighs, when every food in it has a weight; else null. */
export function servingGramsOf(entry) {
  const parts = oneServingItems(entry);
  if (parts.length === 0 || parts.some((i) => !(Number(i.gramsEstimate) > 0))) return null;
  return Math.round(parts.reduce((a, i) => a + Number(i.gramsEstimate), 0));
}

/** True when an entry has already been hearted (matched by origin entry id, else by name). */
export function isFavorited(entry) {
  if (!entry) return false;
  const name = String(entry.name ?? "").trim().toLowerCase();
  return allSavedFoodsRaw().some(
    (f) => f.favorite !== false && (f.fromEntryId === entry.id || String(f.name ?? "").trim().toLowerCase() === name)
  );
}

/** Heart / un-heart an entry. Returns true when it is now a favourite. */
export function toggleFavorite(entryId) {
  const entry = getFoodEntry(entryId);
  if (!entry) return false;
  const name = String(entry.name ?? "").trim().toLowerCase();
  const list = allSavedFoodsRaw();
  const existing = list.find(
    (f) => f.favorite !== false && (f.fromEntryId === entry.id || String(f.name ?? "").trim().toLowerCase() === name)
  );
  if (existing) {
    deleteSavedFood(existing.id);
    return false;
  }
  const b = baseMacros(entry);
  addSavedFood({
    name: entry.name,
    calories: Math.round(b.calories),
    proteinG: Math.round(b.proteinG * 10) / 10,
    carbsG: Math.round(b.carbsG * 10) / 10,
    fatG: Math.round(b.fatG * 10) / 10,
    micros: scaleMicros(b.micros, 1),
    items: Array.isArray(entry.analysisItems) && entry.analysisItems.length > 1 ? entry.analysisItems : null,
    source: entry.source,
    photoDataUrl: entry.photoDataUrl ?? null,
    servings: entry.servings ?? 1,
    fromEntryId: entry.id,
  });
  return true;
}

// ---------------------------------------------------------------------------
// ExerciseEntry
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} ExerciseEntry
 * @property {string} id
 * @property {string} name - what the user called it ("Soccer", "Evening walk")
 * @property {string} activity - key in ACTIVITY_METS
 * @property {number} minutes
 * @property {string} intensity - easy | moderate | hard
 * @property {number} caloriesBurned - full estimated burn (NOT the credited share)
 * @property {number} timestamp
 * @property {number} updatedAt
 */

function allExerciseRaw() {
  return readJSON(STORAGE_KEYS.exerciseEntries, []);
}

function saveExercise(list) {
  writeJSON(STORAGE_KEYS.exerciseEntries, list);
  notify();
}

export function allExerciseEntries() {
  return allExerciseRaw();
}

/** Adds an exercise entry. caloriesBurned is estimated from the profile weight when omitted. */
/**
 * Estimates changed (net of resting burn, everyday METs), so exercise logged with the app's
 * own estimate is recalculated once. Calories someone typed from a watch or machine are kept.
 * The new updatedAt makes sync carry the corrected numbers to the server (and the Us page).
 */
const EXERCISE_ESTIMATE_VERSION = 3;

/** What the burn estimate needs to know about the person. */
export const bodyOf = (p) => ({ weightKg: p?.weightKg, heightCm: p?.heightCm, age: p?.age, sex: p?.sex });
export function refreshExerciseEstimates() {
  let v = 0;
  try { v = Number(localStorage.getItem("snapcal.exerciseEstimateV")) || 0; } catch { /* private mode */ }
  if (v >= EXERCISE_ESTIMATE_VERSION) return 0;
  const list = allExerciseRaw();
  let changed = 0;
  const now = Date.now();
  for (const e of list) {
    if (e.kcalEntered === true || !(e.minutes > 0)) continue;
    const fresh = estimateCaloriesBurned({ activity: e.activity, minutes: e.minutes, intensity: e.intensity, ...bodyOf(getProfile()) });
    if (fresh !== e.caloriesBurned) { e.caloriesBurned = fresh; e.updatedAt = now; changed += 1; }
  }
  if (changed) saveExercise(list);
  try { localStorage.setItem("snapcal.exerciseEstimateV", String(EXERCISE_ESTIMATE_VERSION)); } catch { /* private mode */ }
  return changed;
}

export function addExerciseEntry(fields = {}) {
  const now = Date.now();
  const activity = normalizeActivity(fields.activity);
  const intensity = normalizeIntensity(fields.intensity);
  const minutes = Math.max(0, Math.round(Number(fields.minutes) || 0));
  const burned = Number.isFinite(Number(fields.caloriesBurned)) && Number(fields.caloriesBurned) > 0
    ? Math.round(Number(fields.caloriesBurned))
    : estimateCaloriesBurned({ activity, minutes, intensity, ...bodyOf(getProfile()) });
  const entry = {
    id: fields.id ?? generateId(),
    name: fields.name ?? "",
    activity,
    minutes,
    intensity,
    caloriesBurned: burned,
    // true when they typed the kcal themselves (watch, machine) instead of the estimate
    kcalEntered: fields.kcalEntered === true,
    timestamp: fields.timestamp ?? now,
    updatedAt: fields.updatedAt ?? now,
  };
  const list = allExerciseRaw();
  list.push(entry);
  saveExercise(list);
  return entry;
}

export function updateExerciseEntry(id, patch) {
  const list = allExerciseRaw();
  const idx = list.findIndex((e) => e.id === id);
  if (idx === -1) return null;
  list[idx] = { ...list[idx], ...patch, updatedAt: patch.updatedAt ?? Date.now() };
  saveExercise(list);
  return list[idx];
}

export function deleteExerciseEntry(id) {
  const list = allExerciseRaw();
  const next = list.filter((e) => e.id !== id);
  const changed = next.length !== list.length;
  if (changed) saveExercise(next);
  return changed;
}

export function exerciseForDay(date = new Date()) {
  const day = localDateString(date instanceof Date ? date.getTime() : date);
  return allExerciseRaw()
    .filter((e) => localDateString(e.timestamp) === day)
    .sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * The day's calorie picture once exercise is taken into account.
 * `burned` is the full estimate; `credit` is the 60% share that actually raises the budget,
 * so the UI can show both rather than one blended number.
 */
export function dayEnergy(date = new Date()) {
  const goals = computeGoals();
  const totals = totalsForDay(date);
  const burned = exerciseForDay(date).reduce((sum, e) => sum + (e.caloriesBurned || 0), 0);
  const credit = exerciseCredit(burned, exerciseCreditRatio());
  const baseTarget = Math.round(goals.targetCalories);
  const adjustedTarget = baseTarget + credit;
  return {
    baseTarget,
    burned,
    credit,
    adjustedTarget,
    eaten: Math.round(totals.calories),
    remaining: adjustedTarget - Math.round(totals.calories),
  };
}

/** LWW merge of one remote exercise row (see js/sync.js). */
export function applyRemoteExercise(data, remoteUpdatedAt) {
  if (!data || typeof data !== "object" || typeof data.id !== "string") return;
  const stamp = Number.isFinite(remoteUpdatedAt) ? remoteUpdatedAt : Date.now();
  const list = allExerciseRaw();
  const idx = list.findIndex((e) => e.id === data.id);
  if (idx !== -1 && (list[idx].updatedAt ?? 0) >= stamp) return; // local is newer — keep it
  let row = { ...data, updatedAt: stamp };
  // A workout a watch sent without saying what it burned (api/_watch.js): estimated here, the
  // way exercise logged by hand is. The fresh updatedAt sends the number back to the server, so
  // the group's page shows it too.
  // (not one whose calories are already inside the watch's figure for the day)
  if (row.source === "watch" && row.kind !== "day" && row.watch?.inDay !== true && !(row.caloriesBurned > 0) && row.minutes > 0) {
    const kcal = estimateCaloriesBurned({ activity: row.activity, minutes: row.minutes, intensity: row.intensity, ...bodyOf(getProfile()) });
    if (kcal > 0) row = { ...row, caloriesBurned: kcal, kcalEntered: false, updatedAt: Math.max(Date.now(), stamp + 1) };
  }
  if (idx === -1) list.push(row); else list[idx] = row;
  saveExercise(list);
}

/** LWW merge of one remote favourite row. */
export function applyRemoteFavorite(data, remoteUpdatedAt) {
  if (!data || typeof data !== "object" || typeof data.id !== "string") return;
  const stamp = Number.isFinite(remoteUpdatedAt) ? remoteUpdatedAt : Date.now();
  const list = allSavedFoodsRaw();
  const idx = list.findIndex((f) => f.id === data.id);
  if (idx !== -1 && (list[idx].updatedAt ?? list[idx].createdAt ?? 0) >= stamp) return;
  const row = { ...data, updatedAt: stamp };
  if (idx === -1) list.push(row); else list[idx] = row;
  saveSavedFoods(list);
}

// ---------------------------------------------------------------------------
// WeightEntry
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} WeightEntry
 * @property {string} id
 * @property {string} day - YYYY-MM-DD, one entry per day (a second entry replaces the first)
 * @property {number} kg - always stored in kg; display units are a profile preference
 * @property {string|null} note
 * @property {number} timestamp
 * @property {number} updatedAt
 */

export const LB_PER_KG = 2.2046226218;

export const kgToLb = (kg) => (Number(kg) || 0) * LB_PER_KG;
export const lbToKg = (lb) => (Number(lb) || 0) / LB_PER_KG;

/** Display unit for weight — "kg" or "lb". Stored on the profile, so it follows the person. */
export function weightUnit() {
  return getProfile().weightUnit === "lb" ? "lb" : "kg";
}

export function setWeightUnit(unit) {
  setProfile({ weightUnit: unit === "lb" ? "lb" : "kg" });
}

/** Every stored reading, deleted ones included: a deleted reading stays as {deleted: true} so the
 *  deletion syncs to the server and other phones (otherwise it came back on the next full pull). */
function weightStored() {
  return readJSON(STORAGE_KEYS.weightEntries, []);
}

function allWeightRaw() {
  return weightStored().filter((w) => w.deleted !== true);
}

/** For js/sync.js: the readings to push, deletions included. */
export function weightRowsForSync() {
  return weightStored();
}

function saveWeight(list) {
  writeJSON(STORAGE_KEYS.weightEntries, list);
  notify();
}

/** Newest first. */
export function allWeightEntries() {
  return allWeightRaw().sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * Records a weight for a day. One reading per day: logging twice replaces the earlier value,
 * because two numbers for the same morning is noise, not data.
 */
export function addWeightEntry({ kg, timestamp = Date.now(), note = null } = {}) {
  const value = Number(kg);
  if (!Number.isFinite(value) || value <= 0 || value > 600) return null;

  const day = localDateString(timestamp);
  const list = weightStored();
  const idx = list.findIndex((w) => w.day === day && w.deleted !== true);
  const entry = {
    id: idx === -1 ? generateId() : list[idx].id,
    day,
    kg: Math.round(value * 10) / 10,
    note,
    timestamp,
    updatedAt: Date.now(),
  };
  if (idx === -1) list.push(entry); else list[idx] = entry;
  saveWeight(list);
  return entry;
}

export function deleteWeightEntry(id) {
  const list = weightStored();
  const idx = list.findIndex((w) => w.id === id && w.deleted !== true);
  if (idx === -1) return false;
  list[idx] = { ...list[idx], deleted: true, updatedAt: Date.now() };
  saveWeight(list);
  return true;
}

/** Undo for deleteWeightEntry: the reading comes back as it was (unless that day has a new one). */
export function restoreWeightEntry(entry) {
  if (!entry || typeof entry.id !== "string") return false;
  const list = weightStored();
  if (list.some((w) => w.day === entry.day && w.deleted !== true && w.id !== entry.id)) return false;
  const idx = list.findIndex((w) => w.id === entry.id);
  const { deleted: _gone, ...live } = entry; // no "deleted" key at all: the server filters on its absence
  const row = { ...live, updatedAt: Date.now() };
  if (idx === -1) list.push(row); else list[idx] = row;
  saveWeight(list);
  return true;
}

export function latestWeight() {
  return allWeightEntries()[0] ?? null;
}

/**
 * A 7-day rolling average, which is what you actually want to look at: day-to-day weight swings
 * by a kilo or two on water alone, and a raw line tempts people to read noise as progress.
 * @returns {Array<{day:string, kg:number, avg:number|null, timestamp:number}>} oldest first
 */
export function weightSeries(days = 90) {
  const cutoff = startOfDay(addDays(startOfDay(new Date()), -(days - 1)));
  const entries = allWeightRaw()
    .filter((w) => w.timestamp >= cutoff)
    .sort((a, b) => a.timestamp - b.timestamp);

  return entries.map((entry, i) => {
    const window = entries.slice(Math.max(0, i - 6), i + 1);
    const avg = window.reduce((sum, w) => sum + w.kg, 0) / window.length;
    return { day: entry.day, kg: entry.kg, avg: Math.round(avg * 10) / 10, timestamp: entry.timestamp };
  });
}

/**
 * Change over a window, using the rolling average at each end rather than single readings.
 * @returns {{from:number, to:number, delta:number, days:number}|null}
 */
export function weightChange(days = 30) {
  const series = weightSeries(days);
  if (series.length < 2) return null;
  const first = series[0];
  const last = series[series.length - 1];
  return {
    from: first.avg ?? first.kg,
    to: last.avg ?? last.kg,
    delta: Math.round(((last.avg ?? last.kg) - (first.avg ?? first.kg)) * 10) / 10,
    days: Math.max(1, Math.round((last.timestamp - first.timestamp) / 86400000)),
  };
}

/** LWW merge of a remote weight row (js/sync.js). */
export function applyRemoteWeight(data, remoteUpdatedAt) {
  if (!data || typeof data !== "object" || typeof data.id !== "string") return;
  const stamp = Number.isFinite(remoteUpdatedAt) ? remoteUpdatedAt : Date.now();
  const list = weightStored();
  const idx = list.findIndex((w) => w.id === data.id);
  if (idx !== -1 && (list[idx].updatedAt ?? 0) >= stamp) return;
  const row = { ...data, updatedAt: stamp };
  if (idx === -1) list.push(row); else list[idx] = row;
  saveWeight(list);
}

// ---------------------------------------------------------------------------
// Misc persisted flags
// ---------------------------------------------------------------------------

export function isNotifyBannerDismissed() {
  return readJSON(STORAGE_KEYS.notifyBannerDismissed, false) === true;
}

export function setNotifyBannerDismissed(value = true) {
  writeJSON(STORAGE_KEYS.notifyBannerDismissed, value === true);
  notify();
}

// ---------------------------------------------------------------------------
// Day summaries for the Us board
// ---------------------------------------------------------------------------

export const SUMMARY_DAYS = 30;

/**
 * One day exactly as Home shows it: calories eaten, the exercise boost, macros, meals, water,
 * and when the calories were eaten (by this phone's clock). The Us board shows these numbers
 * instead of adding things up again on the server, so a person's row always matches their Home.
 */
export function daySummary(date = new Date()) {
  const entries = entriesForDay(date);
  const totals = totalsForDay(date);
  const all = exerciseForDay(date);
  const burned = all.reduce((sum, e) => sum + (e.caloriesBurned || 0), 0);
  const workouts = all.filter((e) => e.kind !== "day"); // a watch's day total is calories, not a workout
  const split = { morning: 0, afternoon: 0, evening: 0 };
  for (const e of entries) {
    const h = new Date(e.timestamp).getHours();
    split[h < 11 ? "morning" : h < 17 ? "afternoon" : "evening"] += Number(e.calories) || 0;
  }
  const r = Math.round;
  return {
    calories: r(totals.calories), proteinG: r(totals.proteinG), carbsG: r(totals.carbsG), fatG: r(totals.fatG),
    meals: entries.filter((e) => e.isPending !== true).length, // the count Home shows
    burned: r(burned), credit: exerciseCredit(burned, exerciseCreditRatio()), sessions: workouts.length,
    water: Number(getWaterEntryForDay(date).glasses) || 0,
    morning: r(split.morning), afternoon: r(split.afternoon), evening: r(split.evening),
  };
}

/** The last SUMMARY_DAYS days that have anything in them, keyed "YYYY-MM-DD". */
export function recentDaySummaries(now = new Date()) {
  const out = {};
  for (let i = 0; i < SUMMARY_DAYS; i++) {
    const day = new Date(addDays(startOfDay(now), -i));
    const s = daySummary(day);
    if (s.meals || s.calories || s.sessions || s.water) out[localDateString(day)] = s;
  }
  return out;
}

/** Puts the recent day summaries on the profile (it syncs) when they changed. */
export function syncDaySummaries() {
  const daySummaries = recentDaySummaries();
  const profile = getProfile();
  if (JSON.stringify(profile.daySummaries ?? null) === JSON.stringify(daySummaries)) return false;
  const today = startOfDay(new Date());
  // the window they cover: a day in it that isn't listed had nothing on this phone
  setProfile({ daySummaries, daySummariesFrom: localDateString(addDays(today, -(SUMMARY_DAYS - 1))), daySummariesTo: localDateString(today) });
  return true;
}

/** Set up enough to have targets (same test the app uses before showing setup again). */
function profileComplete(p) {
  return p?.hasCompletedOnboarding === true || (Number(p?.weightKg) > 0 && Number(p?.heightCm) > 0 && Number(p?.age) > 0);
}
