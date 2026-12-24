// live-lens.js — which cameras a phone has for going live, so the person can pick the wide one,
// the normal one or the tele one.
//
// Phones say this in two different ways. iPhones list each back camera by name ("Back Ultra
// Wide Camera", "Cámara teleobjetivo trasera"…), so a lens is picked by switching camera. Most
// Android phones list cameras without saying which lens they are ("camera2 0, facing back"), but
// let the one camera zoom out and in across its lenses, so a lens is picked by zooming. Both are
// offered as the same row of buttons: 0.5× · 1× · Tele.

/** What a camera's name says about it: which way it faces and which lens it is. */
export function lensOf(label) {
  const s = String(label ?? "").toLowerCase();
  const front = /front|frontal|delanter|selfie|user|facetime|facing front/.test(s);
  const back = /back|rear|traser|posterior|environment|facing back/.test(s);
  let lens = null;
  if (/ultra/.test(s)) lens = "ultra"; // "Ultra Wide", "ultra gran angular": before "wide", which they also contain
  else if (/tele/.test(s)) lens = "tele";
  else if (/dual|triple|doble|duo/.test(s)) lens = "auto"; // the phone's own blend of lenses
  else if (back || /wide|gran angular|angular/.test(s)) lens = "wide";
  return { facing: front ? "front" : back ? "back" : null, lens };
}

const ORDER = ["auto", "ultra", "wide", "tele"];

/**
 * The back lenses to offer, from navigator.mediaDevices.enumerateDevices(): one per kind, in the
 * order people expect (auto, 0.5×, 1×, tele). Empty unless at least two different lenses are
 * told apart by name (otherwise there is nothing to choose, or the names say nothing).
 */
export function backLenses(devices) {
  const byLens = new Map();
  for (const d of devices ?? []) {
    if (d?.kind !== "videoinput" || !d.deviceId) continue;
    const { facing, lens } = lensOf(d.label);
    if (facing !== "back" || !lens || byLens.has(lens)) continue;
    byLens.set(lens, { deviceId: d.deviceId, lens });
  }
  const real = [...byLens.keys()].filter((l) => l !== "auto");
  if (real.length < 2) return [];
  return ORDER.filter((l) => byLens.has(l)).map((l) => byLens.get(l));
}

/**
 * Zoom stops for a camera that zooms across its lenses (track.getCapabilities().zoom): as far
 * out as it goes when that is wider than normal, then 1×, 2×, 3× where it reaches. Empty when
 * it can't zoom, or has only one stop.
 */
export function zoomSteps(zoom) {
  const min = Number(zoom?.min);
  const max = Number(zoom?.max);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max - min < 0.4) return [];
  const steps = [];
  if (min < 0.95) steps.push(Math.round(min * 10) / 10);
  for (const z of [1, 2, 3]) if (z >= min - 0.01 && z <= max + 0.01) steps.push(z);
  return steps.length >= 2 ? steps : [];
}

/** "0.5×", "1×", "2×". */
export const zoomLabel = (z) => `${String(Math.round(z * 10) / 10).replace(/^0\./, "0.")}×`;
