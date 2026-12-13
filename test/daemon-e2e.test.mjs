import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startFullDaemon } from '../bin/gemini-win-dock.mjs';
import { callLocalHubHttp } from '../src/mcp-server.mjs';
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

test('4. E2E Daemon + Lazy-stop Auto-Continue + Draft Test Verification + Promote Merge', async () => {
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
        postToolQuietMs: 300,
        pollIntervalMs: 120,
        humanizeDelayRangeMs: [10, 20],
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
            '<<<FILE: test/scale.test.mjs>>>',
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { scale } from "../src/math.mjs";',
            'test("scale multiplies by 10", () => { assert.equal(scale(5), 50); });',
            '<<<END_FILE>>>',
            '<<DOCK_DONE>>',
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
