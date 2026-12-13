import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const HOST = '127.0.0.1';
export const DEFAULT_DOCK_PORT = 18792;
const EXT_ORIGIN_RE = /^chrome-extension:\/\/[a-z]{32}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{24,256}$/;

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT_TOKEN_LOCAL_FILE = resolve(HERE, '..', 'extension', 'dock-token.local');

export function getDefaultStateDir() {
  const override = process.env.GEMINI_WIN_DOCK_STATE_DIR?.trim();
  if (override) return resolve(override);
  return join(homedir(), '.gemini-win-dock');
}

async function writeAtomic(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, filePath);
}

export async function loadOrCreateDockToken({
  stateDir = getDefaultStateDir(),
  syncExtensionToken = true,
} = {}) {
  const envTok = process.env.GEMINI_WIN_DOCK_TOKEN?.trim();
  if (envTok && TOKEN_RE.test(envTok)) return envTok;

  await mkdir(stateDir, { recursive: true });
  const tokenFile = join(stateDir, 'dock-token.txt');
  let token = '';
  try {
    const raw = (await readFile(tokenFile, 'utf8')).trim();
    if (TOKEN_RE.test(raw)) token = raw;
  } catch {}

  if (!token) {
    token = randomBytes(32).toString('base64url');
    await writeAtomic(tokenFile, `${token}\n`);
  }
  if (syncExtensionToken) {
    await writeAtomic(EXT_TOKEN_LOCAL_FILE, `${token}\n`).catch(() => {});
  }
  return token;
}

function encodeWsFrame(opcode, payloadBuffer) {
  const len = payloadBuffer.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuffer]);
}

function sendWsJson(socket, obj) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  socket.write(encodeWsFrame(0x01, buf));
  return true;
}

function closeWsSocket(socket, code = 1000, reason = '') {
  if (!socket || socket.destroyed) return;
  try {
    const reasonBuf = Buffer.from(String(reason).slice(0, 80), 'utf8');
    const body = Buffer.alloc(2 + reasonBuf.length);
    body.writeUInt16BE(code, 0);
    reasonBuf.copy(body, 2);
    socket.end(encodeWsFrame(0x08, body));
  } catch {
    socket.destroy();
  }
}

export async function startDockWsHub({
  port = Number(process.env.GEMINI_WIN_DOCK_PORT || DEFAULT_DOCK_PORT),
  token,
  stateDir = getDefaultStateDir(),
  onHttpApi,
  onExtensionEvent,
  getPublicStatus,
  maxPayload = 16 * 1024 * 1024,
} = {}) {
  const dockToken = token || await loadOrCreateDockToken({ stateDir });
  const expectedBuf = Buffer.from(dockToken, 'utf8');
  const sockets = new Set();
  const authedExtensionSockets = new Set();
  const pendingExtCalls = new Map(); // id -> { resolve, reject, timer }

  function tokenMatches(candidate) {
    if (typeof candidate !== 'string' || !candidate) return false;
    const candBuf = Buffer.from(candidate.trim(), 'utf8');
    if (candBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(candBuf, expectedBuf);
  }

  function pickActiveExtensionSocket() {
    for (const sock of [...authedExtensionSockets].reverse()) {
      if (!sock.destroyed && sock.writable) return sock;
    }
    return null;
  }

  async function callExtension(action, params = {}, timeoutMs = 20_000) {
    let sock = pickActiveExtensionSocket();
    if (!sock && action === 'allocate_and_send') {
      const waitDeadline = Date.now() + Math.min(timeoutMs, 22_000);
      while (!sock && Date.now() < waitDeadline) {
        await new Promise(r => setTimeout(r, 250));
        sock = pickActiveExtensionSocket();
      }
    }
    if (!sock) {
      throw Object.assign(
        new Error('Chrome extension (GeminiDock-Win) is not connected. Open Chrome and ensure the GeminiDock-Win extension is enabled.'),
        { code: 'EXTENSION_NOT_CONNECTED' },
      );
    }
    const id = `ext_${randomUUID()}`;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pendingExtCalls.delete(id);
        rejectPromise(Object.assign(new Error(`Extension command '${action}' timed out after ${timeoutMs}ms`), { code: 'EXTENSION_RPC_TIMEOUT' }));
      }, timeoutMs);
      timer.unref?.();
      pendingExtCalls.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, socket: sock });
      const ok = sendWsJson(sock, { type: 'dock_cmd', id, action, params });
      if (!ok) {
        clearTimeout(timer);
        pendingExtCalls.delete(id);
        rejectPromise(Object.assign(new Error('Failed to write frame to Chrome extension'), { code: 'EXTENSION_WRITE_FAILED' }));
      }
    });
  }

  const httpServer = createServer(async (req, res) => {
    const boundPort = httpServer.address()?.port || port;
    const expectedHost = `${HOST}:${boundPort}`;
    if (req.headers.host !== expectedHost) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden Host header' }));
      return;
    }
    const origin = req.headers.origin;
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if ((origin && !EXT_ORIGIN_RE.test(origin)) || (!origin && fetchSite === 'cross-site')) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Web page origins are strictly forbidden' }));
      return;
    }

    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1] || '';
    if (!tokenMatches(bearer)) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized dock token' }));
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${expectedHost}`);
    if (req.method === 'GET' && urlObj.pathname === '/api/health') {
      const extra = typeof getPublicStatus === 'function' ? await getPublicStatus() : {};
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        port: boundPort,
        extension_connected: authedExtensionSockets.size > 0,
        extension_connections: authedExtensionSockets.size,
        ...extra,
      }));
      return;
    }

    if (req.method === 'POST' && urlObj.pathname.startsWith('/api/')) {
      try {
        const chunks = [];
        let total = 0;
        for await (const ch of req) {
          total += ch.length;
          if (total > 4 * 1024 * 1024) {
            res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
            return;
          }
          chunks.push(ch);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const out = typeof onHttpApi === 'function'
          ? await onHttpApi(urlObj.pathname.slice('/api/'.length), body)
          : { ok: false, error: 'HTTP API handler not configured' };
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, code: err?.code || 'API_ERROR', error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  httpServer.on('upgrade', (req, socket) => {
    socket.on('error', () => socket.destroy());
    const boundPort = httpServer.address()?.port || port;
    const expectedHost = `${HOST}:${boundPort}`;
    const origin = req.headers.origin;
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (req.url !== '/ws' || req.headers.host !== expectedHost || (origin && !EXT_ORIGIN_RE.test(origin)) || (!origin && fetchSite === 'cross-site')) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const wsKey = req.headers['sec-websocket-key'];
    if (req.headers.upgrade?.toLowerCase() !== 'websocket' || req.headers['sec-websocket-version'] !== '13' || !wsKey) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    const headerBearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1] || '';
    let authenticated = tokenMatches(headerBearer);
    if (authenticated) authedExtensionSockets.add(socket);

    const accept = createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    socket.setNoDelay(true);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);

    const authTimer = authenticated ? null : setTimeout(() => closeWsSocket(socket, 4001, 'Auth timeout'), 5000);
    authTimer?.unref?.();

    let buffer = Buffer.alloc(0);
    let fragments = [];
    let fragmentBytes = 0;

    async function onTextFrame(raw) {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'auth') {
        if (tokenMatches(msg.token)) {
          authenticated = true;
          clearTimeout(authTimer);
          authedExtensionSockets.add(socket);
          const pub = typeof getPublicStatus === 'function' ? await getPublicStatus().catch(() => ({})) : {};
          sendWsJson(socket, { type: 'auth_ok', id: msg.id ?? null, status: pub });
        } else {
          sendWsJson(socket, { type: 'auth_error', id: msg.id ?? null, error: 'Invalid dock token' });
          closeWsSocket(socket, 4003, 'Unauthorized');
        }
        return;
      }

      if (!authenticated) {
        closeWsSocket(socket, 4003, 'Unauthorized');
        return;
      }

      // 20-second MV3 Service Worker keepalive heartbeat (Hard Lock #3)
      if (msg.type === 'ping') {
        const pub = typeof getPublicStatus === 'function' ? await getPublicStatus().catch(() => ({})) : {};
        sendWsJson(socket, { type: 'pong', id: msg.id ?? null, ts: Date.now(), status: pub });
        return;
      }

      if (msg.type === 'dock_cmd_result' && typeof msg.id === 'string') {
        const pending = pendingExtCalls.get(msg.id);
        if (pending) {
          clearTimeout(pending.timer);
          pendingExtCalls.delete(msg.id);
          if (msg.error) {
            pending.reject(Object.assign(new Error(String(msg.error)), { code: msg.code || 'EXT_CMD_ERROR' }));
          } else {
            pending.resolve(msg.result ?? {});
          }
        }
        return;
      }

      if (msg.type === 'ext_event' && typeof onExtensionEvent === 'function') {
        try {
          const out = await onExtensionEvent(msg.event, msg.payload || {});
          if (msg.id) sendWsJson(socket, { type: 'ext_event_ack', id: msg.id, result: out ?? { ok: true } });
        } catch (err) {
          if (msg.id) sendWsJson(socket, { type: 'ext_event_ack', id: msg.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }

    socket.on('data', (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      if (buffer.length > maxPayload + 4096) {
        closeWsSocket(socket, 1009, 'Frame too large');
        return;
      }
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        if (!masked) { closeWsSocket(socket, 1002, 'Client frames must be masked'); return; }
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buffer.length < 10) return;
          const big = buffer.readBigUInt64BE(2);
          if (big > BigInt(maxPayload)) { closeWsSocket(socket, 1009, 'Frame too large'); return; }
          len = Number(big);
          offset = 10;
        }
        if (len > maxPayload) { closeWsSocket(socket, 1009, 'Frame too large'); return; }
        if (buffer.length < offset + 4 + len) return;
        const mask = buffer.subarray(offset, offset + 4);
        const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + len));
        buffer = buffer.subarray(offset + 4 + len);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];

        if (opcode === 0x08) { closeWsSocket(socket, 1000); return; }
        if (opcode === 0x09) { socket.write(encodeWsFrame(0x0a, payload)); continue; }
        if (opcode === 0x0a) continue;
        if (opcode === 0x01 || opcode === 0x00) {
          if (opcode === 0x01) { fragments = []; fragmentBytes = 0; }
          fragmentBytes += payload.length;
          if (fragmentBytes > maxPayload) { closeWsSocket(socket, 1009, 'Message too large'); return; }
          fragments.push(payload);
          if (fin) {
            const text = Buffer.concat(fragments).toString('utf8');
            fragments = [];
            fragmentBytes = 0;
            void onTextFrame(text);
          }
        }
      }
    });

    socket.once('close', () => {
      clearTimeout(authTimer);
      sockets.delete(socket);
      authedExtensionSockets.delete(socket);
      for (const [id, item] of pendingExtCalls.entries()) {
        if (item.socket === socket) {
          clearTimeout(item.timer);
          pendingExtCalls.delete(id);
          item.reject(Object.assign(new Error('Chrome extension disconnected during RPC'), { code: 'EXTENSION_DISCONNECTED' }));
        }
      }
    });
  });

  httpServer.listen(port, HOST);
  await once(httpServer, 'listening');
  const boundPort = httpServer.address().port;

  return {
    host: HOST,
    port: boundPort,
    token: dockToken,
    httpUrl: `http://${HOST}:${boundPort}`,
    wsUrl: `ws://${HOST}:${boundPort}/ws`,
    isExtensionConnected: () => authedExtensionSockets.size > 0,
    callExtension,
    close: async () => {
      for (const [, item] of pendingExtCalls) clearTimeout(item.timer);
      pendingExtCalls.clear();
      for (const s of sockets) s.destroy();
      await new Promise((res, rej) => httpServer.close(err => (err ? rej(err) : res())));
    },
  };
}
