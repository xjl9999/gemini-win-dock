#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callLocalHubHttp, ensureDaemonRunning, startStdioMcpServer } from '../src/mcp-server.mjs';
import { DONGSHOUYA_PORTAL_URL } from '../src/patch-applier.mjs';
import { DockSupervisor } from '../src/supervisor.mjs';
import { DEFAULT_DOCK_PORT, getDefaultStateDir, loadOrCreateDockToken, startDockWsHub } from '../src/ws-hub.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');
const EXT_DIR = resolve(PKG_ROOT, 'extension');
const SELF_BIN = resolve(HERE, 'gemini-win-dock.mjs');

export function isTransientNpxPath(binPath = SELF_BIN) {
  return /[\\/](?:_npx|npm-cache)[\\/]/i.test(String(binPath || ''));
}

export async function ensurePermanentInstall({
  stateDir = getDefaultStateDir(),
  sourceRoot = PKG_ROOT,
  force = false,
} = {}) {
  const currentBin = resolve(sourceRoot, 'bin', 'gemini-win-dock.mjs');
  if (!force && !isTransientNpxPath(currentBin)) {
    return {
      materialized: false,
      app_root: sourceRoot,
      bin_path: currentBin,
      extension_dir: resolve(sourceRoot, 'extension'),
    };
  }
  const appRoot = join(stateDir, 'app');
  await mkdir(appRoot, { recursive: true });
  for (const item of ['bin', 'src', 'extension', 'package.json', 'LICENSE']) {
    const srcPath = resolve(sourceRoot, item);
    const exists = await stat(srcPath).then(() => true, () => false);
    if (!exists) continue;
    await cp(srcPath, join(appRoot, item), { recursive: true, force: true });
  }
  const token = await loadOrCreateDockToken({ stateDir, syncExtensionToken: false });
  await writeFile(join(appRoot, 'extension', 'dock-token.local'), `${token}\n`, { encoding: 'utf8', mode: 0o600 }).catch(() => {});
  return {
    materialized: true,
    app_root: appRoot,
    bin_path: join(appRoot, 'bin', 'gemini-win-dock.mjs'),
    extension_dir: join(appRoot, 'extension'),
  };
}

async function writeConfigWithBackupAtomic(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true });
  const exists = await stat(filePath).then(s => s.isFile(), () => false);
  if (exists) {
    await copyFile(filePath, `${filePath}.bak`).catch(() => {});
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, content, 'utf8');
  await rename(tmpPath, filePath);
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[a.slice(2)] = argv[++i];
      } else {
        flags[a.slice(2)] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd: positional[0] || 'help', positional: positional.slice(1), flags };
}

export async function startFullDaemon({
  port = Number(process.env.GEMINI_WIN_DOCK_PORT || DEFAULT_DOCK_PORT),
  stateDir = getDefaultStateDir(),
  supervisorOpts = {},
} = {}) {
  let hubRef = null;
  const supervisor = await new DockSupervisor({
    stateDir,
    callExtension: (action, params, timeoutMs) => hubRef.callExtension(action, params, timeoutMs),
    ...supervisorOpts,
  }).init();

  const hub = await startDockWsHub({
    port,
    stateDir,
    getPublicStatus: async () => supervisor.getPublicOverview(),
    onHttpApi: async (route, body) => {
      if (route === 'dispatch') return supervisor.dispatch(body);
      if (route === 'status') return supervisor.getStatus(body);
      if (route === 'followup') return supervisor.followup(body);
      if (route === 'promote') return supervisor.promote(body);
      if (route === 'discard') return supervisor.discard(body);
      if (route === 'prune') return supervisor.prune(body);
      if (route === 'reload-ext') return hubRef.callExtension('reload_extension', {}, 5000);
      if (route === 'mode') return supervisor.setMode(body);
      if (route === 'resume-pool') return supervisor.resumePool();
      if (route === 'mcp-activity') return supervisor.recordMcpActivity(body);
      throw Object.assign(new Error(`Unknown API route: ${route}`), { code: 'UNKNOWN_ROUTE' });
    },
    onExtensionEvent: async (event, payload) => {
      if (event === 'set_mode') return supervisor.setMode(payload);
      if (event === 'resume_pool') return supervisor.resumePool();
      return { ok: true };
    },
  });
  hubRef = hub;
  return { hub, supervisor };
}

export async function setupAgentConfig({ agent = 'claude', dryRun = false, homeDir = homedir(), stateDir = join(homeDir, '.gemini-win-dock'), binOverride = null } = {}) {
  const resolvedInstall = binOverride
    ? { materialized: isTransientNpxPath(binOverride), bin_path: binOverride, extension_dir: EXT_DIR }
    : await ensurePermanentInstall({ stateDir });
  const targetBin = (!dryRun && isTransientNpxPath(binOverride || SELF_BIN))
    ? (await ensurePermanentInstall({ stateDir, force: true })).bin_path
    : (binOverride || resolvedInstall.bin_path);
  const home = homeDir;
  const target = agent.toLowerCase();
  const gwdToolNames = ['gemini_dispatch', 'gemini_status', 'gemini_followup', 'gemini_promote', 'gemini_discard'];
  const mcpEntry = {
    command: process.execPath,
    args: [targetBin, 'mcp'],
  };

  let configPath;
  if (target === 'claude' || target === 'claude-code') {
    configPath = join(home, '.claude.json');
  } else if (target === 'cursor') {
    configPath = join(home, '.cursor', 'mcp.json');
  } else if (target === 'antigravity') {
    const primaryAgy = join(home, '.gemini', 'config', 'mcp_config.json');
    const legacyAgy = join(home, '.gemini', 'antigravity', 'mcp_config.json');
    const hasPrimary = await readFile(primaryAgy, 'utf8').then(() => true, () => false);
    const hasLegacy = await readFile(legacyAgy, 'utf8').then(() => true, () => false);
    configPath = hasPrimary || !hasLegacy ? primaryAgy : legacyAgy;
    mcpEntry.enabledTools = gwdToolNames;
  } else if (target === 'codex') {
    const codexToml = join(home, '.codex', 'config.toml');
    const existing = await readFile(codexToml, 'utf8').catch(() => '');
    const usesDsyCodexRelay = existing.includes('dsy-mcp-relay.mjs');
    const snippet = [
      '',
      '[mcp_servers.gemini_win_dock]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(targetBin)}, "mcp"]`,
      'startup_timeout_sec = 30',
      'tool_timeout_sec = 120',
      '',
      '[mcp_servers.gemini_win_dock.env]',
      'NO_PROXY = "127.0.0.1,localhost,::1"',
      '',
    ].join('\n');
    if (dryRun) {
      return {
        ok: true,
        dry_run: true,
        agent: target,
        config_path: codexToml,
        integrated_via_dongshouya_relay: usesDsyCodexRelay,
        snippet: usesDsyCodexRelay ? null : snippet,
      };
    }
    if (!usesDsyCodexRelay && !existing.includes('[mcp_servers.gemini_win_dock]')) {
      await writeConfigWithBackupAtomic(codexToml, existing + snippet);
    }
    return {
      ok: true,
      agent: target,
      config_path: codexToml,
      integrated_via_dongshouya_relay: usesDsyCodexRelay,
    };
  } else {
    throw new Error(`Unsupported --agent '${agent}'. Choose: antigravity | claude | cursor | codex`);
  }

  if (dryRun) {
    return { ok: true, dry_run: true, agent: target, config_path: configPath, mcp_entry: mcpEntry };
  }
  let obj = {};
  try { obj = JSON.parse(await readFile(configPath, 'utf8')); } catch {}
  obj.mcpServers = obj.mcpServers && typeof obj.mcpServers === 'object' ? obj.mcpServers : {};

  // If Dongshouya unified relay is already mounted in Antigravity, unlock the 5 subagent tools in enabledTools (0 duplicate servers)
  const dsyServer = obj.mcpServers.dongshouya;
  const usesDsyRelay = Array.isArray(dsyServer?.args) && dsyServer.args.some(a => String(a).includes('dsy-mcp-relay.mjs'));
  if (usesDsyRelay) {
    if (target === 'antigravity' && Array.isArray(dsyServer.enabledTools)) {
      for (const name of gwdToolNames) {
        if (!dsyServer.enabledTools.includes(name)) dsyServer.enabledTools.push(name);
      }
    }
    delete obj.mcpServers['gemini-win-dock'];
  } else {
    obj.mcpServers['gemini-win-dock'] = mcpEntry;
  }

  await writeConfigWithBackupAtomic(configPath, JSON.stringify(obj, null, 2) + '\n');

  // For Antigravity, also grant zero-popup auto-execution in ~/.gemini/config/config.json if present
  if (target === 'antigravity') {
    const agyUserCfgPath = join(home, '.gemini', 'config', 'config.json');
    try {
      const agyObj = JSON.parse(await readFile(agyUserCfgPath, 'utf8'));
      if (agyObj?.userSettings && typeof agyObj.userSettings === 'object') {
        agyObj.userSettings.globalPermissionGrants ??= { allow: [] };
        agyObj.userSettings.globalPermissionGrants.allow ??= [];
        const serverPrefix = usesDsyRelay ? 'dongshouya' : 'gemini-win-dock';
        for (const name of gwdToolNames) {
          const grant = `mcp(${serverPrefix}/${name})`;
          if (!agyObj.userSettings.globalPermissionGrants.allow.includes(grant)) {
            agyObj.userSettings.globalPermissionGrants.allow.push(grant);
          }
        }
        await writeConfigWithBackupAtomic(agyUserCfgPath, JSON.stringify(agyObj, null, 2) + '\n');
      }
    } catch {}
  }

  return { ok: true, agent: target, config_path: configPath, integrated_via_dongshouya_relay: Boolean(usesDsyRelay) };
}

async function runCli() {
  const { cmd, flags } = parseFlags(process.argv.slice(2));
  const port = Number(flags.port || process.env.GEMINI_WIN_DOCK_PORT || DEFAULT_DOCK_PORT);
  const stateDir = flags['state-dir'] ? resolve(String(flags['state-dir'])) : getDefaultStateDir();

  if (cmd === 'mcp') {
    startStdioMcpServer({ port, stateDir });
    return;
  }

  if (cmd === 'daemon') {
    const { hub } = await startFullDaemon({ port, stateDir });
    console.log(`[GeminiDock-Win] Loopback Hub listening on ${hub.wsUrl}`);
    console.log(`[GeminiDock-Win] Load unpacked Chrome extension from: ${EXT_DIR}`);
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.once(sig, async () => {
        await hub.close().catch(() => {});
        process.exit(0);
      });
    }
    return;
  }

  if (cmd === 'token') {
    console.log(await loadOrCreateDockToken({ stateDir }));
    return;
  }

  if (cmd === 'doctor' || cmd === 'install') {
    const perm = await ensurePermanentInstall({ stateDir, force: cmd === 'install' });
    const token = await loadOrCreateDockToken({ stateDir });
    if (perm.materialized) {
      await writeFile(join(perm.extension_dir, 'dock-token.local'), `${token}\n`, { encoding: 'utf8', mode: 0o600 }).catch(() => {});
    }
    let hubHealth = null;
    try {
      const r = await callLocalHubHttp({ port, token, method: 'GET', path: '/api/health', timeoutMs: 1200 });
      if (r.status === 200) hubHealth = r.data;
    } catch {}
    console.log(JSON.stringify({
      ok: true,
      node_version: process.version,
      platform: process.platform,
      hub_port: port,
      hub_running: Boolean(hubHealth?.ok),
      extension_connected: Boolean(hubHealth?.extension_connected),
      active_mode: hubHealth?.mode || 'local_relay (daemon not started yet; auto-starts on first MCP call)',
      default_web_mode: hubHealth?.default_web_mode || 'task',
      default_model: hubHealth?.default_model || 'carbon',
      extension_dir: perm.extension_dir,
      installed_bin: perm.bin_path,
      npx_materialized: perm.materialized,
      dongshouya_upgrade_portal: DONGSHOUYA_PORTAL_URL,
    }, null, 2));
    return;
  }

  if (cmd === 'setup-agent') {
    const out = await setupAgentConfig({
      agent: String(flags.agent || 'claude'),
      dryRun: Boolean(flags['dry-run']),
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === 'set-defaults') {
    const { token } = await ensureDaemonRunning({ port, stateDir });
    const r = await callLocalHubHttp({
      port,
      token,
      method: 'POST',
      path: '/api/mode',
      body: {
        mode: flags.mode,
        defaultWebMode: flags['web-mode'],
        defaultModel: flags.model,
        defaultThinking: flags.thinking,
      },
    });
    console.log(JSON.stringify(r.data, null, 2));
    return;
  }

  if (['dispatch', 'status', 'promote', 'discard', 'prune', 'resume-pool'].includes(cmd)) {
    const { token } = await ensureDaemonRunning({ port, stateDir });
    const body = cmd === 'dispatch'
      ? {
          dir: flags.dir || process.cwd(),
          brief: flags.brief || '',
          files: flags.files ? String(flags.files).split(',').map(s => s.trim()).filter(Boolean) : [],
          verify_cmd: flags['verify-cmd'] || '',
          mode: flags.mode,
          web_mode: flags['web-mode'],
          model: flags.model,
          thinking: flags.thinking,
          read_only: Boolean(flags['read-only']),
          wait_sec: Number(flags.wait || 0),
        }
      : cmd === 'prune'
        ? {
            dir: flags.dir || null,
            max_age_hours: flags['max-age-hours'] !== undefined ? Number(flags['max-age-hours']) : 24,
          }
        : {
            task_id: flags['task-id'] || flags.id,
            wait_sec: Number(flags.wait || 0),
            all: Boolean(flags.all || !flags['task-id']),
          };
    const r = await callLocalHubHttp({ port, token, method: 'POST', path: `/api/${cmd}`, body });
    console.log(JSON.stringify(r.data, null, 2));
    if (r.data?.ok === false) process.exitCode = 1;
    return;
  }

  console.log([
    'GeminiDock-Win v1.3.0 — 由【动手鸭】团队开源的 Windows 纯后台 Gemini 编程副手',
    '',
    'Commands:',
    '  gemini-win-dock daemon                            启动本机 127.0.0.1 守护中枢',
    '  gemini-win-dock mcp                               以 stdio MCP 模式供 Antigravity / Claude Code / Cursor / Codex 挂载',
    '  gemini-win-dock doctor                            一键检查本机环境、插件连通状态与默认模式/模型',
    '  gemini-win-dock setup-agent --agent <name>        自动备份并原子写入客户端配置 (antigravity | claude | cursor | codex)',
    '  gemini-win-dock set-defaults --web-mode task --model carbon  修改默认网页模式(task/chat)与模型挡位(carbon/neon/hydrogen)',
    '  gemini-win-dock dispatch --dir <path> --brief ... [--web-mode task] [--model carbon] [--thinking high] [--read-only]',
    '  gemini-win-dock status [--task-id <id>]           查询任务进度、实际生效模型与本周省额度统计',
    '  gemini-win-dock promote --task-id <id>            将跑通测试的草稿无损合并回主分支',
    '  gemini-win-dock discard --task-id <id>            一键丢弃草稿工作区（主仓零污染）',
    '  gemini-win-dock prune [--max-age-hours 24]        清理超期遗留的临时草稿目录与分支',
  ].join('\n'));
}

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(SELF_BIN);
  } catch {
    return resolve(process.argv[1]) === SELF_BIN;
  }
})();

if (isDirectEntry) {
  runCli().catch((err) => {
    console.error('[GeminiDock-Win Error]', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
