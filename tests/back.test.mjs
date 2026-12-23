// The phone's Back button closes what's on top instead of leaving the app (js/back.js), and the
// shared sheet code no longer opens twice, hangs after an interrupted swipe, or closes while
// someone scrolls back up inside it (js/ui/sheet.js).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const { createBackStack, isAppleTouch } = await import("../js/back.js");
const { mayPullSheet } = await import("../js/ui/sheet.js");

/** A stand-in for the browser's history: counts our steps, and delivers popstate when told to. */
function fakeBrowser() {
  const hist = { steps: 0, backs: 0, pushState() { this.steps += 1; }, back() { this.backs += 1; this.steps -= 1; } };
  const timers = [];
  const later = (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; };
  const cancel = (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };
  const runTimers = (maxMs = Infinity) => { for (const t of timers.splice(0).filter((x) => x.ms <= maxMs || timers.push(x) < 0)) t.fn(); };
  return { hist, later, cancel, runTimers, timers };
}

test("Back closes the newest thing open, one per press, and the app is not left", () => {
  const { hist, later, cancel } = fakeBrowser();
  const back = createBackStack({ hist, later, cancel });
  const log = [];
  let leaveA = null, leaveB = null;
  leaveA = back.enter(() => { log.push("A closed"); leaveA(); });
  assert.equal(hist.steps, 1, "one step is kept while something is open");
  leaveB = back.enter(() => { log.push("B closed"); leaveB(); });
  assert.equal(hist.steps, 1, "still one step, however many things are open");

  hist.steps -= 1; // the person presses Back: the browser takes our step
  assert.equal(back.pop(), "closed");
  assert.deepEqual(log, ["B closed"], "the newest closes first");
  assert.equal(hist.steps, 1, "a new step is kept for what is still open");

  hist.steps -= 1;
  assert.equal(back.pop(), "closed");
  assert.deepEqual(log, ["B closed", "A closed"]);
  assert.equal(hist.steps, 0, "nothing open: the next Back is the phone's own");
  assert.equal(back.pop(), "none");
});

test("closed by its own button, the kept step is taken back quietly, and reused if something opens right after", () => {
  const { hist, later, cancel, runTimers, timers } = fakeBrowser();
  const back = createBackStack({ hist, later, cancel });
  const leave = back.enter(() => {});
  leave(); // closed with its own button
  assert.equal(hist.backs, 0, "not at once: the next sheet may be on its way");
  // closing one sheet to open the next (a barcode lookup, then Add food) keeps the same step
  const leave2 = back.enter(() => {});
  runTimers();
  assert.equal(hist.backs, 0);
  assert.equal(hist.steps, 1);
  leave2();
  runTimers(1000);
  assert.equal(hist.backs, 1, "nothing left open: our step is taken back");
  assert.equal(back.pop(), "ours", "and the popstate it causes closes nothing");
  assert.equal(back.depth(), 0);
  assert.equal(timers.length, 0, "nothing left waiting");
});

test("something opened while our own step back is on its way still gets its Back", () => {
  const { hist, later, cancel, runTimers } = fakeBrowser();
  const back = createBackStack({ hist, later, cancel });
  back.enter(() => {})();
  runTimers(1000); // our hist.back() is now on its way
  let closed = false;
  let leave = null;
  leave = back.enter(() => { closed = true; leave(); });
  assert.equal(hist.steps, 0, "no new step until the old one has landed");
  assert.equal(back.pop(), "ours");
  assert.equal(hist.steps, 1, "now it has one");
  hist.steps -= 1;
  assert.equal(back.pop(), "closed");
  assert.equal(closed, true);
});

test("a Back that never arrives does not leave Back ignored for good", () => {
  const { hist, later, cancel, runTimers } = fakeBrowser();
  const back = createBackStack({ hist, later, cancel });
  back.enter(() => {})();
  runTimers(1000);      // our step back is sent...
  runTimers();          // ...and its popstate never comes: give up waiting for it
  let closed = false;
  back.enter(() => { closed = true; });
  hist.steps -= 1;
  assert.equal(back.pop(), "closed", "the next press is treated as the person's");
  assert.equal(closed, true);
});

test("something that fails to close is still let go, so Back is never stuck on it", () => {
  const { hist, later, cancel } = fakeBrowser();
  const back = createBackStack({ hist, later, cancel });
  back.enter(() => { throw new Error("boom"); });
  const err = console.error; console.error = () => {};
  try { assert.equal(back.pop(), "closed"); } finally { console.error = err; }
  assert.equal(back.depth(), 0);
});

test("iPhones and iPads are left alone: there is no Back button, and an edge swipe would close sheets", () => {
  assert.equal(isAppleTouch({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone" }), true);
  assert.equal(isAppleTouch({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 5 }), true, "an iPad");
  assert.equal(isAppleTouch({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 0 }), false, "a Mac");
  assert.equal(isAppleTouch({ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 7)", platform: "Linux armv81" }), false);
});

// --- pulling a sheet down ---------------------------------------------------------------------

/** A tiny stand-in for elements: parent links, scroll numbers, and what closest() should find. */
function el({ parent = null, scrollTop = 0, scrollHeight = 100, clientHeight = 100, overflowY = "visible", matches = "" } = {}) {
  const node = { nodeType: 1, parentNode: parent, scrollTop, scrollHeight, clientHeight, overflowY, matches,
    closest(sel) { for (let n = node; n; n = n.parentNode) if (n.matches && sel.includes(n.matches)) return n; return null; } };
  return node;
}
const styleOf = (n) => ({ overflowY: n.overflowY });

test("a sheet is pulled down only by a touch that isn't scrolling something or dragging a control", () => {
  const root = el();
  const panel = el({ parent: root });
  const body = el({ parent: panel, overflowY: "auto", scrollHeight: 900, clientHeight: 500 });
  const row = el({ parent: body });
  assert.equal(mayPullSheet(row, panel, styleOf), true, "at the top of the list, pulling down closes");
  body.scrollTop = 140;
  assert.equal(mayPullSheet(row, panel, styleOf), false, "scrolled down, the same move scrolls back up");

  // a sheet whose scrolling part is not the usual body (the "what's new" list)
  const list = el({ parent: panel, overflowY: "auto", scrollHeight: 800, clientHeight: 400, scrollTop: 60 });
  assert.equal(mayPullSheet(el({ parent: list }), panel, styleOf), false, "any scrolled part counts, not only .sheet-panel-body");
  list.scrollTop = 0;
  assert.equal(mayPullSheet(el({ parent: list }), panel, styleOf), true);

  // something scrolled BEHIND the sheet is not the sheet's business
  root.scrollTop = 300; root.scrollHeight = 2000; root.clientHeight = 800; root.overflowY = "auto";
  assert.equal(mayPullSheet(el({ parent: panel }), panel, styleOf), true);

  // things dragged for their own sake
  assert.equal(mayPullSheet(el({ parent: panel, matches: "input[type=range]" }), panel, styleOf), false, "a slider");
  assert.equal(mayPullSheet(el({ parent: panel, matches: "canvas" }), panel, styleOf), false, "a drawing");
  assert.equal(mayPullSheet(el({ parent: el({ parent: panel, matches: "[data-no-sheet-drag]" }) }), panel, styleOf), false, "a photo being cropped");
});

test("the shared sheet code handles the interrupted touch, the double tap and Back", async () => {
  const src = await readFile(new URL("../js/ui/sheet.js", import.meta.url), "utf8");
  assert.match(src, /addEventListener\("touchcancel"/, "a touch the phone takes over puts the sheet back");
  assert.match(src, /Date\.now\(\) - openedAt >= SETTLE_MS/, "the tap that opened a sheet cannot close it through the backdrop");
  assert.equal((src.match(/const twin = alreadyOpen\(render\)/g) || []).length, 2, "sheets and full-screen covers both refuse to open twice");
  assert.equal((src.match(/leave = enterLayer\(/g) || []).length, 2, "sheets and full-screen covers both close on Back");
  // everything else that opens over the app tells back.js too
  for (const [file, what] of [["../js/app.js", "the + menu and Profile"], ["../js/ui/radio.js", "the full-screen radio"], ["../js/ui/action-sheet.js", "menus"], ["../js/ui/checkin-reveal.js", "the monthly check-in"], ["../js/ui/profile.js", "redo setup"]]) {
    assert.match(await readFile(new URL(file, import.meta.url), "utf8"), /enterLayer\(/, what);
  }
});

test("each tab keeps its own place on the page", async () => {
  const app = await readFile(new URL("../js/app.js", import.meta.url), "utf8");
  assert.match(app, /function goToTab\(tab[^)]*\) \{[\s\S]*?rememberScroll\(\);[\s\S]*?restoreScroll\(\);\n\}/, "leaving a tab remembers its place; arriving restores it");
  assert.equal((app.match(/selectedTab = /g) || []).length, 3, "tabs change in one place (plus the two at start-up)");
});
