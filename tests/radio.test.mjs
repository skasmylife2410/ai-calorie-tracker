// radio.test.mjs — the group radio: one queue, the same second for everyone.
import test from "node:test";
import assert from "node:assert/strict";

const { stationAt, youtubeId, isoSeconds, MAX_TRACK_S } = await import("../api/_radio.js");
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const { clock, offsetAt, advance, looksLikeLink } = await import("../js/ui/radio.js");
const { searchText, pickMatch } = await import("../js/ui/radio-spotify.js");

const T0 = Date.parse("2026-12-19T15:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const track = (id, addedSec, extra = {}) => ({ id, yt: "dQw4w9WgXcQ", title: id, duration_s: 200, added_by: "ana", added_at: iso(T0 + addedSec * 1000), started_at: null, ended_at: null, ...extra });

test("YouTube links of every shape give the video id; anything else doesn't", () => {
  for (const url of ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s", "https://youtu.be/dQw4w9WgXcQ?si=abc", "music.youtube.com/watch?v=dQw4w9WgXcQ", "https://m.youtube.com/shorts/dQw4w9WgXcQ", "https://www.youtube.com/embed/dQw4w9WgXcQ", "dQw4w9WgXcQ"]) {
    assert.equal(youtubeId(url), "dQw4w9WgXcQ", url);
  }
  for (const bad of ["", "https://vimeo.com/123", "https://evil.example/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/watch?v=short", "javascript:alert(1)"]) assert.equal(youtubeId(bad), null, bad);
  assert.equal(isoSeconds("PT3M42S"), 222);
  assert.equal(isoSeconds("PT1H2S"), 3602);
  assert.ok(MAX_TRACK_S >= 600);
});

test("a queue nobody is hearing waits; the first listener starts it", () => {
  const rows = [track("a", 0), track("b", 5)];
  const idle = stationAt(rows, T0 + 60000, { listening: false });
  assert.equal(idle.current, null);
  assert.deepEqual(idle.changes, []);
  assert.equal(idle.queue.length, 2);
  const on = stationAt(rows, T0 + 60000, { listening: true });
  assert.equal(on.current.id, "a");
  assert.deepEqual(on.changes, [{ id: "a", started_at: iso(T0 + 60000) }]);
  assert.deepEqual(on.queue.map((t) => t.id), ["b"]);
});

test("songs follow each other without a gap, and a song that ran out is closed", () => {
  const rows = [track("a", 0, { started_at: iso(T0) }), track("b", 5), track("c", 9)];
  // 205 s in: a (200 s) is over, b started the moment a ended
  const s = stationAt(rows, T0 + 205000, { listening: true });
  assert.equal(s.current.id, "b");
  assert.equal(s.current.started_at, iso(T0 + 200000));
  assert.deepEqual(s.changes, [{ id: "a", ended_at: iso(T0 + 200000) }, { id: "b", started_at: iso(T0 + 200000) }]);
  // the song on air keeps playing with nobody tuned in, but the next one waits
  const later = stationAt(rows, T0 + 260000, { listening: false });
  assert.equal(later.current, null);
  assert.deepEqual(later.changes, [{ id: "a", ended_at: iso(T0 + 200000) }]);
  // after a long silence the next song starts now, not in the past
  const morning = stationAt(rows, T0 + 3600000, { listening: true });
  assert.equal(morning.current.started_at, iso(T0 + 3600000));
});

test("the phone carries the station forward between polls the same way", () => {
  const state = { current: { id: "a", startedAt: T0, duration: 200 }, queue: [{ id: "b", duration: 100 }, { id: "c", duration: 50 }] };
  assert.equal(advance(state, T0 + 100000).current.id, "a");
  const next = advance(state, T0 + 250000);
  assert.equal(next.current.id, "b");
  assert.equal(next.current.startedAt, T0 + 200000);
  assert.equal(Math.round(offsetAt(next.current, T0 + 250000)), 50);
  assert.equal(advance(state, T0 + 400000).current, null);
  // a song whose length nobody knows yet doesn't end by itself
  assert.equal(advance({ current: { id: "x", startedAt: T0, duration: null }, queue: [] }, T0 + 9e6).current.id, "x");
  assert.equal(clock(187), "3:07");
  assert.equal(looksLikeLink("https://youtu.be/dQw4w9WgXcQ"), true);
  assert.equal(looksLikeLink("karol g provenza"), false);
});

test("Spotify: a video title becomes a search, and only a track of about the same length matches", () => {
  assert.equal(searchText("KAROL G - PROVENZA (Official Video)"), "KAROL G PROVENZA");
  assert.equal(searchText("Bad Bunny ft. Chencho Corleone - Me Porto Bonito [Letra] | 4K"), "Bad Bunny Chencho Corleone Me Porto Bonito");
  assert.equal(searchText("Provenza", "KAROL G - Topic"), "KAROL G Provenza");
  const items = [{ uri: "spotify:track:live", duration_ms: 420000 }, { uri: "spotify:track:studio", duration_ms: 211000 }];
  assert.equal(pickMatch(items, 210).uri, "spotify:track:studio");
  assert.equal(pickMatch(items, 100), null, "nothing close: silent rather than the wrong song");
  assert.equal(pickMatch(items, null).uri, "spotify:track:live", "length unknown: Spotify's first answer");
  assert.equal(pickMatch([], 210), null);
});

test("ads: the radio uses YouTube's regular player, so a Premium sign-in in the browser counts", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../js/ui/radio.js", import.meta.url), "utf8");
  // youtube-nocookie.com never sees the person's YouTube sign-in: Premium members got ads anyway
  assert.ok(!/host:\s*["'`]https:\/\/www\.youtube-nocookie/.test(src), "the player isn't the no-cookie one");
  assert.match(src, /accounts\.google\.com\/ServiceLogin\?service=youtube/, "the note links to YouTube's sign-in");
  const vercel = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  const csp = vercel.headers[0].headers.find((h) => h.key === "Content-Security-Policy").value;
  assert.match(csp, /frame-src[^;]*https:\/\/www\.youtube\.com\/embed\//);
  for (const lang of ["en", "es"]) {
    const ads = JSON.parse(await readFile(new URL(`../i18n/${lang}.json`, import.meta.url), "utf8")).radio.ads;
    assert.match(ads.how, /Premium/, "says plainly that it takes YouTube Premium");
    assert.match(ads.how, /iPhone/, "and that iPhone may keep the ads");
  }
});
