// MAIN-world anti-throttle guard: injected ONLY by background.js into verified workerPool tabIds (#54 hardened)
(() => {
  try {
    if (window.__GWD_KEEP_AWAKE_ACTIVE__) return;
    window.__GWD_KEEP_AWAKE_ACTIVE__ = true;

    Object.defineProperty(Document.prototype, 'hidden', {
      configurable: true,
      get() { return false; },
    });
    Object.defineProperty(Document.prototype, 'visibilityState', {
      configurable: true,
      get() { return 'visible'; },
    });
    Document.prototype.hasFocus = function () {
      return true;
    };

    for (const evt of ['visibilitychange', 'webkitvisibilitychange', 'freeze', 'blur']) {
      window.addEventListener(evt, (e) => {
        e.stopImmediatePropagation();
      }, true);
      document.addEventListener(evt, (e) => {
        e.stopImmediatePropagation();
      }, true);
    }
  } catch {}
})();
