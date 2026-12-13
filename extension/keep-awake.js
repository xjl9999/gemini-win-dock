// MAIN-world anti-throttle guard: active ONLY on dedicated background worker tabs (?dsy_worker=1 / #dsy_worker=1)
(() => {
  try {
    const isWorkerUrl =
      window.location.search.includes('dsy_worker=1') ||
      window.location.hash.includes('dsy_worker=1');
    const isWorkerSaved = window.sessionStorage && window.sessionStorage.getItem('__GWD_WORKER__') === '1';
    if (isWorkerUrl && window.sessionStorage) {
      window.sessionStorage.setItem('__GWD_WORKER__', '1');
    }
    const isActiveWorker = () =>
      isWorkerUrl ||
      isWorkerSaved ||
      (document.documentElement && document.documentElement.dataset.dsyWorker === '1');

    if (!isActiveWorker()) return;

    Object.defineProperty(Document.prototype, 'hidden', {
      configurable: true,
      get() { return isActiveWorker() ? false : true; },
    });
    Object.defineProperty(Document.prototype, 'visibilityState', {
      configurable: true,
      get() { return 'visible'; },
    });
    const origHasFocus = Document.prototype.hasFocus;
    Document.prototype.hasFocus = function () {
      if (isActiveWorker()) return true;
      return origHasFocus.apply(this, arguments);
    };

    for (const evt of ['visibilitychange', 'webkitvisibilitychange', 'freeze', 'blur']) {
      window.addEventListener(evt, (e) => {
        if (isActiveWorker()) e.stopImmediatePropagation();
      }, true);
      document.addEventListener(evt, (e) => {
        if (isActiveWorker()) e.stopImmediatePropagation();
      }, true);
    }
  } catch {}
})();
