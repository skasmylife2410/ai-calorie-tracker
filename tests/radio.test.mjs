// radio.test.mjs — the group radio: one queue, the same second for everyone.
import test from "node:test";
import assert from "node:assert/strict";

const { stationAt, youtubeId, isoSeconds, decodeEntities, MAX_TRACK_S } = await import("../api/_radio.js");
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const { clock, offsetAt, advance, looksLikeLink, thumbOf, dotsOn, initialOf, songOf, placeWidget, placeCard, snapWidget, widgetShows, quietStep, eqLevels, DOT, CARD, QUIET_GRACE_MS, QUIET_LEAVE_MS, soundStep, radioPlace, pauseIsTheirs, queueChoices, pocketOffered, unlockStep, LOOKS, savedLook, nextLook, lookNow } = await import("../js/ui/radio.js");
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

test("the screen's small sums: covers, the dot row, a listener's letter, titles from YouTube's search", () => {
  assert.equal(thumbOf("dQw4w9WgXcQ"), "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg");
  assert.equal(thumbOf("dQw4w9WgXcQ", true), "https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg");
  assert.equal(dotsOn(0, 200, 32), 0);
  assert.equal(dotsOn(100, 200, 32), 16);
  assert.equal(dotsOn(500, 200, 32), 32, "never more dots than there are");
  assert.equal(dotsOn(50, null, 32), 0, "a song of unknown length shows no progress");
  assert.equal(initialOf("  lina "), "L");
  assert.equal(initialOf(""), "?");
  assert.equal(decodeEntities("Tit&iacute; &amp; Rock &#39;n&#39; Roll &quot;Live&quot; &#x1F3B5;"), "Tit&iacute; & Rock 'n' Roll \"Live\" 🎵");
});

test("every way the server can say no has words in both languages", async () => {
  const { readFile } = await import("node:fs/promises");
  const server = await readFile(new URL("../api/_radio.js", import.meta.url), "utf8");
  const types = [...new Set([...server.matchAll(/fail\("([a-zA-Z]+)"/g)].map((m) => m[1]))];
  assert.ok(types.length >= 12, "found the server's refusals");
  for (const lang of ["en", "es"]) {
    const err = JSON.parse(await readFile(new URL(`../i18n/${lang}.json`, import.meta.url), "utf8")).radio.err;
    for (const type of types) assert.equal(typeof err[type], "string", `${lang}: radio.err.${type}`);
  }
});

test("a YouTube title is shown as a song and its artist", () => {
  assert.deepEqual(songOf("KAROL G - PROVENZA (Official Video)", "KAROL G"), { name: "PROVENZA", artist: "KAROL G" });
  assert.deepEqual(songOf("Bad Bunny ft. Chencho Corleone - Me Porto Bonito [Letra] | 4K", "x"), { name: "Me Porto Bonito", artist: "Bad Bunny ft. Chencho Corleone" });
  assert.deepEqual(songOf("Provenza", "KAROL G - Topic"), { name: "Provenza", artist: "KAROL G" });
  assert.deepEqual(songOf("Shakira - Hips Don't Lie (Official 4K Video) ft. Wyclef Jean", "Shakira"), { name: "Hips Don't Lie ft. Wyclef Jean", artist: "Shakira" });
  // what makes it a different song stays
  assert.equal(songOf("Feid - Normal (Remix)", "Feid").name, "Normal (Remix)");
  assert.equal(songOf("Soda Stereo - De Música Ligera (En Vivo)", "SodaStereoVEVO").name, "De Música Ligera (En Vivo)");
  // nothing to go on: the title as it is
  assert.deepEqual(songOf("(Official Video)", ""), { name: "(Official Video)", artist: "" });
  assert.deepEqual(songOf("Mi canción favorita", "ShakiraVEVO"), { name: "Mi canción favorita", artist: "Shakira" });
});

test("the floating radio rests against a side, between the status bar and the tab bar", () => {
  const view = { w: 393, h: 852 };
  const card = { w: 200, h: 190 };
  // by default: low on the right
  const at = placeWidget(null, card, view);
  assert.equal(at.left, 393 - 200 - 12);
  assert.ok(at.top > 400 && at.top + card.h < 852 - 112, "above the tab bar");
  // the dot rests higher than the player: low down it sat on Home's water buttons
  const dotAt = placeWidget(null, DOT, view);
  assert.equal(dotAt.left, 393 - 56 - 12);
  assert.ok(dotAt.top > 250 && dotAt.top < 330, `dot at ${dotAt.top}`);
  assert.ok(placeWidget({ right: true, y: 0.9 }, DOT, view).top > 600, "moved by hand, it stays where it was put");
  // dragged and let go near the top left: it remembers the left side and the top
  const pos = snapWidget({ left: 30, top: 10 }, card, view);
  assert.deepEqual(pos, { right: false, y: 0 });
  assert.deepEqual(placeWidget(pos, card, view), { left: 12, top: 56 });
  // let go past the bottom: it comes back up above the tab bar
  const low = snapWidget({ left: 250, top: 800 }, card, view);
  assert.deepEqual(low, { right: true, y: 1 });
  assert.equal(placeWidget(low, card, view).top + card.h, 852 - 112);
  // the same place holds on another phone, and a tiny screen never throws it off the top
  assert.equal(placeWidget(pos, card, { w: 360, h: 640 }).left, 12);
  assert.equal(placeWidget(low, card, { w: 360, h: 300 }).top, 56);
});

test("the card opens from the dot and folds back into it", () => {
  const view = { w: 393, h: 852 };
  const dot = placeWidget(null, DOT, view);
  const card = placeCard(null, view);
  assert.equal(card.top, dot.top, "its top is the dot's top");
  assert.equal(card.left + card.w, dot.left + DOT.w, "and its outer edge is the dot's, on the right");
  assert.deepEqual([card.w, card.h], [CARD.w, CARD.h]);
  // on the left it opens to the right of the same edge
  const left = { right: false, y: 0.2 };
  assert.equal(placeCard(left, view).left, placeWidget(left, DOT, view).left);
  // a dot resting right above the tab bar: the card moves up just enough to clear the bar
  const low = { right: true, y: 1 };
  const lowCard = placeCard(low, view);
  assert.equal(lowCard.top + CARD.h, 852 - 112);
  assert.ok(lowCard.top < placeWidget(low, DOT, view).top);
  // a narrow phone: the card is as wide as fits, never off the screen
  const narrow = placeCard(null, { w: 280, h: 600 });
  assert.equal(narrow.w, 280 - 24);
  assert.equal(narrow.left, 12);
});

test("the floating radio shows only while there is music", () => {
  // silence: nothing floats, whatever happened before (the way in is the Radio link on Us)
  assert.deepEqual(widgetShows(null, "silent"), { show: false, closedIn: null });
  assert.deepEqual(widgetShows(null, "on"), { show: true, closedIn: null });
  // closed with music on: away while that music lasts…
  assert.deepEqual(widgetShows("on", "on"), { show: false, closedIn: "on" });
  // …the silence after it clears that, so the next music shows it again
  assert.deepEqual(widgetShows("on", "silent"), { show: false, closedIn: null });
  assert.deepEqual(widgetShows(widgetShows("on", "silent").closedIn, "on"), { show: true, closedIn: null });
});

test("shrunk and tuned in, the small player steps away in silence and comes back with the music", () => {
  // music on (not quiet): always there
  assert.equal(quietStep({ float: true, quietFor: null }), "show");
  // the last song has just ended: a moment before it steps away
  assert.equal(quietStep({ float: true, quietFor: QUIET_GRACE_MS - 1 }), "show");
  assert.equal(quietStep({ float: true, quietFor: QUIET_GRACE_MS }), "sleep");
  // still tuned in through a long pause, then it leaves
  assert.equal(quietStep({ float: true, quietFor: QUIET_LEAVE_MS - 1 }), "sleep");
  assert.equal(quietStep({ float: true, quietFor: QUIET_LEAVE_MS }), "leave");
  // full screen is a screen they opened: it stays, silent or not
  assert.equal(quietStep({ float: false, quietFor: QUIET_LEAVE_MS * 3 }), "show");
});

test("a still dot display shows a wave: every column lit, none above the top row", () => {
  for (const cols of [5, 32]) {
    const levels = eqLevels(cols);
    assert.equal(levels.length, cols);
    assert.ok(levels.every((l) => Number.isInteger(l) && l >= 1 && l <= 5), String(levels));
    assert.ok(new Set(levels).size >= 3, "not a flat line");
  }
});

test("a video playing with no sound: ask for sound once per song, then say to tap the video", () => {
  const T = 1000000;
  assert.equal(soundStep({ muted: false, triedFor: null, song: "a", triedAt: 0, now: T }), "ok");
  // muted and not tried for this song yet: ask the player for sound
  assert.equal(soundStep({ muted: true, triedFor: null, song: "a", triedAt: 0, now: T }), "unmute");
  // just asked: give it a moment, don't ask again (that can pause the video)
  assert.equal(soundStep({ muted: true, triedFor: "a", song: "a", triedAt: T, now: T + 500 }), "wait");
  // still muted: only a tap on the video will do it, so the screen says so
  assert.equal(soundStep({ muted: true, triedFor: "a", song: "a", triedAt: T, now: T + 2000 }), "hint");
  // the next song gets one try of its own
  assert.equal(soundStep({ muted: true, triedFor: "a", song: "b", triedAt: T, now: T + 60000 }), "unmute");
});

test("nothing of the old always-on pill is left, and the widget is built once and then updated", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../js/ui/radio.js", import.meta.url), "utf8");
  const css = await readFile(new URL("../css/app.css", import.meta.url), "utf8");
  assert.ok(!/is-idle/.test(src) && !/\.rdw\.is-idle/.test(css), "no silent pill");
  assert.match(src, /if \(fresh\) widget = buildWidget\(\);/, "glancing again must not restart the animation");
  assert.match(src, /if \(place !== "float"\) \{ removeWidget\(\{ fade: !R \}\); return; \}/, "when the music ends, or it is put away, it leaves");
  // the display is two layers of dots, the lit one cut a whole dot at a time
  assert.match(css, /\.rdw-eq i::after \{[^}]*clip-path: inset\(calc\(\(5 - var\(--s, 2\)\) \* var\(--p\)\) 0 0 0\);/);
  assert.match(css, /prefers-reduced-motion: reduce\) \{[\s\S]*?\.rdw-eq i::after, \.rdw-live::after, \.rdw\.is-beat \.rdw-dot \{ animation: none !important; \}/, "nothing dances for people who asked for less motion");
});

test("paused for everyone: the clock stands still, and nothing moves on meanwhile", () => {
  const T = 1_800_000_000_000;
  const song = { id: "a", startedAt: T, duration: 200, pausedAt: T + 60_000 };
  // ten minutes into the pause it is still 60 s in, on every phone
  assert.equal(offsetAt(song, T + 660_000), 60);
  // and the next song has not taken over, though 200 s have long passed
  const st = advance({ current: song, queue: [{ id: "b", duration: 100 }] }, T + 660_000);
  assert.equal(st.current.id, "a");
  assert.equal(st.queue.length, 1);
  // not paused, the same moment is 660 s in and the queue has moved on
  assert.equal(offsetAt({ ...song, pausedAt: undefined }, T + 660_000), 660);
  assert.equal(advance({ current: { ...song, pausedAt: undefined }, queue: [{ id: "b", duration: 1000 }] }, T + 660_000).current.id, "b");
});

test("only a pause the person made pauses everyone, not one the phone made", () => {
  const theirs = { visible: true, sinceHidden: 60_000, sinceUnmute: 60_000, ours: false };
  assert.equal(pauseIsTheirs(theirs), true);
  // the app went to the background (phones stop a hidden video), or has only just come back
  assert.equal(pauseIsTheirs({ ...theirs, visible: false }), false);
  assert.equal(pauseIsTheirs({ ...theirs, sinceHidden: 800 }), false);
  // we had just asked the player for sound: a phone that refuses pauses instead
  assert.equal(pauseIsTheirs({ ...theirs, sinceUnmute: 1200 }), false);
  // we paused it ourselves, because someone else paused the radio
  assert.equal(pauseIsTheirs({ ...theirs, ours: true }), false);
});

test("anyone can pick what plays next; only the person who added a song can take it out", () => {
  const queue = [{ id: "a", by: "lina" }, { id: "b", by: "sam" }, { id: "c", by: "lina" }];
  assert.deepEqual(queueChoices(queue, "a", "sam"), ["now"], "the first in line is already next");
  assert.deepEqual(queueChoices(queue, "b", "sam"), ["now", "next", "remove"]);
  assert.deepEqual(queueChoices(queue, "c", "sam"), ["now", "next"]);
  assert.deepEqual(queueChoices(queue, "gone", "sam"), []);
});

test("with music on, the radio floats until it is put away; then it is a strip in Home", () => {
  const base = { on: true, tunedIn: false, docked: false, closedIn: null };
  assert.equal(radioPlace(base), "float");
  assert.equal(radioPlace({ ...base, docked: true }), "dock", "put away by hand: it stays in Home");
  assert.equal(radioPlace({ ...base, closedIn: "on" }), "dock", "stopped listening: it waits in Home for this music");
  assert.equal(radioPlace({ ...base, tunedIn: true, docked: true }), "none", "listening: the radio itself is on screen");
  assert.equal(radioPlace({ ...base, on: false, docked: true }), "none", "silence: nothing, anywhere");
});

test("the radio's own lock is offered only where the phone's lock would stop the music", () => {
  const song = { id: "a" };
  assert.equal(pocketOffered({ apple: true, source: "youtube", song }), true, "an iPhone playing YouTube");
  assert.equal(pocketOffered({ apple: false, source: "youtube", song }), false, "an Android phone carries on when locked");
  assert.equal(pocketOffered({ apple: true, source: "spotify", song }), false, "Spotify plays in its own app, locked or not");
  assert.equal(pocketOffered({ apple: true, source: "youtube", song: null }), false, "in silence there is nothing to keep playing");
});

test("slide to unlock: only letting go near the end of the track unlocks", () => {
  assert.deepEqual(unlockStep(0, 200), { x: 0, open: false });
  assert.deepEqual(unlockStep(100, 200), { x: 100, open: false }, "half way: it springs back");
  assert.deepEqual(unlockStep(169, 200), { x: 169, open: false });
  assert.deepEqual(unlockStep(170, 200), { x: 170, open: true });
  assert.deepEqual(unlockStep(900, 200), { x: 200, open: true }, "it stops at the end of its track");
  assert.deepEqual(unlockStep(-40, 200), { x: 0, open: false }, "it doesn't slide backwards");
  assert.deepEqual(unlockStep(50, 0), { x: 0, open: false }, "a track with no length never unlocks by itself");
  assert.deepEqual(unlockStep(NaN, 200), { x: 0, open: false });
});

test("the lock keeps the video in view and takes no touches meant for it", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../css/app.css", import.meta.url), "utf8");
  const js = await readFile(new URL("../js/ui/radio.js", import.meta.url), "utf8");
  const hidden = css.match(/^(\.rd\.is-pocket [^\n{]*)\{ visibility: hidden; \}$/m)?.[1] ?? "";
  assert.ok(hidden.includes(".rd.is-pocket .rd-top") && hidden.includes(".rd.is-pocket .rd-body"), "the controls are hidden while locked");
  assert.ok(!hidden.includes("rd-screen") && !hidden.includes("rd-stage"), "the video itself is never hidden: a song may only play while it shows");
  assert.match(css, /\.rd\.is-pocket \.rd-screen \{ pointer-events: none;/, "touches don't reach the player while locked");
  assert.match(js, /if \(float\) setPocket\(false\);/, "shrinking the radio unlocks it");
  assert.match(js, /if \(R\.pocket && !lockable\) \{ setPocket\(false\); return; \}/, "it unlocks by itself when the music runs out");
});

test("the small player's size: video, small picture, name, and round again", () => {
  assert.deepEqual([...LOOKS], ["video", "still", "title"]);
  assert.equal(savedLook(null), "video", "nothing stored: the video, as it always was");
  assert.equal(savedLook("nonsense"), "video");
  assert.equal(savedLook("title"), "title");
  assert.equal(nextLook("video"), "still");
  assert.equal(nextLook("still"), "title");
  assert.equal(nextLook("title"), "video", "from the smallest the button goes back up");
  assert.equal(nextLook(undefined), "still");
  assert.equal(lookNow({ pref: "title", needsTap: false }), "title");
  assert.equal(lookNow({ pref: "title", needsTap: true }), "video", "a song waiting for a tap is shown as the video: the smaller looks take no touches");
  assert.equal(lookNow({ pref: null, needsTap: false }), "video");
});

test("the smaller looks shrink the video but never hide it or swap it for a still", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../css/app.css", import.meta.url), "utf8");
  const rules = css.split("\n").filter((line) => line.includes("[data-look"));
  assert.ok(rules.length >= 10, "the looks are styled");
  for (const rule of rules) {
    const hidesVideo = /\.rd-(screen|player)\b[^{]*\{[^}]*(display: none|visibility: hidden|opacity: 0)/.test(rule) || /\.rd-screen iframe[^{]*\{[^}]*display: none/.test(rule);
    // the one exception: a Spotify listener has no video at all (the cover stands there), so the name alone may drop it
    assert.ok(!hidesVideo || rule.startsWith(".rd.is-spotify."), `a look must not hide the YouTube video: ${rule.slice(0, 90)}`);
  }
  assert.match(css, /\.rd\.is-float:not\(\[data-look="video"\]\) \.rd-screen \{[^}]*pointer-events: none;/, "shrunk, the video takes no touches (a stray tap would pause the group)");
  const still = css.match(/\.rd\.is-float\[data-look="still"\] \.rd-screen \{ width: (\d+)px/);
  const title = css.match(/\.rd\.is-float\[data-look="title"\] \.rd-screen \{ width: (\d+)px/);
  assert.ok(Number(still?.[1]) >= 64 && Number(title?.[1]) >= 40, "the picture stays big enough to see");
});
