import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shouldPlay, introKind, dayOf, INTRO_HASH } from "../js/intro.js";

const store = (v) => ({ getItem: () => v });

test("intro plays on a normal start, not after a silent auto-update", () => {
  assert.equal(shouldPlay(store(null)), true);
  assert.equal(shouldPlay(store("1")), false);
  assert.equal(shouldPlay({ getItem() { throw new Error("private"); } }), true);
});

test("intro design is a Fluid share hash and the engine is served from our own origin", () => {
  assert.match(INTRO_HASH, /^#p=[-\d.,]+$/);
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(html.indexOf('src="/js/intro.js"') < html.indexOf('src="/js/app.js"'), "intro runs before the app");
  assert.match(readFileSync(new URL("../js/intro.js", import.meta.url), "utf8"), /import\("\/vendor\/fluid-bg\/core\.js"\)/);
  assert.doesNotMatch(readFileSync(new URL("../vendor/fluid-bg/core.js", import.meta.url), "utf8"), /sourceMappingURL/);
});

test("intro shows only the flame: no wordmark or tagline", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const intro = html.slice(html.indexOf('<div id="intro"'), html.indexOf('<div id="app-root"'));
  assert.match(intro, /class="intro-flame"/);
  assert.doesNotMatch(intro.replace(/<[^>]+>/g, ""), /\S/, "no visible text inside the intro");
});

test("the full opening plays once a day; opening again the same day goes straight in", () => {
  const session = store(null);
  const day = "2026-12-26";
  assert.equal(introKind({ session, local: store(null), today: day }), "full", "never played on this phone");
  assert.equal(introKind({ session, local: store("2026-12-25"), today: day }), "full", "first open today");
  assert.equal(introKind({ session, local: store(day), today: day }), "quick", "opened again today");
  assert.equal(introKind({ session: store("1"), local: store(null), today: day }), "none", "after a silent update there is none at all");
  assert.equal(introKind({ session, local: { getItem() { throw new Error("private"); } }, today: day }), "full", "can't tell: play it");
  assert.equal(dayOf(new Date(2026, 0, 5, 23, 59)), "2026-01-05", "this phone's own calendar day");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /#intro\.intro-quick \.intro-flame, \.intro-again #intro \.intro-flame \{ opacity: 1/, "the mark is there at once on a quick open");
  // the script that runs before the first paint decides the same way, with the same key
  const boot = readFileSync(new URL("../js/theme-boot.js", import.meta.url), "utf8");
  assert.match(boot, /snapcal\.introDay/);
  assert.match(boot, /classList\.add\("intro-again"\)/);
  const seen = [];
  const run = (stored, updated) => {
    const html = { classList: { add: (c) => seen.push(c) }, setAttribute() {} };
    const d = new Date();
    new Function("localStorage", "sessionStorage", "document", "window", "matchMedia", boot)(
      { getItem: (k) => (k === "snapcal.introDay" ? stored : null) }, { getItem: () => (updated ? "1" : null) },
      { documentElement: html, querySelector: () => null }, {}, () => ({ matches: false }));
    return seen.splice(0);
  };
  assert.deepEqual(run(dayOf(), false), ["intro-again"], "same day: the mark from the first paint");
  assert.deepEqual(run("2020-01-01", false), [], "another day: the full opening");
  assert.deepEqual(run(dayOf(), true), [], "after a silent update: nothing");
});
