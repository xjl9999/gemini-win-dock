import { spawn } from 'node:child_process';
import http from 'node:http';
import { dirname, resolve } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DOCK_PORT, getDefaultStateDir, loadOrCreateDockToken } from './ws-hub.mjs';

// Prevent system HTTP_PROXY (e.g., Clash/FlClash 127.0.0.1:7890) from hijacking local loopback traffic
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NODE_USE_ENV_PROXY']) {
  delete process.env[k];
}
process.env.NO_PROXY = '127.0.0.1,localhost,::1';
process.env.no_proxy = '127.0.0.1,localhost,::1';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = resolve(HERE, '..', 'bin', 'gemini-win-dock.mjs');
const PROTOCOL_VERSION = '2024-11-05';

export const DOCK_MCP_TOOLS = [
  {
    name: 'gemini_dispatch',
    description:
      'Dispatch a coding, unit-testing, or code-audit task to your subscribed Gemini Web account running silently in a background Chrome worker tab inside an isolated Git worktree draft (0 mouse/focus theft). Auto-queues FIFO when all 2 worker tabs are busy (0 dropped tasks). Returns task_id immediately (or polls up to wait_sec<=25). NEVER register this tool inside Gemini Web itself.',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Absolute path to the target local project directory.' },
        brief: { type: 'string', description: 'Clear engineering task instructions and acceptance criteria.' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional 1-8 relative file paths to bundle in Free Local-Relay mode (not needed in Dongshouya Full mode).',
        },
        verify_cmd: { type: 'string', description: 'Optional local test command to run inside the isolated draft (e.g., "node --test").' },
        expected_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative file paths that must exist before marking task complete.',
        },
        mode: {
          type: 'string',
          enum: ['local_relay', 'dongshouya'],
          description: 'Optional engine override: "local_relay" (Free open-source mode) or "dongshouya" (Full hands-on mode).',
        },
        web_mode: {
          type: 'string',
          enum: ['task', 'chat'],
          description: 'Optional Gemini Web mode: "task" (Task/Agent mode, DEFAULT) or "chat" (Chat mode, supports manual thinking intensity).',
        },
        model: {
          type: 'string',
          description: 'Optional Gemini model or tier: "carbon" (DEFAULT, strongest coding & complex work; gracefully falls back to highest available tier on non-Ultra accounts), "neon" (deeper analysis), "hydrogen" (fast & quota-saving), or "auto" (Chat auto). Also accepts aliases "deep"->"carbon", "balanced"->"neon", "fast"->"hydrogen".',
        },
        thinking: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description: 'Optional reasoning intensity when web_mode="chat" ("low", "medium", "high"). Task mode manages reasoning depth automatically.',
        },
        read_only: {
          type: 'boolean',
          description: 'Optional zero-worktree instant code-audit / bug-hunt / review mode (skips git worktree creation, zero disk writes, returns Markdown report in result_markdown).',
        },
        wait_sec: {
          type: 'number',
          description: 'Optional initial wait seconds (0 to 25; pass 0 for instant async ticket).',
        },
      },
      required: ['dir', 'brief'],
    },
  },
  {
    name: 'gemini_status',
    description: 'Check progress, diff preview, or final result.md of a background GeminiDock-Win task (supports bounded long-poll wait_sec<=25), or pass all=true for pool & quota-saving stats.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID returned by gemini_dispatch.' },
        wait_sec: { type: 'number', description: 'Optional long-poll seconds (max 25s per call to prevent MCP timeout).' },
        all: { type: 'boolean', description: 'If true, list recent tasks, active mode, and weekly saved-quota stats.' },
      },
    },
  },
  {
    name: 'gemini_followup',
    description: 'Send a follow-up instruction to the same isolated draft worktree and background Gemini conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Existing task_id.' },
        text: { type: 'string', description: 'Follow-up instruction or refinement.' },
        verify_cmd: { type: 'string', description: 'Optional updated verification command.' },
        wait_sec: { type: 'number', description: 'Optional wait seconds (0 to 25).' },
      },
      required: ['task_id', 'text'],
    },
  },
  {
    name: 'gemini_promote',
    description: 'Merge a verified GeminiDock-Win isolated Git worktree draft cleanly (--no-ff) back into your main branch and remove the temporary worktree.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Completed task_id to merge.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'gemini_discard',
    description: 'Discard and delete an isolated draft worktree without touching your main repository.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to discard.' },
      },
      required: ['task_id'],
    },
  },
];

export function callLocalHubHttp({
  port = Number(process.env.GEMINI_WIN_DOCK_PORT || DEFAULT_DOCK_PORT),
  token,
  method = 'POST',
  path = '/api/status',
  body = null,
  timeoutMs = 32_000,
} = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payloadBuf = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        agent: false,
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${token}`,
          ...(payloadBuf ? { 'content-type': 'application/json', 'content-length': String(payloadBuf.length) } : {}),
          connection: 'close',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const txt = Buffer.concat(chunks).toString('utf8');
          try {
            resolvePromise({ status: res.statusCode || 0, data: JSON.parse(txt || '{}') });
          } catch {
            resolvePromise({ status: res.statusCode || 0, data: { ok: false, raw: txt } });
          }
        });
        res.on('error', rejectPromise);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Local dock hub HTTP timeout')));
    req.on('error', rejectPromise);
    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

export async function ensureDaemonRunning({
  port = Number(process.env.GEMINI_WIN_DOCK_PORT || DEFAULT_DOCK_PORT),
  stateDir = getDefaultStateDir(),
} = {}) {
  const token = await loadOrCreateDockToken({ stateDir });
  const checkOnce = async () => {
    try {
      const r = await callLocalHubHttp({ port, token, method: 'GET', path: '/api/health', timeoutMs: 900 });
      return r.status === 200 && r.data?.ok ? r.data : null;
    } catch {
      return null;
    }
  };

  let health = await checkOnce();
  if (health) return { token, port, health };

  const child = spawn(process.execPath, [CLI_ENTRY, 'daemon'], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      GEMINI_WIN_DOCK_PORT: String(port),
      GEMINI_WIN_DOCK_STATE_DIR: stateDir,
    },
  });
  child.unref();

  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 120));
    health = await checkOnce();
    if (health) return { token, port, health };
  }
  throw new Error(`Failed to auto-start GeminiDock-Win daemon on 127.0.0.1:${port}`);
}

export function startStdioMcpServer({
  port = Number(process.env.GEMINI_WIN_DOCK_PORT || DEFAULT_DOCK_PORT),
  stateDir = getDefaultStateDir(),
} = {}) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();

  async function handleRpc(msg) {
    if (msg.method === 'initialize') {
      const clientName = String(msg.params?.clientInfo?.name || '').toLowerCase();
      if (clientName.includes('gemini-web')) {
        throw new Error('Recursive loop guard: GeminiDock-Win must NEVER be mounted inside Gemini Web.');
      }
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'gemini-win-dock', version: '1.3.0' },
        instructions:
          'GeminiDock-Win (open-sourced by Dongshouya 动手鸭): offload self-contained unit testing, multi-file audits, and isolated worktree refactors to background Gemini Web without stealing keyboard/mouse focus.',
      };
    }
    if (msg.method === 'tools/list') {
      return { tools: DOCK_MCP_TOOLS };
    }
    if (msg.method === 'tools/call') {
      const { token } = await ensureDaemonRunning({ port, stateDir });
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      const routeMap = {
        gemini_dispatch: '/api/dispatch',
        gemini_status: '/api/status',
        gemini_followup: '/api/followup',
        gemini_promote: '/api/promote',
        gemini_discard: '/api/discard',
      };
      const apiPath = routeMap[name];
      if (!apiPath) {
        return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
      }
      const res = await callLocalHubHttp({ port, token, method: 'POST', path: apiPath, body: args, timeoutMs: 35_000 });
      return {
        isError: Boolean(res.data?.ok === false),
        content: [{ type: 'text', text: JSON.stringify(res.data, null, 2) }],
      };
    }
    if (msg.method === 'ping') return {};
    return null;
  }

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let msg;
      try { msg = JSON.parse(trimmed); } catch { return; }
      if (msg.id === undefined || msg.id === null) return;
      try {
        const result = await handleRpc(msg);
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: result ?? {} }) + '\n');
      } catch (err) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        }) + '\n');
      }
    });
  });

  rl.on('close', () => {
    chain.finally(() => process.exit(0));
  });
}
