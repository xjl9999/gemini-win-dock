const DEFAULT_PORT = 18792;
const HEARTBEAT_MS = 20_000; // Hard Lock #3: <30s MV3 idle threshold keeps WS permanently alive!
const MAX_WORKER_TABS = 2;    // Hard Lock #1: Hard cap <= 2 worker tabs to protect Google account
const MAX_TAB_REUSE = 3;      // Rotate to fresh blank chat after 3 tasks to prevent context bloat
const WORKER_URL = 'https://gemini.google.com/app?dsy_worker=1#dsy_worker=1';
const TOKEN_RE = /^[A-Za-z0-9_-]{24,256}$/;

let ws = null;
let authenticated = false;
let connectPromise = null;
let lastHubStatus = null;
let lastError = null;
let workerWindowId = null;

// tabId -> { tabId, busy: boolean, taskId: string|null, uses: number }
const workerPool = new Map();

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

function waitForTabComplete(tabId, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      setTimeout(resolve, 650);
    };
    const listener = (tid, info) => {
      if (tid === tabId && info.status === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId, (tab) => {
      if (!chrome.runtime.lastError && tab?.status === 'complete') finish();
    });
  });
}

async function pruneClosedWorkerTabs() {
  for (const [tid] of Array.from(workerPool.entries())) {
    const alive = await chrome.tabs.get(tid).then(t => Boolean(t?.id), () => false);
    if (!alive) workerPool.delete(tid);
  }
}

async function createDedicatedWorkerTab() {
  if (workerWindowId !== null) {
    const winAlive = await chrome.windows.get(workerWindowId).then(() => true, () => false);
    if (!winAlive) workerWindowId = null;
  }

  let tab;
  if (workerWindowId === null) {
    const win = await chrome.windows.create({
      url: WORKER_URL,
      focused: false,
      state: 'minimized',
      type: 'normal',
    });
    workerWindowId = win.id;
    tab = win.tabs?.[0];
  } else {
    tab = await chrome.tabs.create({
      windowId: workerWindowId,
      url: WORKER_URL,
      active: false,
    });
  }

  if (!tab?.id) throw new Error('Failed to create background worker tab');
  await chrome.tabs.update(tab.id, { autoDiscardable: false, muted: true }).catch(() => {});
  await waitForTabComplete(tab.id);
  const slot = { tabId: tab.id, busy: false, taskId: null, uses: 0 };
  workerPool.set(tab.id, slot);
  return slot;
}

async function acquireWorkerSlot(requestedTabId = null, requestedMode = 'local_relay') {
  await pruneClosedWorkerTabs();

  if (requestedTabId && workerPool.has(requestedTabId)) {
    return workerPool.get(requestedTabId);
  }

  for (const slot of workerPool.values()) {
    if (!slot.busy) {
      if (slot.uses >= MAX_TAB_REUSE || (slot.lastMode && slot.lastMode !== requestedMode)) {
        await chrome.tabs.update(slot.tabId, { url: WORKER_URL, autoDiscardable: false }).catch(() => {});
        await waitForTabComplete(slot.tabId);
        slot.uses = 0;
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
    const slot = await acquireWorkerSlot(params.tab_id || null, mode);
    slot.busy = true;
    slot.taskId = params.task_id || null;
    slot.lastMode = mode;
    slot.uses += 1;
    try {
      const res = await sendTabMessageWithRetry(slot.tabId, {
        type: 'GWD_INJECT_AND_SEND',
        mode,
        prompt: params.prompt || '',
      }, 6);
      if (!res?.ok) {
        slot.busy = false;
        throw new Error(res?.error || '塞入后台提示词失败');
      }
      return {
        ok: true,
        tab_id: slot.tabId,
        baseline_turn_count: res.baseline_turn_count || 0,
        mention_attached: Boolean(res.mention_attached),
      };
    } catch (err) {
      slot.busy = false;
      throw err;
    }
  }

  if (action === 'send_in_tab') {
    const tabId = Number(params.tab_id);
    const slot = workerPool.get(tabId);
    const res = await sendTabMessageWithRetry(tabId, {
      type: 'GWD_INJECT_AND_SEND',
      mode: params.mode || slot?.lastMode || 'local_relay',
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
    const slot = workerPool.get(Number(params.tab_id));
    if (slot) {
      slot.busy = false;
      slot.taskId = null;
    }
    return { ok: true };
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
      try { sock.close(); } catch (_) {}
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
        try { sock.close(); } catch (_) {}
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

// 20s heartbeat keeps MV3 Service Worker & WebSocket permanently online
setInterval(async () => {
  const sock = await ensureWsConnected();
  if (sock && sock.readyState === WebSocket.OPEN && authenticated) {
    try { sock.send(JSON.stringify({ type: 'ping', id: String(Date.now()) })); } catch (_) {}
  }
}, HEARTBEAT_MS);

chrome.alarms.create('gwd-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'gwd-keepalive') void ensureWsConnected();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  workerPool.delete(tabId);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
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
      sock.send(JSON.stringify({ type: 'ext_event', id, event: 'set_mode', payload: msg.payload || {} }));
      if (lastHubStatus && msg.payload?.mode) lastHubStatus.mode = msg.payload.mode;
      if (lastHubStatus && typeof msg.payload?.dismissedPromo === 'boolean') {
        lastHubStatus.dismissed_promo = msg.payload.dismissedPromo;
      }
      sendResponse({ ok: true, hub: lastHubStatus });
      return;
    }
    sendResponse({ ok: false, error: 'Unknown popup message' });
  })();
  return true;
});

void ensureWsConnected();
