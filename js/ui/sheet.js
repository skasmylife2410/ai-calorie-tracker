// sheet.js — shared modal shell: `.sheet` (slide up from bottom, dimmed backdrop, swipe-down to
// dismiss) and `.fullScreenCover` (opaque, covers everything, slides up from bottom, no dim).
// Mirrors SwiftUI's default sheet/full-screen-cover transitions (SPEC-UI.md §15 footer note).

import { enterLayer } from "../back.js";

function modalRoot() {
  let root = document.getElementById("modal-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "modal-root";
    document.body.appendChild(root);
  }
  return root;
}

const TRANSITION_MS = 320;
const FAST_MS = 140;
const SETTLE_MS = 350;   // a sheet this new ignores a tap on what's behind it
const TWICE_MS = 700;    // the same thing asked for again this soon is a double tap

// Two quick taps on a button used to open its sheet twice, one on top of the other: closing one
// left "the same sheet" still there. The second ask, from the same place in the code, for the
// same sheet, while the first is still open, gets the first one back instead.
let lastOpen = null;
function alreadyOpen(render) {
  const from = String(new Error().stack ?? "").split("\n").slice(3, 5).join("|"); // who asked (past this file's own frames)
  const what = String(render);
  const now = Date.now();
  if (lastOpen && lastOpen.from === from && lastOpen.what === what && now - lastOpen.at < TWICE_MS && lastOpen.isOpen()) return lastOpen;
  lastOpen = { from, what, at: now, isOpen: () => false, handle: null };
  return null;
}

/**
 * Opens a sheet (dimmed backdrop + slide-up panel). `render(bodyEl, close)` builds the panel's
 * content (the screen module owns its own navbar markup inside bodyEl).
 * @returns {{close: () => void, panelEl: HTMLElement}}
 */
export function openSheet({ render, onClosed }) {
  const twin = alreadyOpen(render);
  if (twin) return twin.handle;
  const mine = lastOpen;
  const root = modalRoot();

  const backdrop = document.createElement("div");
  backdrop.className = "sheet-backdrop";
  const panel = document.createElement("div");
  panel.className = "sheet-panel";
  panel.setAttribute("role", "dialog");

  root.appendChild(backdrop);
  root.appendChild(panel);

  let closed = false;
  let leave = () => {};
  const close = () => {
    if (closed) return;
    closed = true;
    leave();
    backdrop.classList.remove("visible");
    panel.classList.remove("visible");
    setTimeout(() => {
      backdrop.remove();
      panel.remove();
      if (typeof onClosed === "function") onClosed();
    }, TRANSITION_MS);
  };
  leave = enterLayer(close); // the phone's Back button closes it

  // A tap outside closes the sheet, but not the tap that opened it: the second half of a double
  // tap used to land on the backdrop and shut the sheet the moment it appeared.
  const openedAt = Date.now();
  backdrop.addEventListener("click", () => { if (Date.now() - openedAt >= SETTLE_MS) close(); });

  // Swipe-down-to-dismiss on the panel itself (drag starting near the top acts like the grip).
  wireDragToDismiss(panel, close);

  const handle = { close, panelEl: panel };
  mine.isOpen = () => !closed;
  mine.handle = handle;

  render(panel, close);

  requestAnimationFrame(() => {
    backdrop.classList.add("visible");
    panel.classList.add("visible");
  });

  return handle;
}

/**
 * Opens a full-screen cover (opaque, no dim backdrop) — used for CameraScanView.
 * @returns {{close: () => void, panelEl: HTMLElement}}
 */
export function openFullScreenCover({ render, onClosed }) {
  const twin = alreadyOpen(render); // two quick taps would start the camera twice
  if (twin) return twin.handle;
  const mine = lastOpen;
  const root = modalRoot();
  const panel = document.createElement("div");
  panel.className = "fullscreen-cover";
  root.appendChild(panel);

  let closed = false;
  let leave = () => {};
  // fast: gone in a blink instead of sliding away, for a camera that has just taken its picture
  // (what was underneath, with the picture already in it, is what the person wants to see)
  const close = (how) => {
    if (closed) return;
    closed = true;
    leave();
    const fast = how?.fast === true; // close is also used as a plain click handler
    if (fast) panel.classList.add("is-leaving-fast");
    panel.classList.remove("visible");
    setTimeout(() => {
      panel.remove();
      if (typeof onClosed === "function") onClosed();
    }, fast ? FAST_MS : TRANSITION_MS);
  };
  leave = enterLayer(() => close()); // the phone's Back button closes it

  const handle = { close, panelEl: panel };
  mine.isOpen = () => !closed;
  mine.handle = handle;

  render(panel, close);

  requestAnimationFrame(() => panel.classList.add("visible"));

  return handle;
}

/**
 * Whether a touch that starts on `target` may pull the sheet down. Not when it starts in
 * something that is itself scrolled (the finger moving down there means "scroll back up"; it
 * used to close the sheet instead, whenever the scrolling part wasn't the sheet's main body),
 * and not on something that is dragged for its own sake (a slider, a drawing, a photo being cropped).
 */
export function mayPullSheet(target, panel, styleOf = (el) => getComputedStyle(el)) {
  if (!target || typeof target.closest !== "function") return false;
  if (target.closest("[data-no-sheet-drag], input[type=range], canvas, select")) return false;
  for (let el = target; el && el !== panel.parentNode; el = el.parentNode) {
    if (el.nodeType !== 1) continue;
    if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(styleOf(el).overflowY)) return false;
    if (el === panel) break;
  }
  return true;
}

function wireDragToDismiss(panel, close) {
  let startX = 0;
  let startY = null;
  let lastY = 0;
  let dragging = false; // a touch that may become a pull
  let pulling = false;  // it has: the sheet follows the finger

  const settle = () => {
    dragging = false;
    pulling = false;
    startY = null;
    panel.style.transition = "";
    panel.style.transform = "";
  };

  panel.addEventListener(
    "touchstart",
    (e) => {
      if (dragging) settle(); // a touch that never ended (the phone took it over)
      if (e.touches.length !== 1 || !mayPullSheet(e.target, panel)) return;
      startX = e.touches[0].clientX;
      startY = lastY = e.touches[0].clientY;
      dragging = true;
    },
    { passive: true }
  );

  panel.addEventListener(
    "touchmove",
    (e) => {
      if (!dragging || startY === null) return;
      if (e.touches.length !== 1) { settle(); return; } // a pinch is not a pull
      const dx = e.touches[0].clientX - startX;
      const dy = (lastY = e.touches[0].clientY) - startY;
      if (!pulling) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return; // not a gesture yet
        // sideways (a row of chips, a slider) or upwards: not a pull
        if (Math.abs(dx) > Math.abs(dy) || dy < 0) { settle(); return; }
        pulling = true;
        panel.style.transition = "none";
      }
      panel.style.transform = dy > 0 ? `translateY(${dy}px)` : "";
    },
    { passive: true }
  );

  const end = (e, cancelled) => {
    if (!dragging) return;
    const dy = (e.changedTouches?.[0]?.clientY ?? lastY) - (startY ?? 0);
    const go = pulling && !cancelled && dy > 120;
    settle();
    if (go) close();
  };
  panel.addEventListener("touchend", (e) => end(e, false));
  // The phone took the touch over (a notification pulled down, its own back swipe, a call):
  // the sheet goes back where it was. It used to stay hanging partway down the screen.
  panel.addEventListener("touchcancel", (e) => end(e, true));
}

/** Builds a standard iOS-style nav bar. `leading`/`trailing` are {label, onClick, disabled?, destructive?, bold?}. */
export function navBar({ title, leading, trailing }) {
  const btn = (spec, extraClass) =>
    spec
      ? `<button class="navbar-btn ${extraClass}${spec.bold ? " bold" : ""}${spec.destructive ? " destructive" : ""}" ${spec.disabled ? "disabled" : ""} data-nav="${extraClass}">${spec.label}</button>`
      : `<span class="navbar-spacer"></span>`;
  return `
    <div class="navbar">
      ${btn(leading, "leading")}
      <div class="navbar-title">${title}</div>
      ${btn(trailing, "trailing")}
    </div>
  `;
}

/** Wires the leading/trailing nav bar buttons rendered by navBar() above. */
export function wireNavBar(container, { onLeading, onTrailing } = {}) {
  const leading = container.querySelector('[data-nav="leading"]');
  const trailing = container.querySelector('[data-nav="trailing"]');
  if (leading && onLeading) leading.addEventListener("click", onLeading);
  if (trailing && onTrailing) trailing.addEventListener("click", onTrailing);
}
