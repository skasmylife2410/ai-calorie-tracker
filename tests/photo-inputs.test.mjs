// photo-inputs.test.mjs — buttons that ask for a photo of something open SnapCal's own camera.
// capture="environment" asked for the camera app directly, and on some Android phones that did
// nothing at all ("Photograph the leftovers" never opened anything); without it, Android offers
// only the gallery. The meal scanner's camera (getUserMedia) works on those phones, so these
// buttons use it, in its photo-only form, with the gallery a tap away inside it.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";

test("no photo input asks for the camera app directly", async () => {
  const dir = new URL("../js/ui/", import.meta.url);
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".js")) continue;
    const src = await readFile(new URL(name, dir), "utf8");
    assert.ok(!/<input[^>]*type="file"[^>]*\bcapture=/.test(src), `${name} uses capture=`);
  }
});

test("leftovers, size check, label photo, the voice note's photo and the describe photos use the in-app camera", async () => {
  for (const name of ["leftovers-sheet.js", "size-check.js", "addfood.js", "voice-note.js", "describe.js"]) {
    const src = await readFile(new URL(`../js/ui/${name}`, import.meta.url), "utf8");
    assert.match(src, /openCameraScan\(\{ photoOnly:/, name);
    assert.ok(!/type="file"/.test(src), `${name} has no file input of its own`);
  }
  const scan = await readFile(new URL("../js/ui/scan.js", import.meta.url), "utf8");
  assert.match(scan, /photoOnly \? `<div class="scan-photo-title">/, "photo-only hides the Food / Barcode / Label switch");
});

test("the shutter makes its picture in one step and closes the camera at once", async () => {
  const scan = await readFile(new URL("../js/ui/scan.js", import.meta.url), "utf8");
  // it used to encode the full frame, decode it, shrink it and encode it twice more, all with the camera still showing
  assert.ok(!/toBlob\(/.test(scan), "no full-size JPEG is made on the way");
  assert.match(scan, /dataUrl = frameToJpeg\(video, video\.videoWidth, video\.videoHeight, scanPreset\(/, "the frame is drawn at its final size");
  assert.match(scan, /hold\(\{ flash: true \}\);[\s\S]{0,160}afterPaint\(\(\) => deliver\(/, "the view freezes with a blink, then the photo is handed over on the next frame");
  assert.match(scan, /close\(\{ fast: result\.type !== "barcode" \}\)/, "a photo closes the camera without the slide");
  assert.match(scan, /if \(mode === "barcode" \|\| cameraState !== "ready" \|\| taking\) return;/, "a second tap on the shutter does nothing");
  const resize = await readFile(new URL("../js/resize.js", import.meta.url), "utf8");
  assert.ok(!/toBlob\(/.test(resize), "a picked photo is encoded once, not twice");
  const app = await readFile(new URL("../js/app.js", import.meta.url), "utf8");
  const handler = app.slice(app.indexOf("function handleCameraResult"), app.indexOf("/** BarcodeLookupProgressView"));
  assert.match(handler, /holdRenders\(FLY_MS\);[\s\S]*enqueuePhoto\([\s\S]*flyPhotoToDock\(/, "the loading capsule comes before Home is redrawn");
  assert.ok(!/renderShell\(\)/.test(handler), "Home is not rebuilt from scratch after a photo");
});
