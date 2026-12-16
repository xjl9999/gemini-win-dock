const DEFAULT_PORT = 18792;
const HEARTBEAT_MS = 20_000; // Hard Lock #3: <30s MV3 idle threshold keeps WS permanently alive!
const MAX_WORKER_TABS = 2;    // Hard Lock #1: Hard cap <= 2 worker tabs to protect Google account
const MAX_TAB_REUSE = 3;      // Rotate to fresh blank chat after 3 tasks to prevent context bloat
const freshWorkerUrl = () => `https://gemini.google.com/app?dsy_worker=1&_gwd_t=${Date.now()}#dsy_worker=1`;
const TOKEN_RE = /^[A-Za-z0-9_-]{24,256}$/;

let ws = null;
let authenticated = false;
let connectPromise = null;
let lastHubStatus = null;
let lastError = null;
let workerWindowId = null;
let rehydratePromise = null;

// tabId -> { tabId, busy: boolean, taskId: string|null, uses: number, lastMode?: string, lastWebMode?: string, lastModel?: string }
const workerPool = new Map();

async function injectKeepAwakeForWorkerTab(tabId) {
  if (!workerPool.has(tabId)) return;
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    files: ['keep-awake.js'],
  }).catch(() => {});
}

async function savePoolState() {
  if (!chrome.storage?.session) return;
  try {
    await chrome.storage.session.set({
      gwdPoolState: {
        workerWindowId,
        slots: Array.from(workerPool.values()),
      },
    });
  } catch {}
}

async function rehydratePoolOnce() {
  if (rehydratePromise) return rehydratePromise;
  rehydratePromise = (async () => {
    try {
      if (chrome.storage?.session) {
        const saved = await chrome.storage.session.get('gwdPoolState').catch(() => ({}));
        const st = saved?.gwdPoolState;
        if (st && typeof st === 'object') {
          if (typeof st.workerWindowId === 'number') {
            const winOk = await chrome.windows.get(st.workerWindowId).then(() => true, () => false);
            if (winOk) workerWindowId = st.workerWindowId;
          }
          if (Array.isArray(st.slots)) {
            for (const sl of st.slots) {
              if (!sl?.tabId) continue;
              const tab = await chrome.tabs.get(sl.tabId).catch(() => null);
              if (tab?.id) {
                workerPool.set(tab.id, {
                  tabId: tab.id,
                  busy: false,
                  taskId: null,
                  uses: Number(sl.uses || 0),
                  lastMode: sl.lastMode || undefined,
                  lastWebMode: sl.lastWebMode || undefined,
                  lastModel: sl.lastModel || undefined,
                });
                await injectKeepAwakeForWorkerTab(tab.id);
              }
            }
          }
        }
      }

      // Adopt any orphaned 🤖副手 / ?dsy_worker=1 tabs across MV3 extension reloads so tabs NEVER leak > 2!
      const openGemTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' }).catch(() => []);
      for (const tab of openGemTabs) {
        if (!tab?.id || workerPool.has(tab.id)) continue;
        const u = String(tab.url || '');
        const ttl = String(tab.title || '');
        const isWorker = u.includes('dsy_worker=1') || ttl.startsWith('🤖副手');
        if (!isWorker) continue;
        if (workerPool.size < MAX_WORKER_TABS) {
          if (workerWindowId === null && typeof tab.windowId === 'number') {
            workerWindowId = tab.windowId;
          }
          workerPool.set(tab.id, { tabId: tab.id, busy: false, taskId: null, uses: MAX_TAB_REUSE });
          await injectKeepAwakeForWorkerTab(tab.id);
        } else {
          await chrome.tabs.remove(tab.id).catch(() => {});
        }
      }
      await savePoolState();
    } catch {}
  })();
  return rehydratePromise;
}

async function readBundledToken() {
  try {
    const r = await fetch(chrome.runtime.getURL('dock-token.local'), { cache: 'no-store' });
    if (!r.ok) return '';
    const t = (await r.text()).trim();
    return TOKEN_RE.test(t) ? t : '';
  } catch {
    return '';
  }
}

async function getSettings() {
  const saved = await chrome.storage.local.get({ port: DEFAULT_PORT, token: '' });
  const port = Number.isInteger(Number(saved.port)) && Number(saved.port) >= 1024 ? Number(saved.port) : DEFAULT_PORT;
  const savedTok = String(saved.token || '').trim();
  const token = TOKEN_RE.test(savedTok) ? savedTok : await readBundledToken();
  return { port, token };
}

function waitForTabComplete(tabId, expectedUrl = '', timeoutMs = 15_000) {
  const nonceMatch = /[?&](?:_n|_gwd_t)=([^&#]+)/.exec(String(expectedUrl || ''));
  const expectedNonce = nonceMatch ? nonceMatch[1] : '';
  const urlMatches = (u) => !expectedNonce || String(u || '').includes(expectedNonce);

  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      void injectKeepAwakeForWorkerTab(tabId);
      setTimeout(resolve, 650);
    };
    const listener = (tid, info, tab) => {
      if (tid === tabId && info.status === 'complete' && urlMatches(tab?.url)) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId, (tab) => {
      if (
        !chrome.runtime.lastError &&
        tab?.status === 'complete' &&
        !tab?.pendingUrl &&
        urlMatches(tab?.url)
      ) {
        finish();
      }
    });
  });
}

async function pruneClosedWorkerTabs() {
  await rehydratePoolOnce();
  let changed = false;
  for (const [tid] of Array.from(workerPool.entries())) {
    const alive = await chrome.tabs.get(tid).then(t => Boolean(t?.id), () => false);
    if (!alive) {
      workerPool.delete(tid);
      changed = true;
    }
  }
  if (changed) await savePoolState();
}

async function createDedicatedWorkerTab() {
  if (workerWindowId !== null) {
    const winAlive = await chrome.windows.get(workerWindowId).then(() => true, () => false);
    if (!winAlive) workerWindowId = null;
  }

  let tab;
  const targetUrl = freshWorkerUrl();
  if (workerWindowId === null) {
    const win = await chrome.windows.create({
      url: targetUrl,
      focused: false,
      state: 'minimized',
      type: 'normal',
    });
    workerWindowId = win.id;
    tab = win.tabs?.[0];
  } else {
    tab = await chrome.tabs.create({
      windowId: workerWindowId,
      url: targetUrl,
      active: false,
    });
  }

  if (!tab?.id) throw new Error('Failed to create background worker tab');
  const slot = { tabId: tab.id, busy: false, taskId: null, uses: 0 };
  workerPool.set(tab.id, slot);
  await chrome.tabs.update(tab.id, { autoDiscardable: false, muted: true }).catch(() => {});
  await waitForTabComplete(tab.id, targetUrl);
  await savePoolState();
  return slot;
}

async function acquireWorkerSlot(requestedTabId = null, requestedMode = 'local_relay', requestedWebMode = 'task') {
  await pruneClosedWorkerTabs();

  if (requestedTabId && workerPool.has(requestedTabId)) {
    return workerPool.get(requestedTabId);
  }

  for (const slot of workerPool.values()) {
    if (!slot.busy) {
      // Rotate to a fresh blank Gemini page when:
      // 1) tab reached MAX_TAB_REUSE, 2) engine mode changed, 3) web_mode (task <-> chat) changed,
      // or 4) starting a brand-new Task-mode job after an earlier conversation (segmented mode switch only exists on blank new chat!)
      const needFreshPage =
        slot.uses >= MAX_TAB_REUSE ||
        (slot.lastMode && slot.lastMode !== requestedMode) ||
        (slot.lastWebMode && slot.lastWebMode !== requestedWebMode) ||
        (slot.uses > 0 && requestedWebMode === 'task');
      if (needFreshPage) {
        const nextUrl = freshWorkerUrl();
        await chrome.tabs.update(slot.tabId, { url: nextUrl, autoDiscardable: false }).catch(() => {});
        await waitForTabComplete(slot.tabId, nextUrl);
        slot.uses = 0;
        await savePoolState();
      }
      return slot;
    }
  }

  if (workerPool.size < MAX_WORKER_TABS) {
    return createDedicatedWorkerTab();
  }

  throw new Error(`后台打工标签页池已满（当前上限 ${MAX_WORKER_TABS} 个并发任务，保障账号安全）。`);
}

async function sendTabMessageWithRetry(tabId, payload, attempts = 5) {
  let lastErr = null;
  let injectedOnce = false;
  for (let i = 0; i < attempts; i++) {
    try {
      return await chrome.tabs.sendMessage(tabId, payload);
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (/Receiving end does not exist/i.test(msg)) {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const url = String(tab?.url || '');
        if (/accounts\.google\.com/i.test(url)) {
          throw new Error('当前 Chrome 尚未登录 Google Gemini 账号（后台标签页被重定向至 accounts.google.com 登录页）');
        }
        if (!injectedOnce && url.startsWith('https://gemini.google.com/')) {
          injectedOnce = true;
          await injectKeepAwakeForWorkerTab(tabId);
          await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }).catch(() => {});
        }
      }
      await new Promise(r => setTimeout(r, 500));
    }
  }
  throw lastErr || new Error('无法连接后台打工标签页内容脚本');
}

async function handleHubCommand(action, params = {}) {
  if (action === 'allocate_and_send') {
    const mode = params.mode || 'local_relay';
    const webMode = params.web_mode || 'task';
    const model = params.model || 'carbon';
    const thinking = params.thinking || '';
    const slot = await acquireWorkerSlot(params.tab_id || null, mode, webMode);
    slot.busy = true;
    slot.taskId = params.task_id || null;
    slot.lastMode = mode;
    slot.lastWebMode = webMode;
    slot.lastModel = model;
    slot.uses += 1;
    await savePoolState();
    await injectKeepAwakeForWorkerTab(slot.tabId);
    try {
      const msgPayload = {
        type: 'GWD_INJECT_AND_SEND',
        mode,
        web_mode: webMode,
        model,
        thinking,
        skip_mode_switch: Boolean(params.tab_id), // follow-up in existing thread keeps current thread mode
        prompt: params.prompt || '',
      };
      let res = await sendTabMessageWithRetry(slot.tabId, msgPayload, 6);
      if (!res?.ok && !params.tab_id) {
        // Self-heal stale/frozen background tab once by forcing a fresh nonce navigation
        const healUrl = freshWorkerUrl();
        await chrome.tabs.update(slot.tabId, { url: healUrl, autoDiscardable: false }).catch(() => {});
        await waitForTabComplete(slot.tabId, healUrl);
        slot.uses = 1;
        res = await sendTabMessageWithRetry(slot.tabId, msgPayload, 6);
      }
      if (!res?.ok) {
        slot.busy = false;
        await savePoolState();
        throw new Error(res?.error || '塞入后台提示词失败');
      }
      return {
        ok: true,
        tab_id: slot.tabId,
        baseline_turn_count: res.baseline_turn_count || 0,
        mention_attached: Boolean(res.mention_attached),
        actual_web_mode: res.actual_web_mode || webMode,
        actual_model: res.actual_model || null,
        actual_thinking: res.actual_thinking || null,
      };
    } catch (err) {
      slot.busy = false;
      await savePoolState();
      throw err;
    }
  }

  if (action === 'send_in_tab') {
    const tabId = Number(params.tab_id);
    const slot = workerPool.get(tabId);
    const res = await sendTabMessageWithRetry(tabId, {
      type: 'GWD_INJECT_AND_SEND',
      mode: params.mode || slot?.lastMode || 'local_relay',
      skip_mode_switch: true,
      prompt: params.prompt || '',
    }, 4);
    if (!res?.ok) throw new Error(res?.error || '追问发送失败');
    return { ok: true, tab_id: tabId, baseline_turn_count: res.baseline_turn_count || 0 };
  }

  if (action === 'poll_worker') {
    const tabId = Number(params.tab_id);
    const res = await sendTabMessageWithRetry(tabId, { type: 'GWD_POLL_STATE' }, 2);
    if (!res?.ok) throw new Error(res?.error || '读取打工页状态失败');
    return res;
  }

  if (action === 'release_tab') {
    await rehydratePoolOnce();
    const slot = workerPool.get(Number(params.tab_id));
    if (slot) {
      slot.busy = false;
      slot.taskId = null;
      await savePoolState();
    }
    return { ok: true };
  }

  if (action === 'release_task_tabs') {
    await rehydratePoolOnce();
    const targetTaskId = String(params.task_id || '');
    let released = 0;
    for (const slot of workerPool.values()) {
      if (targetTaskId && slot.taskId === targetTaskId) {
        slot.busy = false;
        slot.taskId = null;
        released += 1;
      }
    }
    if (released > 0) await savePoolState();
    return { ok: true, released };
  }

  if (action === 'reload_extension') {
    setTimeout(() => {
      try { chrome.runtime.reload(); } catch {}
    }, 80);
    return { ok: true, reloading: true };
  }

  throw new Error(`Unknown dock command: ${action}`);
}

async function ensureWsConnected() {
  if (ws && ws.readyState === WebSocket.OPEN && authenticated) return ws;
  if (connectPromise) return connectPromise;

  const { port, token } = await getSettings();
  if (!token) {
    lastError = '尚未配对本机令牌（运行 gemini-win-dock daemon 会自动同步令牌）';
    return null;
  }

  connectPromise = new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      connectPromise = null;
      resolve(val);
    };

    let sock;
    try {
      sock = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'WebSocket open failed';
      done(null);
      return;
    }

    ws = sock;
    const timer = setTimeout(() => {
      try { sock.close(); } catch {}
      done(null);
    }, 4500);

    sock.addEventListener('open', () => {
      sock.send(JSON.stringify({ type: 'auth', id: 'init', token }));
    });

    sock.addEventListener('message', async (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'auth_ok') {
        clearTimeout(timer);
        authenticated = true;
        lastError = null;
        lastHubStatus = msg.status || null;
        done(sock);
        return;
      }
      if (msg.type === 'auth_error') {
        clearTimeout(timer);
        authenticated = false;
        lastError = msg.error || '本机令牌不匹配';
        try { sock.close(); } catch {}
        done(null);
        return;
      }
      if (msg.type === 'pong') {
        lastHubStatus = msg.status || lastHubStatus;
        return;
      }
      if (msg.type === 'dock_cmd' && typeof msg.id === 'string') {
        try {
          const result = await handleHubCommand(msg.action, msg.params || {});
          sock.send(JSON.stringify({ type: 'dock_cmd_result', id: msg.id, result }));
        } catch (err) {
          sock.send(JSON.stringify({
            type: 'dock_cmd_result',
            id: msg.id,
            error: err instanceof Error ? err.message : String(err),
          }));
        }
      }
    });

    sock.addEventListener('close', () => {
      clearTimeout(timer);
      if (ws === sock) {
        ws = null;
        authenticated = false;
      }
      done(null);
    });

    sock.addEventListener('error', () => {
      clearTimeout(timer);
      done(null);
    });
  });

  return connectPromise;
}

// 20s heartbeat + chrome.runtime.getPlatformInfo() resets MV3 30s idle timer & keeps WebSocket permanently online
setInterval(async () => {
  await chrome.runtime.getPlatformInfo().catch(() => null);
  const sock = await ensureWsConnected();
  if (sock && sock.readyState === WebSocket.OPEN && authenticated) {
    try { sock.send(JSON.stringify({ type: 'ping', id: String(Date.now()) })); } catch {}
  }
}, HEARTBEAT_MS);

chrome.alarms.create('gwd-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'gwd-keepalive') void ensureWsConnected();
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'complete' && workerPool.has(tabId)) {
    void injectKeepAwakeForWorkerTab(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (workerPool.delete(tabId)) {
    void savePoolState();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'GWD_CHECK_IS_WORKER') {
      await rehydratePoolOnce();
      const tid = sender?.tab?.id;
      const isWorker = Boolean(typeof tid === 'number' && workerPool.has(tid));
      if (isWorker) void injectKeepAwakeForWorkerTab(tid);
      sendResponse({ ok: true, is_worker: isWorker });
      return;
    }
    if (msg?.type === 'POPUP_GET_STATE') {
      await ensureWsConnected();
      await pruneClosedWorkerTabs();
      sendResponse({
        ok: true,
        connected: Boolean(ws && ws.readyState === WebSocket.OPEN && authenticated),
        worker_tabs: workerPool.size,
        hub: lastHubStatus,
        lastError,
      });
      return;
    }
    if (msg?.type === 'POPUP_SET_MODE') {
      const sock = await ensureWsConnected();
      if (!sock) {
        sendResponse({ ok: false, error: lastError || '本机守护服务尚未启动' });
        return;
      }
      const id = 'evt_' + Date.now();
      const payload = msg.payload || {};
      sock.send(JSON.stringify({ type: 'ext_event', id, event: 'set_mode', payload }));
      if (lastHubStatus) {
        if (payload.mode) lastHubStatus.mode = payload.mode;
        if (payload.defaultWebMode) lastHubStatus.default_web_mode = payload.defaultWebMode;
        if (payload.defaultModel) lastHubStatus.default_model = payload.defaultModel;
        if (typeof payload.dismissedPromo === 'boolean') {
          lastHubStatus.dismissed_promo = payload.dismissedPromo;
        }
      }
      sendResponse({ ok: true, hub: lastHubStatus });
      return;
    }
    if (msg?.type === 'POPUP_RESUME_POOL') {
      const sock = await ensureWsConnected();
      if (!sock) {
        sendResponse({ ok: false, error: lastError || '本机守护服务尚未启动' });
        return;
      }
      const id = 'evt_resume_' + Date.now();
      sock.send(JSON.stringify({ type: 'ext_event', id, event: 'resume_pool', payload: {} }));
      if (lastHubStatus?.stats) {
        lastHubStatus.stats.pool_paused = false;
        lastHubStatus.stats.consecutive_failures = 0;
        lastHubStatus.stats.paused_reason = null;
      }
      sendResponse({ ok: true, hub: lastHubStatus });
      return;
    }
    sendResponse({ ok: false, error: 'Unknown popup message' });
  })();
  return true;
});

void rehydratePoolOnce().then(() => ensureWsConnected());
