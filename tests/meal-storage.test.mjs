// meal-storage.test.mjs — where the meals are kept on the phone (js/store.js): this month's
// meals, each earlier month and each photo under their own keys, so a save writes only what
// changed. These tests are about not losing anything: moving a phone over from the old single
// key, a full storage, a save cut short, another tab.
import test from "node:test";
import assert from "node:assert/strict";

/** A stand-in for the phone's storage: counts writes, can be given a size limit, can cut a save short. */
function makeStorage({ limit = Infinity } = {}) {
  const d = new Map();
  const api = {
    writes: [],
    failAfter: Infinity, // setItem calls allowed before one throws (a save cut short)
    limit,
    size: () => [...d.entries()].reduce((n, [k, v]) => n + k.length + v.length, 0),
    getItem: (k) => (d.has(k) ? d.get(k) : null),
    setItem(k, v) {
      const text = String(v);
      if (api.failAfter <= 0) { if (!api.atCut) api.atCut = new Map(d); throw new Error("cut short"); }
      api.failAfter -= 1;
      const next = api.size() - (d.has(k) ? k.length + d.get(k).length : 0) + k.length + text.length;
      if (next > api.limit) { const e = new Error("QuotaExceededError"); e.name = "QuotaExceededError"; throw e; }
      d.set(k, text);
      api.writes.push(k);
    },
    removeItem: (k) => { if (api.atCut) return; d.delete(k); }, // (after the cut nothing more happens: the app is gone)
    keys: () => [...d.keys()],
    raw: d,
  };
  return api;
}
/** The app closed and opened again on the same storage: nothing is remembered but what is stored. */
function reopen(storage) {
  const again = new Proxy(storage, {}); // another object over the same contents: the store starts from scratch
  globalThis.localStorage = again;
  return again;
}
const photo = (n, kb = 2) => `data:image/jpeg;base64,${String(n).padStart(4, "0")}${"A".repeat(kb * 1024)}`;
const at = (monthsAgo, day = 10) => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - monthsAgo); d.setDate(day); d.setHours(12, 0, 0, 0); return d.getTime(); };
const monthOf = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; };
const meal = (id, ts, extra = {}) => ({ id, name: `Meal ${id}`, calories: 300, proteinG: 10, carbsG: 30, fatG: 10, timestamp: ts, source: "manual", updatedAt: ts, photoDataUrl: null, ...extra });

globalThis.localStorage = makeStorage();
const store = await import("../js/store.js");
/** Every meal id that can be read back from what is stored right now, whatever state a save is in. */
function idsStored(storage) {
  const ids = new Set();
  const take = (key) => { try { for (const e of JSON.parse(storage.getItem(key) || "[]")) ids.add(e.id); } catch { /* not there */ } };
  take("snapcal.foodEntries"); // the old single key, while a phone still has it
  for (const m of JSON.parse(storage.getItem("snapcal.mealMonths") || "[]")) take(`snapcal.meals.${m}`);
  return ids;
}
const thisMonth = () => `snapcal.meals.${monthOf(at(0))}`;

test("meals are stored by month, each photo under its own key, and read back whole", () => {
  const s = reopen(makeStorage());
  const now = store.addFoodEntry(meal("now-1", at(0), { photoDataUrl: photo(1) }));
  store.addFoodEntry(meal("now-2", at(0, 11)));
  store.addFoodEntry(meal("old-1", at(2), { photoDataUrl: photo(2) }));
  store.addFoodEntry(meal("old-2", at(3)));
  assert.deepEqual(s.keys().sort(), ["snapcal.mealMonths", thisMonth(), `snapcal.meals.${monthOf(at(2))}`, `snapcal.meals.${monthOf(at(3))}`, "snapcal.photo.now-1", "snapcal.photo.old-1"].sort());
  assert.deepEqual(JSON.parse(s.getItem("snapcal.mealMonths")), [monthOf(at(3)), monthOf(at(2)), monthOf(at(0))]);
  const hot = JSON.parse(s.getItem(thisMonth()));
  assert.deepEqual(hot.map((e) => e.id), ["now-1", "now-2"], "this month's meals only");
  assert.ok(s.keys().filter((k) => k.startsWith("snapcal.meals.")).every((k) => !s.getItem(k).includes("base64")), "no photo inside the lists of meals");
  assert.equal(hot[0].photoRef, 1);
  assert.equal(s.getItem("snapcal.photo.now-1"), photo(1));
  assert.equal(now.photoDataUrl, photo(1), "in memory the meal still has its photo");

  reopen(s);
  const back = store.allFoodEntries();
  assert.deepEqual(back.map((e) => e.id).sort(), ["now-1", "now-2", "old-1", "old-2"]);
  assert.equal(back.find((e) => e.id === "now-1").photoDataUrl, photo(1));
  assert.equal(back.find((e) => e.id === "old-1").photoDataUrl, photo(2));
  assert.equal(back.find((e) => e.id === "old-2").photoDataUrl, null);
  assert.ok(back.every((e) => !("photoRef" in e)), "the marker is only for storage");
  assert.equal(store.entriesForDay(new Date(at(2))).length, 1);
});

test("a save writes only what changed: this month, and a photo only when it is new", () => {
  const s = reopen(makeStorage());
  for (let m = 0; m < 4; m++) for (let i = 0; i < 5; i++) store.addFoodEntry(meal(`m${m}-${i}`, at(m, 5 + i), { photoDataUrl: photo(m * 10 + i) }));
  s.writes.length = 0;
  store.addFoodEntry(meal("new", at(0, 20)));
  assert.deepEqual(s.writes, [thisMonth()], "a new meal today: one small write");
  s.writes.length = 0;
  store.updateFoodEntry("new", { calories: 450 });
  assert.deepEqual(s.writes, [thisMonth()]);
  s.writes.length = 0;
  store.addFoodEntry(meal("with-photo", at(0, 21), { photoDataUrl: photo(99) }));
  assert.deepEqual(s.writes, ["snapcal.photo.with-photo", thisMonth()], "its photo is written once, and before the meal that points at it");
  s.writes.length = 0;
  store.updateFoodEntry("with-photo", { calories: 500 });
  assert.deepEqual(s.writes, [thisMonth()], "and not again when the meal is edited");
  s.writes.length = 0;
  store.updateFoodEntry("m2-0", { calories: 123 });
  assert.deepEqual(s.writes, [`snapcal.meals.${monthOf(at(2))}`], "editing an old meal writes only its month");
  assert.equal(s.getItem("snapcal.foodEntries"), null, "the old single key is not used");
});

test("deleting a meal removes its photo; a month with nothing left is removed", () => {
  const s = reopen(makeStorage());
  store.addFoodEntry(meal("a", at(0), { photoDataUrl: photo(1) }));
  store.addFoodEntry(meal("b", at(2), { photoDataUrl: photo(2) }));
  store.deleteFoodEntry("a");
  assert.equal(s.getItem("snapcal.photo.a"), null);
  store.deleteFoodEntry("b");
  assert.equal(s.getItem("snapcal.photo.b"), null);
  assert.equal(s.getItem(`snapcal.meals.${monthOf(at(2))}`), null);
  assert.deepEqual(JSON.parse(s.getItem("snapcal.mealMonths")), []);
  reopen(s);
  assert.equal(store.allFoodEntries().length, 0);
});

test("a phone holding the old single key is read as it is, then moved over without losing anything", () => {
  const s = reopen(makeStorage());
  const legacy = [];
  for (let m = 0; m < 4; m++) for (let i = 0; i < 6; i++) legacy.push(meal(`m${m}-${i}`, at(m, 3 + i), { photoDataUrl: i % 2 ? photo(m * 10 + i, 4) : null, analysisItems: [{ name: "x", calories: 300 }] }));
  s.raw.set("snapcal.foodEntries", JSON.stringify(legacy));
  reopen(s);
  // before anything is saved, everything reads as before
  assert.equal(store.allFoodEntries().length, 24);
  assert.equal(store.allFoodEntries().find((e) => e.id === "m3-1").photoDataUrl, photo(31, 4));
  assert.deepEqual(s.keys(), ["snapcal.foodEntries"], "reading alone changes nothing");

  // at every single write of the move, every meal can still be read back from storage
  const real = s.setItem.bind(s);
  const seen = [];
  globalThis.localStorage.setItem = (k, v) => { real(k, v); seen.push(idsStored(s).size); };
  assert.equal(store.migrateMealStorage(), true);
  assert.ok(seen.length > 4);
  assert.ok(seen.every((n) => n === 24), `no meal is ever out of storage during the move (${[...new Set(seen)].join(",")})`);
  assert.equal(s.writes[0], "snapcal.foodEntries", "first the old key is rewritten without photos, which makes the room");
  assert.equal(store.migrateMealStorage(), false, "once is enough");

  assert.equal(s.getItem("snapcal.foodEntries"), null, "the old key is gone once everything it held is in its month");
  assert.deepEqual(JSON.parse(s.getItem(thisMonth())).map((e) => e.id), legacy.filter((e) => monthOf(e.timestamp) === monthOf(at(0))).map((e) => e.id));
  assert.equal(JSON.parse(s.getItem("snapcal.mealMonths")).length, 4);
  assert.equal(s.keys().filter((k) => k.startsWith("snapcal.photo.")).length, 12);
  reopen(s);
  const back = store.allFoodEntries();
  assert.equal(back.length, 24);
  for (const e of legacy) {
    const b = back.find((x) => x.id === e.id);
    assert.equal(b.photoDataUrl, e.photoDataUrl, `photo of ${e.id}`);
    assert.equal(b.photoTrimmed, undefined, `${e.id} keeps its photo`);
    assert.deepEqual({ ...b, photoDataUrl: null }, { ...e, photoDataUrl: null });
  }
});

test("a nearly full phone is moved over without dropping a single photo", () => {
  const legacy = [];
  for (let m = 0; m < 3; m++) for (let i = 0; i < 10; i++) legacy.push(meal(`m${m}-${i}`, at(m, 2 + i), { photoDataUrl: photo(m * 10 + i, 8) }));
  const text = JSON.stringify(legacy);
  // the old key takes 97% of the storage: no room for a second copy of the photos beside it
  const s = makeStorage({ limit: Math.round(("snapcal.foodEntries".length + text.length) / 0.97) });
  s.raw.set("snapcal.foodEntries", text);
  reopen(s);
  assert.equal(store.migrateMealStorage(), true);
  reopen(s);
  const back = store.allFoodEntries();
  assert.equal(back.length, 30);
  assert.equal(back.filter((e) => typeof e.photoDataUrl === "string" && e.photoDataUrl).length, 30, "every photo made it");
  assert.ok(back.every((e) => e.photoTrimmed !== true));
});

test("a phone full to the last character is moved over without losing a meal (the oldest photos may give way)", () => {
  const legacy = [];
  for (let m = 0; m < 3; m++) for (let i = 0; i < 10; i++) legacy.push(meal(`m${m}-${i}`, at(m, 2 + i), { photoDataUrl: photo(m * 10 + i, 8) }));
  const text = JSON.stringify(legacy);
  const s = makeStorage({ limit: "snapcal.foodEntries".length + text.length });
  s.raw.set("snapcal.foodEntries", text);
  reopen(s);
  assert.equal(store.migrateMealStorage(), true);
  reopen(s);
  const back = store.allFoodEntries();
  assert.equal(back.length, 30, "every meal");
  assert.ok(back.filter((e) => e.photoDataUrl).length >= 8, "and the newest photos at least");
  assert.ok(back.filter((e) => !e.photoDataUrl).every((e) => e.photoTrimmed === true), "one without its photo is marked, so the server's copy is kept");
});

test("storage full when a new photo arrives: the oldest photos give way, the new meal is saved", () => {
  const s = reopen(makeStorage());
  for (let i = 0; i < 20; i++) store.addFoodEntry(meal(`p${i}`, at(0, 1) + i * 60000, { photoDataUrl: photo(i, 8) }));
  s.limit = s.size() + 2000; // room for a meal's line, not for another 8 KB photo
  const added = store.addFoodEntry(meal("fresh", at(0, 2), { photoDataUrl: photo(99, 8) }));
  assert.equal(added.photoDataUrl, photo(99, 8));
  assert.equal(s.getItem("snapcal.photo.fresh"), photo(99, 8), "the new photo is stored");
  reopen(s);
  const back = store.allFoodEntries();
  assert.equal(back.length, 21, "no meal is lost");
  const trimmed = back.filter((e) => e.photoTrimmed === true);
  assert.ok(trimmed.length > 0 && trimmed.length <= 12, `some of the oldest gave up their photo (${trimmed.length})`);
  assert.ok(trimmed.every((e) => e.photoDataUrl === null && s.getItem(`snapcal.photo.${e.id}`) === null), "and their keys are gone, which is what made the room");
  assert.ok(back.filter((e) => e.photoDataUrl).length >= 8, "the newest keep theirs");
  assert.equal(back.find((e) => e.id === "p19").photoDataUrl, photo(19, 8));
});

test("nothing fits at all: the save fails loudly and what was stored is what is read next", () => {
  const s = reopen(makeStorage());
  store.addFoodEntry(meal("a", at(0)));
  s.limit = s.size(); // not one more character
  assert.throws(() => store.addFoodEntry(meal("b", at(0, 3), { name: "x".repeat(500) })));
  assert.deepEqual(store.allFoodEntries().map((e) => e.id), ["a"], "the meal that couldn't be saved isn't shown as if it were");
});

test("the move cut short at any point leaves every meal readable, and finishes the next time", () => {
  const legacy = [];
  for (let m = 0; m < 3; m++) for (let i = 0; i < 4; i++) legacy.push(meal(`m${m}-${i}`, at(m, 3 + i), { photoDataUrl: i % 2 ? photo(m * 10 + i, 3) : null }));
  const text = JSON.stringify(legacy);
  // how many writes the whole move takes
  const whole = makeStorage(); whole.raw.set("snapcal.foodEntries", text); reopen(whole); store.migrateMealStorage();
  const total = whole.writes.length;
  assert.ok(total >= 8);
  for (let n = 0; n < total; n++) {
    const s = makeStorage(); s.raw.set("snapcal.foodEntries", text); reopen(s);
    s.failAfter = n; // the app dies at its (n+1)th write
    try { store.migrateMealStorage(); } catch { /* it died */ }
    assert.ok(s.atCut, `write ${n + 1} was cut`);
    // the phone as it was at that moment, opened again
    const after = makeStorage(); for (const [k, v] of s.atCut) after.raw.set(k, v); reopen(after);
    const back = store.allFoodEntries();
    assert.deepEqual(back.map((e) => e.id).sort(), legacy.map((e) => e.id).sort(), `cut at write ${n + 1}: every meal is there, once`);
    for (const e of back) if (!e.photoDataUrl && legacy.find((x) => x.id === e.id).photoDataUrl) assert.equal(e.photoTrimmed, true, `cut at write ${n + 1}: a photo that didn't make it is marked, not broken`);
    // and the next save finishes the job
    store.migrateMealStorage();
    store.updateFoodEntry("m0-0", { calories: 301 });
    reopen(after);
    assert.equal(store.allFoodEntries().length, legacy.length);
    assert.equal(after.getItem("snapcal.foodEntries"), null);
  }
});

test("an older copy of the app still open writes the old key again: nothing is lost, and it is moved over again", () => {
  const s = reopen(makeStorage());
  store.addFoodEntry(meal("a", at(0)));
  store.addFoodEntry(meal("b", at(1)));
  // the older copy holds both meals in memory, edits one, adds one, and writes everything under the old key
  globalThis.localStorage.setItem("snapcal.foodEntries", JSON.stringify([meal("a", at(0), { calories: 777, updatedAt: Date.now() + 5000 }), meal("b", at(1)), meal("c", at(0, 12), { photoDataUrl: photo(5) })]));
  const back = store.allFoodEntries();
  assert.deepEqual(back.map((e) => e.id).sort(), ["a", "b", "c"]);
  assert.equal(back.find((e) => e.id === "a").calories, 777, "its newer edit stands");
  assert.equal(back.find((e) => e.id === "c").photoDataUrl, photo(5));
  assert.equal(store.migrateMealStorage(), true);
  assert.equal(s.getItem("snapcal.foodEntries"), null);
  assert.equal(s.getItem("snapcal.photo.c"), photo(5));
  reopen(s);
  assert.equal(store.allFoodEntries().length, 3);
});

test("the same meal in two parts: the newer copy stands", () => {
  const s = reopen(makeStorage());
  const m = monthOf(at(1));
  s.raw.set("snapcal.mealMonths", JSON.stringify([m]));
  s.raw.set(`snapcal.meals.${m}`, JSON.stringify([meal("x", at(1), { calories: 100, updatedAt: 1000 })]));
  s.raw.set("snapcal.foodEntries", JSON.stringify([meal("x", at(1), { calories: 250, updatedAt: 2000 })]));
  reopen(s);
  assert.deepEqual(store.allFoodEntries().map((e) => [e.id, e.calories]), [["x", 250]]);
});

test("a meal marked as having a photo that isn't in storage is treated as trimmed, never as broken", () => {
  const s = reopen(makeStorage());
  s.raw.set("snapcal.foodEntries", JSON.stringify([{ ...meal("lost", at(0)), photoRef: 1 }]));
  reopen(s);
  const [e] = store.allFoodEntries();
  assert.equal(e.photoDataUrl, null);
  assert.equal(e.photoTrimmed, true, "so the server's copy of the photo is left alone");
});

test("another tab's save is picked up", () => {
  const s = reopen(makeStorage());
  store.addFoodEntry(meal("mine", at(0)));
  assert.equal(store.allFoodEntries().length, 1);
  // the other tab wrote this month's part and a photo (this tab only sees the storage change)
  const theirs = [meal("mine", at(0)), { ...meal("theirs", at(0, 12)), photoRef: 1 }];
  globalThis.localStorage.setItem("snapcal.photo.theirs", photo(7));
  globalThis.localStorage.setItem(thisMonth(), JSON.stringify(theirs));
  const back = store.allFoodEntries();
  assert.deepEqual(back.map((e) => e.id), ["mine", "theirs"]);
  assert.equal(back[1].photoDataUrl, photo(7));
  assert.equal(store.entriesForDay(new Date(at(0, 12))).length, 1, "and the by-day lookups follow");
});

test("the lookups by day follow every change", () => {
  reopen(makeStorage());
  const day = new Date(at(0, 15));
  assert.equal(store.entriesForDay(day).length, 0);
  const a = store.addFoodEntry(meal("a", day.getTime()));
  assert.equal(store.entriesForDay(day).length, 1);
  assert.ok(store.loggedDayKeys().size === 1);
  const list = store.entriesForDay(day);
  list.push("junk");
  assert.equal(store.entriesForDay(day).length, 1, "what a caller does to the list it got stays with the caller");
  store.updateFoodEntry(a.id, { timestamp: at(0, 16) });
  assert.equal(store.entriesForDay(day).length, 0);
  assert.equal(store.entriesForDay(new Date(at(0, 16))).length, 1);
  store.deleteFoodEntry(a.id);
  assert.equal(store.loggedDayKeys().size, 0);
  assert.equal(store.totalsForDay(new Date(at(0, 16))).calories, 0);
});

test("a month whose meals didn't change isn't even looked at; one changed in place by mistake is still saved in the end", () => {
  const s = reopen(makeStorage());
  for (let m = 0; m < 3; m++) for (let i = 0; i < 3; i++) store.addFoodEntry(meal(`m${m}-${i}`, at(m, 5 + i)));
  store.updateFoodEntry("m0-0", { calories: 310 }); // (the first save after opening looks at everything; from here on only what changed)
  const stringify = JSON.stringify;
  let turnedToText = 0;
  JSON.stringify = (v, ...rest) => { if (Array.isArray(v) && v[0]?.id?.startsWith?.("m")) turnedToText += 1; return stringify(v, ...rest); };
  try {
    store.updateFoodEntry("m0-1", { calories: 320 });
    assert.equal(turnedToText, 1, "only this month was turned into text");
    turnedToText = 0;
    store.updateFoodEntry("m2-1", { calories: 330 });
    assert.equal(turnedToText, 1, "only the month of the meal that changed");
  } finally { JSON.stringify = stringify; }

  // a meal changed in place (nothing in the app does this; if something ever did)
  store.allFoodEntries().find((e) => e.id === "m1-0").calories = 999;
  store.updateFoodEntry("m0-2", { calories: 340 }); // an ordinary save elsewhere doesn't notice it
  assert.equal(JSON.parse(s.getItem(`snapcal.meals.${monthOf(at(1))}`)).find((e) => e.id === "m1-0").calories, 300);
  store.flushMealStorage(); // the app goes to the background
  assert.equal(JSON.parse(s.getItem(`snapcal.meals.${monthOf(at(1))}`)).find((e) => e.id === "m1-0").calories, 999, "it is saved all the same");
  reopen(s);
  assert.equal(store.allFoodEntries().find((e) => e.id === "m1-0").calories, 999);
});

test("dropping old photos to make room is saved even though the meals themselves are the same objects", () => {
  const s = reopen(makeStorage());
  for (let i = 0; i < 12; i++) store.addFoodEntry(meal(`old${i}`, at(1, 3) + i * 60000, { photoDataUrl: photo(i, 6) }));
  for (let i = 0; i < 9; i++) store.addFoodEntry(meal(`new${i}`, at(0, 3) + i * 60000, { photoDataUrl: photo(50 + i, 6) }));
  s.limit = s.size() + 1500;
  store.addFoodEntry(meal("fresh", at(0, 4), { photoDataUrl: photo(99, 6) }));
  reopen(s);
  const back = store.allFoodEntries();
  assert.equal(back.length, 22);
  const lastMonth = JSON.parse(s.getItem(`snapcal.meals.${monthOf(at(1))}`));
  const gone = back.filter((e) => e.photoTrimmed === true).map((e) => e.id);
  assert.ok(gone.length > 0 && gone.every((id) => id.startsWith("old")), "last month's photos gave way");
  assert.ok(gone.every((id) => lastMonth.find((e) => e.id === id).photoTrimmed === true && !lastMonth.find((e) => e.id === id).photoRef), "and last month's list says so, though no meal in it was replaced");
  assert.equal(back.find((e) => e.id === "fresh").photoDataUrl, photo(99, 6));
});

test("\"used the app before the update\" is told from the new layout as well as the old one", async () => {
  const { usedBefore } = await import("../js/ui/push-ui.js");
  const since = Date.parse("2026-12-22T00:00:00Z");
  const box = (items) => ({ getItem: (k) => (k in items ? items[k] : null) });
  const m = (ts) => JSON.stringify([{ id: "a", timestamp: ts }]);
  assert.equal(usedBefore(box({}), since), false, "a new phone");
  assert.equal(usedBefore(box({ "snapcal.foodEntries": m(since - 864e5) }), since), true, "the old key, a meal from before");
  assert.equal(usedBefore(box({ "snapcal.foodEntries": m(since + 864e5) }), since), false, "the old key, only meals from after");
  assert.equal(usedBefore(box({ "snapcal.mealMonths": '["2026-11","2026-12"]' }), since), true, "a month before the update's");
  assert.equal(usedBefore(box({ "snapcal.mealMonths": '["2026-12"]', "snapcal.meals.2026-12": m(since - 3600e3) }), since), true, "the update's own month, a meal from before it");
  assert.equal(usedBefore(box({ "snapcal.mealMonths": '["2026-12"]', "snapcal.meals.2026-12": m(since + 3600e3) }), since), false, "signed up after the update, the same month");
  assert.equal(usedBefore(box({ "snapcal.mealMonths": '["0000-00","2027-01"]', "snapcal.meals.2027-01": m(since + 20 * 864e5) }), since), false);
  assert.equal(usedBefore(box({ "snapcal.mealMonths": "not json" }), since), false, "unreadable: nobody is told about an update they never saw");
});
