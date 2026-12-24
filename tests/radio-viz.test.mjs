// The radio's visualisers: four styles of the same dot display.
import test from "node:test";
import assert from "node:assert/strict";

const { VIZ_STYLES, VIZ_COLS, VIZ_ROWS, vizLamp, nextVizStyle, savedVizStyle } = await import("../js/ui/radio-viz.js");

/** The whole display at one moment, as rows of 0/1/2. */
const frameAt = (style, t) => Array.from({ length: VIZ_ROWS }, (_, row) => Array.from({ length: VIZ_COLS }, (_, col) => vizLamp(style, col, row, t)));
const lit = (f) => f.flat().filter((v) => v > 0).length;

test("every style lights some lamps, never all of them, and only in the three states", () => {
  for (const style of VIZ_STYLES) {
    for (const t of [0, 0.7, 1.9, 5.3, 61.2]) {
      const f = frameAt(style, t);
      assert.ok(f.flat().every((v) => v === 0 || v === 1 || v === 2), `${style} at ${t}`);
      assert.ok(lit(f) >= 6, `${style} at ${t}: ${lit(f)} lamps lit`);
      assert.ok(lit(f) <= VIZ_COLS * VIZ_ROWS * 0.9, `${style} at ${t}: not a solid block`);
    }
  }
});

test("every style moves, and looks the same at the same moment (it holds still while paused)", () => {
  for (const style of VIZ_STYLES) {
    assert.deepEqual(frameAt(style, 2.5), frameAt(style, 2.5), `${style} is repeatable`);
    assert.notDeepEqual(frameAt(style, 2.5), frameAt(style, 2.9), `${style} changes with time`);
  }
});

test("bars stand on the bottom row, with one bright lamp on top of each", () => {
  const f = frameAt("bars", 3.3);
  for (let col = 0; col < VIZ_COLS; col += 1) {
    const column = f.map((row) => row[col]);
    const top = column.findIndex((v) => v > 0);
    assert.ok(top >= 0, `column ${col} has at least its bottom lamp`);
    assert.equal(column[top], 2, "the top of a bar is the bright one");
    assert.ok(column.slice(top + 1).every((v) => v === 1), "and the rest below it is lit, with no gaps");
  }
});

test("a tap goes to the next style and round again; a saved style comes back, junk doesn't", () => {
  let s = VIZ_STYLES[0];
  const seen = [];
  for (let i = 0; i < VIZ_STYLES.length; i += 1) { seen.push(s); s = nextVizStyle(s); }
  assert.deepEqual(seen, VIZ_STYLES);
  assert.equal(s, VIZ_STYLES[0]);
  assert.equal(savedVizStyle({ getItem: () => "rain" }), "rain");
  assert.equal(savedVizStyle({ getItem: () => "disco" }), VIZ_STYLES[0]);
  assert.equal(savedVizStyle({ getItem: () => { throw new Error("private mode"); } }), VIZ_STYLES[0]);
});
