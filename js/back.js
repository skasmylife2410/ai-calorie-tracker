// back.js — the phone's Back button (and Android's back swipe) closes whatever is on top.
//
// Boca0 is one page: sheets, the camera, the radio and Profile all open over it, and for the
// browser none of them existed. So Back had nothing to go back to and left the app, with a
// sheet still open. While anything is open, one extra step is kept in the browser's history:
// Back takes that step, and the newest thing open closes. When things are closed some other
// way (their own button, a swipe), the extra step is quietly taken back once nothing is left.
//
// Not on iPhone or iPad: there is no Back button there, and an extra history step turns a touch
// that starts at the left edge of the screen into "go back", which would close a sheet under a
// finger that was only reaching for a slider.

/**
 * The bookkeeping, apart from the browser so it can be tested.
 * `hist` needs pushState(state, title) and back(); call `pop()` for every popstate.
 */
export function createBackStack({ hist, later = setTimeout, cancel = clearTimeout, settleMs = 450, giveUpMs = 1500 }) {
  const stack = [];    // what is open, newest last
  let armed = false;   // our extra history step is in place
  let expecting = 0;   // popstates still to come from our own hist.back()
  let settle = null;
  let giveUp = null;

  const arm = () => {
    if (armed) return;
    try {
      hist.pushState({ snapcalLayer: true }, "");
      armed = true;
    } catch { /* a browser that refuses: Back simply isn't caught */ }
  };

  // nothing is open any more: take our step back out of the history
  const disarm = () => {
    if (!armed || stack.length > 0 || expecting > 0) return;
    armed = false;
    expecting += 1;
    cancel(giveUp);
    // a popstate that never comes must not leave Back ignored for good
    giveUp = later(() => { expecting = 0; if (stack.length > 0) arm(); }, giveUpMs);
    try { hist.back(); } catch { expecting = 0; }
  };

  /** A popstate arrived. "ours": our own step back; "closed": Back closed something; "none". */
  const pop = () => {
    if (expecting > 0) {
      expecting -= 1;
      if (expecting === 0) cancel(giveUp);
      if (stack.length > 0) arm(); // something opened while our step back was on its way
      return "ours";
    }
    armed = false; // the person pressed Back: our step is spent
    const top = stack[stack.length - 1];
    if (!top) return "none";
    try { top.close(); } catch (err) { console.error("back.js: closing on Back failed", err); }
    // closed or not, it's no longer what Back acts on: Back must never be stuck on one thing
    const i = stack.indexOf(top);
    if (i >= 0) stack.splice(i, 1);
    if (stack.length > 0) arm();
    return "closed";
  };

  /**
   * Something opened over the app. `close` closes it (Back calls it). Returns the function to
   * call when it has closed, however that happened.
   */
  const enter = (close) => {
    const item = { close };
    stack.push(item);
    cancel(settle);
    if (expecting === 0) arm();
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const i = stack.indexOf(item);
      if (i >= 0) stack.splice(i, 1);
      if (stack.length === 0) {
        // not at once: closing one sheet to open the next keeps the same step
        cancel(settle);
        settle = later(disarm, settleMs);
      }
    };
  };

  return { enter, pop, depth: () => stack.length, isArmed: () => armed };
}

/** iPhones and iPads (an iPad says it's a Mac, but has a touch screen). */
export function isAppleTouch(nav = globalThis.navigator) {
  if (!nav) return false;
  return /iP(hone|ad|od)/.test(nav.userAgent ?? "") || (nav.platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1);
}

let shared = null;
function sharedStack() {
  if (shared !== null) return shared;
  const hist = globalThis.history;
  const usable = typeof window !== "undefined" && hist && typeof hist.pushState === "function" && !isAppleTouch();
  if (!usable) { shared = false; return shared; }
  shared = createBackStack({ hist });
  window.addEventListener("popstate", () => shared.pop());
  // reloaded while something was open: we're standing on our own leftover step, so step off it
  try { if (hist.state?.snapcalLayer) hist.back(); } catch { /* nothing to undo */ }
  return shared;
}

/**
 * Tell the app something has opened over it, so Back closes it. Returns the function to call
 * once it has closed. Safe everywhere: where Back can't be caught it does nothing.
 */
export function enterLayer(close) {
  const s = sharedStack();
  return s ? s.enter(close) : () => {};
}
