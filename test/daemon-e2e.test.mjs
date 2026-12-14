import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { setupAgentConfig, startFullDaemon } from '../bin/gemini-win-dock.mjs';
import { callLocalHubHttp } from '../src/mcp-server.mjs';
import { DockSupervisor } from '../src/supervisor.mjs';
import { createSampleGitProject } from './helpers.mjs';

function connectMockExtensionWs({ port, token, onCommand }) {
  return new Promise((resolveConn, rejectConn) => {
    const key = randomBytes(16).toString('base64');
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.write(
        `GET /ws HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Origin: chrome-extension://abcdefghijklmnopabcdefghijklmnop\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });

    let upgraded = false;
    let buf = Buffer.alloc(0);

    function sendMaskedJson(obj) {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const mask = randomBytes(4);
      let hdr;
      if (payload.length < 126) {
        hdr = Buffer.from([0x81, 0x80 | payload.length]);
      } else {
        hdr = Buffer.alloc(4);
        hdr[0] = 0x81;
        hdr[1] = 0x80 | 126;
        hdr.writeUInt16BE(payload.length, 2);
      }
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
      sock.write(Buffer.concat([hdr, mask, masked]));
    }

    sock.on('data', async (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString('utf8');
        if (!head.includes('101 Switching Protocols')) {
          rejectConn(new Error(`WS upgrade failed: ${head}`));
          return;
        }
        upgraded = true;
        buf = buf.subarray(idx + 4);
        sendMaskedJson({ type: 'auth', id: 't1', token });
      }

      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x01) {
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg.type === 'auth_ok') {
            resolveConn({
              send: sendMaskedJson,
              close: () => sock.destroy(),
            });
          } else if (msg.type === 'dock_cmd' && onCommand) {
            try {
              const result = await onCommand(msg.action, msg.params || {});
              sendMaskedJson({ type: 'dock_cmd_result', id: msg.id, result });
            } catch (err) {
              sendMaskedJson({ type: 'dock_cmd_result', id: msg.id, error: err.message });
            }
          }
        }
      }
    });
    sock.on('error', rejectConn);
  });
}

test('5. E2E Daemon + Lazy-stop Auto-Continue + Draft Test Verification + Promote Merge', async () => {
  const rootTmp = await mkdtemp(join(tmpdir(), 'gwd-e2e-'));
  let daemon = null;
  let extWs = null;
  try {
    const repoDir = await createSampleGitProject(rootTmp);
    const stateDir = join(rootTmp, 'e2e-data');

    let workerCalls = 0;
    let currentReply = '';

    daemon = await startFullDaemon({
      port: 0,
      stateDir,
      supervisorOpts: {
        postToolQuietMs: 250,
        pollIntervalMs: 110,
        humanizeDelayRangeMs: [5, 15],
      },
    });
    const { port, token } = daemon.hub;

    extWs = await connectMockExtensionWs({
      port,
      token,
      onCommand: async (action) => {
        if (action === 'allocate_and_send') {
          workerCalls = 1;
          currentReply = '好的，我已经阅读了 math.mjs，接下来准备编写测试。';
          return { tab_id: 777, baseline_turn_count: 0 };
        }
        if (action === 'send_in_tab') {
          workerCalls += 1;
          currentReply = [
            '已完成测试编写：',
            '===FILE: test/scale.test.mjs===',
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { scale } from "../src/math.mjs";',
            'test("scale multiplies by 10", () => { assert.equal(scale(5), 50); });',
            '===END_FILE===',
            '===DOCK_DONE===',
          ].join('\n');
          return { tab_id: 777, baseline_turn_count: 1 };
        }
        if (action === 'poll_worker') {
          return {
            ok: true,
            generating: false,
            has_unhandled_confirm_card: false,
            denied_forbidden_tool: null,
            turn_count: workerCalls,
            latest_reply: currentReply,
          };
        }
        if (action === 'release_tab') return { ok: true };
        return { ok: true };
      },
    });

    await callLocalHubHttp({ port, token, method: 'POST', path: '/api/mcp-activity', body: { phase: 'start' } });
    await callLocalHubHttp({ port, token, method: 'POST', path: '/api/mcp-activity', body: { phase: 'done' } });

    const disp = await callLocalHubHttp({
      port,
      token,
      method: 'POST',
      path: '/api/dispatch',
      body: {
        dir: repoDir,
        brief: '为 src/math.mjs 编写 test/scale.test.mjs 单元测试并确保通过',
        files: ['src/math.mjs'],
        verify_cmd: 'node --test test/scale.test.mjs',
        mode: 'local_relay',
      },
    });
    assert.equal(disp.data.ok, true);
    const taskId = disp.data.task_id;

    const finalSt = await callLocalHubHttp({
      port,
      token,
      method: 'POST',
      path: '/api/status',
      body: { task_id: taskId, wait_sec: 15 },
    });
    assert.equal(finalSt.data.status, 'completed', `Expected completed, got: ${JSON.stringify(finalSt.data)}`);
    assert.equal(finalSt.data.continue_count, 1);

    const prom = await callLocalHubHttp({
      port,
      token,
      method: 'POST',
      path: '/api/promote',
      body: { task_id: taskId },
    });
    assert.equal(prom.data.promoted, true);
    const landed = await stat(join(repoDir, 'test', 'scale.test.mjs')).then(s => s.isFile(), () => false);
    assert.equal(landed, true);
  } finally {
    extWs?.close();
    await daemon?.hub.close().catch(() => {});
    await rm(rootTmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('6. Read-Only Zero-Worktree Instant Audit Mode + Daemon Restart Recovery & ISO Week Rollover', async () => {
  const rootTmp = await mkdtemp(join(tmpdir(), 'gwd-ro-'));
  let daemon = null;
  let extWs = null;
  try {
    const repoDir = await createSampleGitProject(rootTmp);
    const stateDir = join(rootTmp, 'ro-data');

    // Seed an orphaned "running" task on disk + last week's stats to verify restart recovery & ISO week rollover
    await mkdir(join(stateDir, 'tasks'), { recursive: true });
    await writeFile(
      join(stateDir, 'tasks', 'gwd_orphan_1.json'),
      JSON.stringify({ task_id: 'gwd_orphan_1', title: 'Orphaned Task', mode: 'local_relay', status: 'running', created_at_ms: Date.now() - 5000 }),
      'utf8',
    );
    await writeFile(
      join(stateDir, 'stats.json'),
      JSON.stringify({
        week_key: '2025-W01',
        weekly_tasks_completed: 7,
        weekly_turns_saved: 28,
        lifetime_tasks_completed: 12,
        lifetime_turns_saved: 50,
      }),
      'utf8',
    );

    const supCheck = await new DockSupervisor({
      stateDir,
      callExtension: async () => ({}),
      nowFn: () => new Date('2026-12-12T12:00:00Z'),
    }).init();

    const orphanSt = await supCheck.getStatus({ task_id: 'gwd_orphan_1' });
    assert.equal(orphanSt.status, 'interrupted');
    assert.equal(supCheck.stats.weekly_tasks_completed, 0, 'Weekly tasks must reset on new ISO week');
    assert.equal(supCheck.stats.lifetime_tasks_completed, 12, 'Lifetime tasks must be preserved across week rollover');

    // Now start full daemon and test read_only: true audit dispatch (0 worktree created!)
    daemon = await startFullDaemon({
      port: 0,
      stateDir,
      supervisorOpts: {
        postToolQuietMs: 180,
        pollIntervalMs: 90,
        humanizeDelayRangeMs: [5, 10],
      },
    });
    const { port, token } = daemon.hub;

    let lastAllocateParams = null;
    extWs = await connectMockExtensionWs({
      port,
      token,
      onCommand: async (action, params) => {
        if (action === 'allocate_and_send') {
          lastAllocateParams = params;
          return {
            tab_id: 888,
            baseline_turn_count: 0,
            actual_web_mode: params.web_mode,
            actual_model: params.model === 'carbon' ? 'Gemini Carbon' : `Gemini ${params.model}`,
            actual_thinking: params.web_mode === 'task' ? 'task_auto' : (params.thinking || 'default'),
          };
        }
        if (action === 'poll_worker') {
          return {
            ok: true,
            generating: false,
            has_unhandled_confirm_card: false,
            denied_forbidden_tool: null,
            turn_count: 1,
            latest_reply: [
              '## 结论',
              '`scale(n)` 未校验 `Number.isFinite(n)`，传入 `undefined` 会返回 `NaN`。',
              '## 发现与定位',
              '- `src/math.mjs`: 第 2 行直接执行乘法。',
              '## 修复或优化建议',
              '- 增加类型断言或默认回退。',
              '===DOCK_DONE===',
            ].join('\n'),
          };
        }
        return { ok: true };
      },
    });

    const disp = await callLocalHubHttp({
      port,
      token,
      method: 'POST',
      path: '/api/dispatch',
      body: {
        dir: repoDir,
        brief: '审查 src/math.mjs 的边界输入隐患',
        files: ['src/math.mjs'],
        read_only: true,
        wait_sec: 10,
      },
    });
    assert.equal(disp.data.ok, true);
    assert.equal(disp.data.read_only, true);
    assert.equal(disp.data.status, 'completed');
    assert.equal(lastAllocateParams?.web_mode, 'task', 'Default web_mode must be task');
    assert.equal(lastAllocateParams?.model, 'carbon', 'Default model must be carbon');
    assert.equal(disp.data.web_mode, 'task');
    assert.equal(disp.data.actual_model, 'Gemini Carbon');
    assert.match(disp.data.result_markdown, /Number\.isFinite/);
    assert.equal(disp.data.result_markdown.includes('===DOCK_DONE==='), false, 'Trailing sentinel must be stripped');

    // Verify 0 sandbox worktrees were created on disk for read_only mode
    const sandboxCreated = await stat(join(stateDir, 'gwd_sandboxes')).then(() => true, () => false);
    assert.equal(sandboxCreated, false, 'read_only mode must create 0 worktree sandboxes');

    // Calling promote on a read_only task must return a clear READ_ONLY_TASK_NO_PROMOTE code
    const badProm = await callLocalHubHttp({
      port,
      token,
      method: 'POST',
      path: '/api/promote',
      body: { task_id: disp.data.task_id },
    });
    assert.equal(badProm.data.ok, false);
    assert.equal(badProm.data.code, 'READ_ONLY_TASK_NO_PROMOTE');
  } finally {
    extWs?.close();
    await daemon?.hub.close().catch(() => {});
    await rm(rootTmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('setupAgentConfig hardens standalone Codex config.toml and skips duplicates when Dongshouya relay is present', async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'gwd-codex-cfg-'));
  try {
    // 1. Standalone open-source Codex user: writes [mcp_servers.gemini_win_dock] with timeouts & NO_PROXY
    const r1 = await setupAgentConfig({ agent: 'codex', homeDir: fakeHome });
    assert.equal(r1.ok, true);
    assert.equal(r1.integrated_via_dongshouya_relay, false);
    const writtenToml = await readFile(join(fakeHome, '.codex', 'config.toml'), 'utf8');
    assert.match(writtenToml, /\[mcp_servers\.gemini_win_dock\]/);
    assert.match(writtenToml, /startup_timeout_sec = 30/);
    assert.match(writtenToml, /tool_timeout_sec = 120/);
    assert.match(writtenToml, /NO_PROXY = "127\.0\.0\.1,localhost,::1"/);

    // 2. Machine already running Dongshouya unified relay: skips duplicate [mcp_servers.gemini_win_dock]
    await writeFile(
      join(fakeHome, '.codex', 'config.toml'),
      '[mcp_servers.dongshouya]\ncommand = "node"\nargs = ["gateway/dsy-mcp-relay.mjs", "--channel=codex"]\n',
      'utf8',
    );
    const r2 = await setupAgentConfig({ agent: 'codex', homeDir: fakeHome });
    assert.equal(r2.ok, true);
    assert.equal(r2.integrated_via_dongshouya_relay, true);
    const dsyToml = await readFile(join(fakeHome, '.codex', 'config.toml'), 'utf8');
    assert.equal(dsyToml.includes('[mcp_servers.gemini_win_dock]'), false);
  } finally {
    await rm(fakeHome, { recursive: true, force: true }).catch(() => {});
  }
});
