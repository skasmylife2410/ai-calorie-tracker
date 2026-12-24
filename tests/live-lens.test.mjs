// Going live: telling a phone's back cameras apart, so the wide or the tele one can be chosen.
import test from "node:test";
import assert from "node:assert/strict";

const { lensOf, backLenses, zoomSteps, zoomLabel } = await import("../js/ui/live-lens.js");
const cam = (label, deviceId = label) => ({ kind: "videoinput", label, deviceId });

test("a camera's name says which way it faces and which lens it is, in English and Spanish", () => {
  assert.deepEqual(lensOf("Back Ultra Wide Camera"), { facing: "back", lens: "ultra" });
  assert.deepEqual(lensOf("Back Telephoto Camera"), { facing: "back", lens: "tele" });
  assert.deepEqual(lensOf("Back Camera"), { facing: "back", lens: "wide" });
  assert.deepEqual(lensOf("Back Triple Camera"), { facing: "back", lens: "auto" });
  assert.deepEqual(lensOf("Front Camera"), { facing: "front", lens: null });
  assert.deepEqual(lensOf("Cámara ultra gran angular trasera"), { facing: "back", lens: "ultra" });
  assert.deepEqual(lensOf("Cámara teleobjetivo trasera"), { facing: "back", lens: "tele" });
  assert.deepEqual(lensOf("Cámara trasera"), { facing: "back", lens: "wide" });
  assert.deepEqual(lensOf("Cámara frontal"), { facing: "front", lens: null });
  // Android says only which way a camera faces
  assert.deepEqual(lensOf("camera2 0, facing back"), { facing: "back", lens: "wide" });
  assert.deepEqual(lensOf("camera2 1, facing front"), { facing: "front", lens: null });
  assert.deepEqual(lensOf(""), { facing: null, lens: null });
});

test("an iPhone with three back cameras offers them in order; a phone that can't tell them apart offers none", () => {
  const iphone = [cam("Front Camera"), cam("Back Triple Camera"), cam("Back Telephoto Camera"), cam("Back Camera"), cam("Back Ultra Wide Camera"), { kind: "audioinput", label: "Mic", deviceId: "m" }];
  assert.deepEqual(backLenses(iphone).map((l) => l.lens), ["auto", "ultra", "wide", "tele"]);
  assert.equal(backLenses(iphone).find((l) => l.lens === "tele").deviceId, "Back Telephoto Camera");
  // two back cameras Android doesn't name: nothing to choose by name (zoom is used instead)
  assert.deepEqual(backLenses([cam("camera2 0, facing back", "a"), cam("camera2 2, facing back", "b"), cam("camera2 1, facing front", "c")]), []);
  // one back camera, or names not given yet (no camera permission): nothing
  assert.deepEqual(backLenses([cam("Back Camera"), cam("Front Camera")]), []);
  assert.deepEqual(backLenses([cam("", "x"), cam("", "y")]), []);
  assert.deepEqual(backLenses(null), []);
});

test("a camera that zooms across its lenses offers its widest, 1×, 2× and 3×, within what it can do", () => {
  assert.deepEqual(zoomSteps({ min: 0.6, max: 10 }), [0.6, 1, 2, 3]);
  assert.deepEqual(zoomSteps({ min: 1, max: 2.5 }), [1, 2]);
  assert.deepEqual(zoomSteps({ min: 0.5, max: 1 }), [0.5, 1]);
  assert.deepEqual(zoomSteps({ min: 1, max: 1 }), [], "can't zoom");
  assert.deepEqual(zoomSteps(undefined), []);
  assert.equal(zoomLabel(0.6), "0.6×");
  assert.equal(zoomLabel(2), "2×");
});
