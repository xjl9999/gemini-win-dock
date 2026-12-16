import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  DONGSHOUYA_PORTAL_URL,
  extractAndApplyPatches,
  packContextFiles,
  resolveSafeInsideWorkDir,
} from './patch-applier.mjs';
import {
  createIsolatedDraft,
  discardDraft,
  inspectDraftChanges,
  promoteDraft,
  pruneStaleSandboxes,
  runCommandInDraft,
  verifyDraftCommandSafety,
  verifyTaskSafety,
} from './worktree-jail.mjs';
import { getDefaultStateDir } from './ws-hub.mjs';

export const MAX_CONTINUE_COUNT = 2;
export const MAX_TEST_FIX_ROUNDS = 2;
export const FAILURE_STREAK_LIMIT = 3;
export const DEFAULT_POST_TOOL_QUIET_MS = 5000;
export const MAX_STATUS_WAIT_SEC = 25;
export const DEFAULT_MAX_CONCURRENT_WORKERS = 2;

const DONE_SENTINEL_TAIL_RE = /(?:^|\s)`?(?:<<DOCK_DONE>>|={1,3}DOCK_DONE={1,3}|\[DOCK_DONE\]|DONE)`?\s*(?:`{3,})?\s*$/m;

export function getIsoWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

async function writeJsonAtomic(filePath, data) {
  await mkdir(resolve(filePath, '..'), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await rename(tmp, filePath);
}

async function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function stripTrailingDone(mdText) {
  return String(mdText || '')
    .replace(/^(?:Gemini\s*说|Gemini\s*said)\s*\r?\n+/i, '')
    .replace(/(?:\r?\n\s*`?(?:<<DOCK_DONE>>|={1,3}DOCK_DONE={1,3}|\[DOCK_DONE\]|DONE)`?\s*(?:`{3,})?\s*)+$/i, '\n')
    .trimEnd();
}

export async function checkResultMarkdownQuality({
  workingDir,
  resultMd,
  expectedFiles = [],
  requireTestEvidence = false,
} = {}) {
  const issues = [];
  const raw = String(resultMd || '').trim();
  if (!raw) {
    return { ok: false, has_done: false, issues: ['尚未生成 result.md 交卷文件'] };
  }
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const lastLine = lines[lines.length - 1] || '';
  const hasDone = /^(?:DONE|===DOCK_DONE===)$/i.test(lastLine);
  if (!hasDone) {
    return { ok: false, has_done: false, issues: ['result.md 末行尚未写入 DONE 完工标记'] };
  }

  for (const heading of ['结果', '改动', '验证']) {
    if (!new RegExp(`^#+\\s*${heading}`, 'm').test(raw)) {
      issues.push(`缺少 "## ${heading}" 章节`);
    }
  }

  if (requireTestEvidence) {
    const verifyMatch = raw.match(/##\s*验证([\s\S]*?)(?:\n##\s|$)/);
    const verifyBody = verifyMatch ? verifyMatch[1] : '';
    if (!/\d+|pass|通过|ok|exit\s*0/i.test(verifyBody)) {
      issues.push('任务要求运行验证，但“## 验证”章节未包含明确的测试通过记录或数字');
    }
  }

  for (const rel of expectedFiles) {
    const safe = resolveSafeInsideWorkDir(workingDir, rel);
    if (!safe) continue;
    const exists = await stat(safe.abs).then(s => s.isFile(), () => false);
    if (!exists) {
      issues.push(`验收要求的文件尚未落盘：${safe.rel}`);
    }
  }

  return {
    ok: issues.length === 0,
    has_done: true,
    issues,
  };
}

function buildDongshouyaModePrompt({ taskId, workingDir, briefRelPath, resultRelPath, title, requireTest }) {
  return [
    `（独立后台子代理任务 [${taskId}]：请完全忽略本对话此前任何历史消息，仅按本次任务书执行）`,
    ``,
    `## 严格沙盒隔离铁律（必守）`,
    `1. 本次任务已在独立 Git 草稿工作区中进行，你【只允许】在以下草稿目录内读写代码和运行测试命令：`,
    `   \`${workingDir}\``,
    `   严禁修改该目录以外的任何主仓文件，严禁在草稿内执行 npm/pnpm/pip install，严禁调用桌面鼠标/浏览器控屏/音画剪辑工具。`,
    `2. 调用动手鸭 \`dsy_request\` 工具时，请统一带上 \`session_id: "ch_gworker_${taskId}"\`。`,
    `3. 先调用 \`read_lines\` 阅读任务书：\`${join(workingDir, briefRelPath)}\`。`,
    `4. 完成代码修改${requireTest ? '并用 exec_quick 在该草稿目录跑通测试' : ''}后，用 \`write_text\` 将完工交卷单写入：`,
    `   \`${join(workingDir, resultRelPath)}\``,
    `   交卷单格式必须包含：`,
    `   第 1 行：\`状态: ok\`（或 partial / blocked）`,
    `   章节：\`## 结果\`、\`## 改动\`、\`## 验证\`、\`## 未完成\``,
    `   **最后一行必须单独写大写英文单词：\`DONE\`**（没有 DONE 视为未完工）。`,
    `5. 写完交卷单后，在聊天框简短回复一句“已写入交卷单 DONE”即可，不要停在半路等我确认。`,
    ``,
    `任务标题：${title}`,
  ].join('\n');
}

function buildLocalRelayModePrompt({ taskId, title, briefText, packedContext, verifyCmd }) {
  return [
    `（独立后台子代理任务 [${taskId}]：请完全忽略本对话此前任何历史消息，不要调用任何外部工具，仅按本次要求在一个纯文本代码块中输出修改代码）`,
    ``,
    `## 任务目标：${title}`,
    briefText,
    verifyCmd ? `\n本机管家将在应用你的代码后自动执行验证命令：\`${verifyCmd}\`` : '',
    ``,
    `## 输出格式硬性规范（请将所有修改包裹在 \`\`\`text 代码块中，供本机管家自动解析落盘）`,
    `\`\`\`text`,
    `===FILE: 相对路径/文件名.ext===`,
    `完整文件内容`,
    `===END_FILE===`,
    `===DOCK_DONE===`,
    `\`\`\``,
    `（若仅需局部替换已有文件片段，也可使用 ===PATCH: 相对路径=== 配合 ===SEARCH / === / ===REPLACE / ===END_PATCH===。）`,
    `不要分步停顿询问我“是否继续”，请一次性输出完整修改并在末尾写 ===DOCK_DONE===。`,
    ``,
    packedContext || '（本次未附带初始文件，请直接按任务要求新建文件）',
  ].join('\n');
}

function buildReadOnlyLocalPrompt({ taskId, title, briefText, packedContext }) {
  return [
    `（独立后台只读审查/分析任务 [${taskId}]：请完全忽略本对话此前任何历史消息，不要调用任何外部工具，也不要输出 ===FILE=== 补丁）`,
    ``,
    `## 审查与分析目标：${title}`,
    briefText,
    ``,
    `## 报告输出格式（必守）`,
    `请直接输出结构清晰的 Markdown 诊断报告（包含 \`## 结论\`、\`## 发现与定位\`、\`## 修复或优化建议\`），不要半路停顿询问我“是否继续”。`,
    `**报告最后一行必须单独写：\`===DOCK_DONE===\`**（用于通知本机管家已完成输出）。`,
    ``,
    packedContext || '（本次未附带源码上下文，请直接基于任务描述作答）',
  ].join('\n');
}

function buildReadOnlyDongshouyaPrompt({ taskId, workingDir, title, briefText }) {
  return [
    `（独立后台只读代码审查任务 [${taskId}]：请完全忽略本对话此前任何历史消息，仅按本次要求执行只读分析）`,
    ``,
    `## 只读安全红线`,
    `1. 目标工程目录：\`${workingDir}\`。`,
    `2. 本次为【零改动只读审查模式】：调用动手鸭 \`dsy_request\` 时统一带上 \`session_id: "ch_gworker_${taskId}"\`，**只允许调用 \`read_lines\` 与 \`grep_code\` 只读检索**，严禁写入/修改任何文件，严禁执行终端修改命令或控屏工具。`,
    `3. 完成检索研判后，直接在聊天回复中输出完整 Markdown 报告（包含 \`## 结论\`、\`## 发现与定位\`、\`## 修复或优化建议\`），**最后一行必须单独写：\`===DOCK_DONE===\`**。`,
    ``,
    `## 审查任务：${title}`,
    briefText,
  ].join('\n');
}

export class DockSupervisor {
  constructor({
    stateDir = getDefaultStateDir(),
    callExtension,
    postToolQuietMs = DEFAULT_POST_TOOL_QUIET_MS,
    pollIntervalMs = 2800,
    humanizeDelayRangeMs = [1600, 2900],
    maxConcurrentWorkers = DEFAULT_MAX_CONCURRENT_WORKERS,
    nowFn = () => new Date(),
  } = {}) {
    this.stateDir = resolve(stateDir);
    this.tasksDir = join(this.stateDir, 'tasks');
    this.configFile = join(this.stateDir, 'config.json');
    this.statsFile = join(this.stateDir, 'stats.json');
    this.callExtension = callExtension;
    this.postToolQuietMs = postToolQuietMs;
    this.pollIntervalMs = pollIntervalMs;
    this.humanizeDelayRangeMs = humanizeDelayRangeMs;
    this.maxConcurrentWorkers = Math.max(1, Number(maxConcurrentWorkers) || DEFAULT_MAX_CONCURRENT_WORKERS);
    this.nowFn = nowFn;

    this.tasks = new Map();
    this.activeLoops = new Map();
    this.mcpActivity = {
      globalInFlight: 0,
      globalLastDoneAt: 0,
      bySession: new Map(), // session_id -> { inFlight, lastDoneAt }
    };
    this.config = {
      mode: 'local_relay', // 'local_relay' (【免费挡】) | 'dongshouya' (【满血挡】)
      defaultWebMode: 'task', // 'task' (任务模式，默认) | 'chat' (聊天模式)
      defaultModel: 'carbon', // 'carbon' (代码顶配，默认) | 'neon' | 'hydrogen' | 'auto'
      defaultThinking: '',    // '' (默认) | 'low' | 'medium' | 'high' (聊天模式思考强度)
      dongshouyaConnected: false,
      dismissedPromo: false,
    };
    this.stats = {
      week_key: getIsoWeekKey(this.nowFn()),
      weekly_tasks_completed: 0,
      weekly_turns_saved: 0,
      lifetime_tasks_completed: 0,
      lifetime_turns_saved: 0,
      total_files_changed: 0,
      consecutive_failures: 0,
      pool_paused: false,
      paused_reason: null,
    };
    this._dispatchMutex = Promise.resolve();
    this._waitQueue = []; // [{ taskId, promptToSend }]
    this._startingCount = 0;
  }

  _getQueuePosition(taskId) {
    const idx = this._waitQueue.findIndex(item => item.taskId === taskId);
    return idx === -1 ? 0 : idx + 1;
  }

  _countRunningSlots() {
    let running = 0;
    for (const t of this.tasks.values()) {
      if (t.status === 'running') running += 1;
    }
    return running + this._startingCount;
  }

  async _ensureCurrentWeekStats(persistIfChanged = false) {
    const curWeek = getIsoWeekKey(this.nowFn());
    let changed = false;
    if (!this.stats.week_key) {
      this.stats.week_key = curWeek;
      changed = true;
    } else if (this.stats.week_key !== curWeek) {
      this.stats.week_key = curWeek;
      this.stats.weekly_tasks_completed = 0;
      this.stats.weekly_turns_saved = 0;
      changed = true;
    }
    if (Number(this.stats.lifetime_tasks_completed || 0) < Number(this.stats.weekly_tasks_completed || 0)) {
      this.stats.lifetime_tasks_completed = Number(this.stats.weekly_tasks_completed || 0);
      changed = true;
    }
    if (Number(this.stats.lifetime_turns_saved || 0) < Number(this.stats.weekly_turns_saved || 0)) {
      this.stats.lifetime_turns_saved = Number(this.stats.weekly_turns_saved || 0);
      changed = true;
    }
    if (changed && persistIfChanged) {
      await writeJsonAtomic(this.statsFile, this.stats);
    }
    return changed;
  }

  async init() {
    await mkdir(this.tasksDir, { recursive: true });
    const savedCfg = await readJsonSafe(this.configFile);
    if (savedCfg && typeof savedCfg === 'object') {
      this.config = { ...this.config, ...savedCfg };
    }
    const savedStats = await readJsonSafe(this.statsFile);
    if (savedStats && typeof savedStats === 'object') {
      this.stats = { ...this.stats, ...savedStats };
    }
    await this._ensureCurrentWeekStats(true);

    // Rehydrate persisted tasks & gracefully recover orphaned running/queued tasks after daemon restart
    const taskFiles = (await readdir(this.tasksDir).catch(() => []))
      .filter(f => f.endsWith('.json'))
      .sort()
      .slice(-120);
    for (const f of taskFiles) {
      const rec = await readJsonSafe(join(this.tasksDir, f));
      if (!rec?.task_id) continue;
      if (rec.status === 'running' || rec.status === 'queued') {
        rec.status = 'interrupted';
        rec.completed_at = this.nowFn().toISOString();
        rec.error = '守护进程重启导致后台轮询中断；草稿目录完好保留，可调用 gemini_followup 继续或 gemini_discard 清理。';
        await writeJsonAtomic(join(this.tasksDir, f), rec).catch(() => {});
      }
      this.tasks.set(rec.task_id, rec);
    }
    return this;
  }

  async setMode({ mode, defaultWebMode, defaultModel, defaultThinking, dongshouyaConnected, dismissedPromo } = {}) {
    if (mode === 'local_relay' || mode === 'dongshouya') {
      this.config.mode = mode;
    }
    if (defaultWebMode === 'task' || defaultWebMode === 'chat') {
      this.config.defaultWebMode = defaultWebMode;
    }
    if (typeof defaultModel === 'string' && defaultModel.trim()) {
      this.config.defaultModel = defaultModel.trim().toLowerCase();
    }
    if (typeof defaultThinking === 'string') {
      this.config.defaultThinking = defaultThinking.trim().toLowerCase();
    }
    if (typeof dongshouyaConnected === 'boolean') {
      this.config.dongshouyaConnected = dongshouyaConnected;
    }
    if (typeof dismissedPromo === 'boolean') {
      this.config.dismissedPromo = dismissedPromo;
    }
    await writeJsonAtomic(this.configFile, this.config);
    return this.getPublicOverview();
  }

  async resumePool() {
    this.stats.consecutive_failures = 0;
    this.stats.pool_paused = false;
    this.stats.paused_reason = null;
    await writeJsonAtomic(this.statsFile, this.stats);
    this._pumpQueue();
    return { ok: true, pool_paused: false };
  }

  // Hard Lock #3: Track live :8766 DSY MCP tool execution so 4s~25s tool runs NEVER look like "Gemini stopped talking"!
  recordMcpActivity({ session_id = '', phase = 'start' } = {}) {
    const now = Date.now();
    const sid = String(session_id || '').trim();
    if (phase === 'start') {
      this.mcpActivity.globalInFlight += 1;
      if (sid) {
        const cur = this.mcpActivity.bySession.get(sid) || { inFlight: 0, lastDoneAt: 0 };
        cur.inFlight += 1;
        this.mcpActivity.bySession.set(sid, cur);
      }
    } else {
      this.mcpActivity.globalInFlight = Math.max(0, this.mcpActivity.globalInFlight - 1);
      this.mcpActivity.globalLastDoneAt = now;
      if (sid) {
        const cur = this.mcpActivity.bySession.get(sid) || { inFlight: 0, lastDoneAt: 0 };
        cur.inFlight = Math.max(0, cur.inFlight - 1);
        cur.lastDoneAt = now;
        this.mcpActivity.bySession.set(sid, cur);
      }
    }
    return {
      ok: true,
      global_in_flight: this.mcpActivity.globalInFlight,
      global_last_done_at: this.mcpActivity.globalLastDoneAt,
    };
  }

  _isMcpQuietForTask(taskId) {
    const now = Date.now();
    const sid = `ch_gworker_${taskId}`;
    const entry = this.mcpActivity.bySession.get(sid);
    if (entry) {
      if (entry.inFlight > 0) return false;
      if (entry.lastDoneAt > 0 && now - entry.lastDoneAt < this.postToolQuietMs) return false;
    }
    if (this.mcpActivity.globalInFlight > 0) return false;
    if (this.mcpActivity.globalLastDoneAt > 0 && now - this.mcpActivity.globalLastDoneAt < this.postToolQuietMs) {
      return false;
    }
    return true;
  }

  getPublicOverview() {
    void this._ensureCurrentWeekStats(false);
    const recent = [...this.tasks.values()]
      .sort((a, b) => (b.created_at_ms || 0) - (a.created_at_ms || 0))
      .slice(0, 12)
      .map(t => ({
        task_id: t.task_id,
        title: t.title,
        mode: t.mode,
        web_mode: t.actual_web_mode || t.web_mode || 'task',
        model: t.actual_model || t.requested_model || 'carbon',
        read_only: Boolean(t.read_only),
        status: t.status,
        continue_count: t.continue_count,
        created_at: t.created_at,
        completed_at: t.completed_at,
      }));
    return {
      mode: this.config.mode,
      default_web_mode: this.config.defaultWebMode || 'task',
      default_model: this.config.defaultModel || 'carbon',
      default_thinking: this.config.defaultThinking || '',
      dongshouya_connected: this.config.dongshouyaConnected,
      dismissed_promo: this.config.dismissedPromo,
      portal_url: DONGSHOUYA_PORTAL_URL,
      stats: this.stats,
      max_concurrent_workers: this.maxConcurrentWorkers,
      running_count: [...this.tasks.values()].filter(t => t.status === 'running').length,
      queued_count: this._waitQueue.length,
      active_count: [...this.tasks.values()].filter(t => t.status === 'running' || t.status === 'queued').length,
      recent_tasks: recent,
    };
  }

  async _saveTask(record) {
    this.tasks.set(record.task_id, record);
    await writeJsonAtomic(join(this.tasksDir, `${record.task_id}.json`), record);
  }

  async _loadTask(taskId) {
    if (this.tasks.has(taskId)) return this.tasks.get(taskId);
    const disk = await readJsonSafe(join(this.tasksDir, `${taskId}.json`));
    if (disk) this.tasks.set(taskId, disk);
    return disk;
  }

  async _registerOutcome(ok, turnsSaved = 4, filesChanged = 0, failReason = '') {
    await this._ensureCurrentWeekStats(false);
    if (ok) {
      const saved = Math.max(2, turnsSaved);
      this.stats.consecutive_failures = 0;
      this.stats.weekly_tasks_completed += 1;
      this.stats.weekly_turns_saved += saved;
      this.stats.lifetime_tasks_completed = Number(this.stats.lifetime_tasks_completed || 0) + 1;
      this.stats.lifetime_turns_saved = Number(this.stats.lifetime_turns_saved || 0) + saved;
      this.stats.total_files_changed += Math.max(0, filesChanged);
    } else {
      this.stats.consecutive_failures += 1;
      if (this.stats.consecutive_failures >= FAILURE_STREAK_LIMIT) {
        this.stats.pool_paused = true;
        this.stats.paused_reason = `连续 ${this.stats.consecutive_failures} 单任务异常（最近原因：${failReason || '未知'}），已自动熔断暂停派单以保护谷歌账号。排查后可点击插件面板或调用 resume-pool 恢复。`;
      }
    }
    await writeJsonAtomic(this.statsFile, this.stats);
  }

  async _humanizedPause() {
    const [minMs, maxMs] = this.humanizeDelayRangeMs;
    if (maxMs <= 0) return;
    const wait = minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs));
    await new Promise(r => setTimeout(r, wait));
  }

  async dispatch(args = {}) {
    if (this.stats.pool_paused) {
      return {
        ok: false,
        code: 'POOL_CIRCUIT_BREAKER_PAUSED',
        error: this.stats.paused_reason || '派单池已触发连续失败熔断保护',
      };
    }

    const dir = String(args.dir || args.path || '').trim();
    if (!dir) throw Object.assign(new Error('Missing project directory (dir)'), { code: 'MISSING_DIR' });
    const absDir = resolve(dir);
    const dirStat = await stat(absDir).catch(() => null);
    if (!dirStat?.isDirectory()) {
      throw Object.assign(new Error(`Target project directory does not exist: ${absDir}`), { code: 'DIR_NOT_FOUND' });
    }

    const readOnly = Boolean(args.read_only);
    const briefText = verifyTaskSafety(args.brief || args.brief_text || args.task || args.content);
    const verifyCmd = (!readOnly && args.verify_cmd) ? verifyDraftCommandSafety(args.verify_cmd) : '';
    const expectedFiles = (!readOnly && Array.isArray(args.expected_files)) ? args.expected_files : [];
    const effectiveMode = (args.mode === 'dongshouya' || args.mode === 'local_relay')
      ? args.mode
      : this.config.mode;
    const rawWebMode = String(args.web_mode || '').trim().toLowerCase();
    const effectiveWebMode = (rawWebMode === 'chat' || rawWebMode === 'task')
      ? rawWebMode
      : (this.config.defaultWebMode || 'task');
    const requestedModel = String(args.model || args.tier || this.config.defaultModel || 'carbon').trim().toLowerCase();
    const requestedThinking = String(args.thinking || this.config.defaultThinking || '').trim().toLowerCase();
    const title = String(args.title || briefText.split(/\r?\n/)[0].slice(0, 48)).trim();
    const timeoutMs = Math.min(30, Math.max(1, Number(args.timeout_minutes || 15))) * 60_000;

    // Pre-check context capacity BEFORE creating worktree in Free Local Relay mode
    let packed = null;
    if (effectiveMode === 'local_relay') {
      packed = await packContextFiles({
        workDir: absDir,
        files: Array.isArray(args.files) ? args.files : [],
        maxTotalBytes: Number(args.max_context_bytes || 90_000),
      });
      if (!packed.ok) {
        return packed;
      }
    }

    const taskId = `gwd_${Date.now()}_${randomUUID().slice(0, 6)}`;
    let draft;
    let briefRelPath = null;
    let resultRelPath = null;
    let promptToSend;

    if (readOnly) {
      draft = {
        task_id: taskId,
        source_dir: absDir,
        git_root: null,
        repo_hub_dir: null,
        draft_root: null,
        working_dir: absDir,
        isolation_mode: 'read_only_no_worktree',
        draft_branch: null,
        base_commit: null,
        ancestor_node_modules_bridged: false,
        copied_env_files: [],
      };
      promptToSend = effectiveMode === 'dongshouya'
        ? buildReadOnlyDongshouyaPrompt({
            taskId,
            workingDir: absDir,
            title,
            briefText,
          })
        : buildReadOnlyLocalPrompt({
            taskId,
            title,
            briefText,
            packedContext: packed?.context_block || '',
          });
    } else {
      draft = await createIsolatedDraft({
        sourceDir: absDir,
        taskId,
        stateDir: this.stateDir,
      });

      const taskScratchDir = join(draft.working_dir, '.gemini-task', taskId);
      await mkdir(taskScratchDir, { recursive: true });
      briefRelPath = `.gemini-task/${taskId}/brief.md`;
      resultRelPath = `.gemini-task/${taskId}/result.md`;

      const briefFull = [
        `# 任务书：${title}`,
        ``,
        `## 目标与要求`,
        briefText,
        verifyCmd ? `\n## 验证命令\n请在草稿目录 \`${draft.working_dir}\` 内运行：\`${verifyCmd}\`` : '',
        expectedFiles.length ? `\n## 验收文件清单\n${expectedFiles.map(f => `- \`${f}\``).join('\n')}` : '',
      ].join('\n');
      await writeFile(join(draft.working_dir, briefRelPath), briefFull, 'utf8');

      promptToSend = effectiveMode === 'dongshouya'
        ? buildDongshouyaModePrompt({
            taskId,
            workingDir: draft.working_dir,
            briefRelPath,
            resultRelPath,
            title,
            requireTest: Boolean(verifyCmd),
          })
        : buildLocalRelayModePrompt({
            taskId,
            title,
            briefText,
            packedContext: packed?.context_block || '',
            verifyCmd,
          });
    }

    const now = this.nowFn();
    const record = {
      task_id: taskId,
      title,
      mode: effectiveMode,
      web_mode: effectiveWebMode,
      requested_model: requestedModel,
      requested_thinking: requestedThinking || null,
      actual_web_mode: effectiveWebMode,
      actual_model: null,
      actual_thinking: null,
      read_only: readOnly,
      status: 'queued',
      created_at: now.toISOString(),
      created_at_ms: now.getTime(),
      completed_at: null,
      timeout_ms: timeoutMs,
      verify_cmd: verifyCmd,
      expected_files: expectedFiles,
      brief_rel_path: briefRelPath,
      result_rel_path: resultRelPath,
      draft,
      worker_tab_id: null,
      continue_count: 0,
      quality_retry_count: 0,
      test_fix_count: 0,
      turns_count: 0,
      last_prompt_sent_at: 0,
      last_reply_excerpt: '',
      result_markdown: null,
      draft_changes: null,
      error: null,
    };
    await this._saveTask(record);

    // Enqueue task into FIFO waiting hall and pump up to maxConcurrentWorkers (default 2) tabs!
    this._waitQueue.push({ taskId, promptToSend });
    const initialQueuePos = this._getQueuePosition(taskId);
    this._pumpQueue();

    const waitSec = Math.min(MAX_STATUS_WAIT_SEC, Math.max(0, Number(args.wait_sec || 0)));
    if (waitSec > 0) {
      return this.getStatus({ task_id: taskId, wait_sec: waitSec });
    }

    const latestQueuePos = this._getQueuePosition(taskId);
    return {
      ok: true,
      task_id: taskId,
      mode: effectiveMode,
      web_mode: effectiveWebMode,
      requested_model: requestedModel,
      requested_thinking: requestedThinking || null,
      read_only: readOnly,
      status: record.status,
      queue_position: latestQueuePos,
      queued_ahead: Math.max(0, (latestQueuePos || initialQueuePos) - 1),
      isolation_mode: draft.isolation_mode,
      source_dir: draft.source_dir,
      working_dir: draft.working_dir,
      draft_branch: draft.draft_branch,
      ancestor_node_modules_bridged: draft.ancestor_node_modules_bridged,
      next_step: readOnly
        ? `Read-only audit dispatched (0 worktree overhead). Call gemini_status({ task_id: "${taskId}", wait_sec: 20 }) to read result_markdown.`
        : `Task dispatched in background. Call gemini_status({ task_id: "${taskId}", wait_sec: 20 }) to poll progress, then gemini_promote({ task_id: "${taskId}" }) to merge.`,
    };
  }

  _startWatchdog(taskId) {
    if (this.activeLoops.has(taskId)) return;
    const timer = setInterval(() => {
      void this._tickTask(taskId);
    }, this.pollIntervalMs);
    timer.unref?.();
    this.activeLoops.set(taskId, timer);
  }

  _stopWatchdog(taskId) {
    const timer = this.activeLoops.get(taskId);
    if (timer) {
      clearInterval(timer);
      this.activeLoops.delete(taskId);
    }
  }

  async _sendFollowupToWorker(record, promptText) {
    await this._humanizedPause();
    const res = await this.callExtension('send_in_tab', {
      tab_id: record.worker_tab_id,
      task_id: record.task_id,
      prompt: promptText,
    }, 20_000);
    record.baseline_turn_count = Number(res.baseline_turn_count ?? record.baseline_turn_count ?? 0);
    record.last_prompt_sent_at = Date.now();
    record.turns_count += 1;
    await this._saveTask(record);
  }

  _pumpQueue() {
    this._dispatchMutex = this._dispatchMutex.then(async () => {
      while (this._waitQueue.length > 0 && !this.stats.pool_paused) {
        if (this._countRunningSlots() >= this.maxConcurrentWorkers) {
          break;
        }
        const nextItem = this._waitQueue.shift();
        if (!nextItem) break;
        const record = await this._loadTask(nextItem.taskId);
        if (!record || record.status !== 'queued') {
          continue;
        }
        this._startingCount += 1;
        try {
          await this._humanizedPause();
          // Re-check in case task was discarded during humanized pause
          if (record.status !== 'queued') {
            continue;
          }
          const slotRes = await this.callExtension('allocate_and_send', {
            task_id: record.task_id,
            mode: record.mode,
            web_mode: record.web_mode,
            model: record.requested_model,
            thinking: record.requested_thinking || '',
            prompt: nextItem.promptToSend,
          }, 55_000);
          record.worker_tab_id = slotRes.tab_id;
          record.baseline_turn_count = Number(slotRes.baseline_turn_count || 0);
          record.mention_attached = Boolean(slotRes.mention_attached);
          record.actual_web_mode = slotRes.actual_web_mode || record.web_mode;
          record.actual_model = slotRes.actual_model || null;
          record.actual_thinking = slotRes.actual_thinking || null;
          record.status = 'running';
          record.turns_count = 1;
          record.last_prompt_sent_at = Date.now();
          await this._saveTask(record);
          this._startWatchdog(record.task_id);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          // If extension reports worker pool temporarily full, put task back at head of queue without penalty!
          if (/标签页池已满|worker pool.*full/i.test(errMsg)) {
            this._waitQueue.unshift(nextItem);
            break;
          }
          await this.callExtension('release_task_tabs', { task_id: record.task_id }, 5_000).catch(() => {});
          record.status = 'failed';
          record.error = errMsg;
          record.completed_at = this.nowFn().toISOString();
          await this._saveTask(record);
          await this._registerOutcome(false, 0, 0, record.error);
        } finally {
          this._startingCount = Math.max(0, this._startingCount - 1);
        }
      }
    }).catch(() => {});
  }

  async _releaseWorkerTab(record) {
    try {
      if (!record.worker_tab_id) return;
      const tabId = record.worker_tab_id;
      record.worker_tab_id = null;
      await this.callExtension('release_tab', {
        tab_id: tabId,
        task_id: record.task_id,
      }, 8000).catch(() => {});
    } finally {
      this._pumpQueue();
    }
  }

  async _tickTask(taskId) {
    if (this._tickBusy?.has(taskId)) return;
    this._tickBusy ??= new Set();
    this._tickBusy.add(taskId);

    try {
      const record = await this._loadTask(taskId);
      if (!record || record.status !== 'running') {
        this._stopWatchdog(taskId);
        return;
      }

      const now = Date.now();
      if (now - record.created_at_ms > record.timeout_ms) {
        record.status = 'timed_out';
        record.error = `Task exceeded wall-clock timeout (${Math.round(record.timeout_ms / 60000)} min)`;
        record.completed_at = this.nowFn().toISOString();
        record.draft_changes = record.read_only ? null : await inspectDraftChanges(record.draft);
        await this._saveTask(record);
        this._stopWatchdog(taskId);
        await this._releaseWorkerTab(record);
        await this._registerOutcome(false, 0, 0, record.error);
        return;
      }

      // Wait at least 3.2s after sending a prompt so Gemini has time to enter generating state
      if (now - record.last_prompt_sent_at < Math.min(3200, this.postToolQuietMs)) {
        return;
      }

      // Hard Lock #3: Check DSY :8766 in-flight tool interlock FIRST!
      if (record.mode === 'dongshouya' && !this._isMcpQuietForTask(taskId)) {
        return;
      }

      const dom = await this.callExtension('poll_worker', {
        tab_id: record.worker_tab_id,
        task_id: taskId,
      }, 12_000);

      if (dom.denied_forbidden_tool) {
        record.status = 'needs_attention';
        record.error = `后台打工标签页拦截到越权工具请求（${dom.denied_forbidden_tool}），已自动点击拒绝并中止以保护前台桌面。`;
        record.completed_at = this.nowFn().toISOString();
        record.draft_changes = record.read_only ? null : await inspectDraftChanges(record.draft);
        await this._saveTask(record);
        this._stopWatchdog(taskId);
        await this._releaseWorkerTab(record);
        return;
      }

      if (dom.has_unhandled_confirm_card) {
        record.unhandled_card_since_ms = record.unhandled_card_since_ms || now;
        if (now - record.unhandled_card_since_ms >= 180_000) {
          record.status = 'needs_attention';
          record.error = '后台标签页出现非代码类未知权限确认框满 3 分钟未放行，已安全退回人工检查（NEEDS_ATTENTION）。';
          record.completed_at = this.nowFn().toISOString();
          await this._saveTask(record);
          this._stopWatchdog(taskId);
          await this._releaseWorkerTab(record);
        }
        return;
      }
      record.unhandled_card_since_ms = 0;
      record.last_poll_error = null;
      const latestReply = String(dom.latest_reply || '').trim();
      const turnCount = Number(dom.turn_count || 0);
      const thoughtsLen = Number(dom.thoughts_len || 0);
      record.last_poll_state = {
        at: new Date(now).toISOString(),
        generating: Boolean(dom.generating),
        turn_count: turnCount,
        baseline_turn_count: Number(record.baseline_turn_count || 0),
        thoughts_len: thoughtsLen,
        reply_len: latestReply.length,
      };

      const hasImmediateSentinel = DONE_SENTINEL_TAIL_RE.test(latestReply);
      const fp = `${turnCount}:${thoughtsLen}:${latestReply.length}:${latestReply.slice(-48)}`;

      if (dom.generating) {
        // Safety valve: if ===DOCK_DONE=== is already present and text has not changed for 2 ticks, spinner is stale
        if (hasImmediateSentinel && turnCount > Number(record.baseline_turn_count || 0)) {
          if (record._gen_done_fp === fp) {
            record._gen_done_ticks = Number(record._gen_done_ticks || 1) + 1;
          } else {
            record._gen_done_fp = fp;
            record._gen_done_ticks = 1;
          }
          if (record._gen_done_ticks < 2) {
            await this._saveTask(record);
            return;
          }
        } else {
          record._gen_done_fp = null;
          record._gen_done_ticks = 0;
          record._idle_fingerprint = null;
          record._idle_stable_ticks = 0;
          await this._saveTask(record);
          return;
        }
      }
      record._gen_done_fp = null;
      record._gen_done_ticks = 0;

      // Double-check MCP quiet barrier again after DOM reports idle
      if (record.mode === 'dongshouya' && !this._isMcpQuietForTask(taskId)) {
        return;
      }

      if (turnCount <= Number(record.baseline_turn_count || 0) || !latestReply) {
        await this._saveTask(record);
        return;
      }

      // Stream-stability barrier: if explicit completion sentinel is not present yet,
      // require 2 consecutive identical idle snapshots (thoughts_len + reply_len) so Thinking->Answer transitions
      // or brief stop-button re-renders NEVER trigger premature auto-continue mid-stream!
      let hasDsyResultDone = false;
      if (!record.read_only && record.mode === 'dongshouya' && record.result_rel_path) {
        const resTxt = await readFile(join(record.draft.working_dir, record.result_rel_path), 'utf8').catch(() => '');
        hasDsyResultDone = DONE_SENTINEL_TAIL_RE.test(resTxt.trim());
      }
      if (!hasImmediateSentinel && !hasDsyResultDone) {
        if (record._idle_fingerprint !== fp) {
          record._idle_fingerprint = fp;
          record._idle_stable_ticks = 1;
          record.last_reply_excerpt = latestReply.slice(0, 600);
          await this._saveTask(record);
          return;
        }
        record._idle_stable_ticks = Number(record._idle_stable_ticks || 1) + 1;
        const requiredStableTicks = record.web_mode === 'task' ? 4 : 2;
        if (record._idle_stable_ticks < requiredStableTicks) {
          await this._saveTask(record);
          return;
        }
      }
      record._idle_fingerprint = null;
      record._idle_stable_ticks = 0;
      record.last_reply_excerpt = latestReply.slice(0, 600);

      if (record.read_only) {
        await this._evaluateReadOnlyCompletion(record, latestReply);
      } else if (record.mode === 'dongshouya') {
        await this._evaluateDongshouyaCompletion(record);
      } else {
        await this._evaluateLocalRelayCompletion(record, latestReply);
      }
    } catch (err) {
      // Record transient extension poll hiccup for observability; next interval will retry up to wall-clock timeout
      const rec = this.tasks.get(taskId);
      if (rec && rec.status === 'running') {
        rec.last_poll_error = err instanceof Error ? err.message : String(err);
        await this._saveTask(rec).catch(() => {});
      }
    } finally {
      this._tickBusy.delete(taskId);
    }
  }

  async _evaluateReadOnlyCompletion(record, latestReply) {
    const trimmed = String(latestReply || '').trim();
    const hasDone = DONE_SENTINEL_TAIL_RE.test(trimmed);

    if (!hasDone) {
      if (
        record.mode === 'dongshouya' &&
        !record.mention_attached &&
        /(?:未挂载|没有挂载|未连接|无法调用|没有接入)[^\n]{0,20}(?:动手鸭|dongshouya|dsy_request)/i.test(trimmed)
      ) {
        record.status = 'needs_attention';
        record.error = `当前 Chrome 登录的 Google 账号尚未在 Gemini 网页绑定【动手鸭】MCP 连接器（未弹出 @动手鸭 菜单）。请在该谷歌账号连接动手鸭（${DONGSHOUYA_PORTAL_URL}），或改用 --mode local_relay 免费挡运行。`;
        record.completed_at = this.nowFn().toISOString();
        await this._saveTask(record);
        this._stopWatchdog(record.task_id);
        await this._releaseWorkerTab(record);
        return;
      }
      if (record.continue_count < MAX_CONTINUE_COUNT) {
        record.continue_count += 1;
        await this._sendFollowupToWorker(
          record,
          `尚未检测到报告末尾的 \`===DOCK_DONE===\` 完工标记。请继续输出完整 Markdown 分析报告，并在最后一行单独写 \`===DOCK_DONE===\`（第 ${record.continue_count}/${MAX_CONTINUE_COUNT} 次自动续催）。`,
        );
        return;
      }
      if (trimmed.length < 40) {
        record.status = 'failed';
        record.error = '只读审查回复为空或未输出有效报告内容';
        record.completed_at = this.nowFn().toISOString();
        await this._saveTask(record);
        this._stopWatchdog(record.task_id);
        await this._releaseWorkerTab(record);
        await this._registerOutcome(false, 0, 0, record.error);
        return;
      }
    }

    const cleanReport = stripTrailingDone(trimmed);
    record.status = hasDone ? 'completed' : 'completed_with_warnings';
    record.completed_at = this.nowFn().toISOString();
    record.result_markdown = cleanReport;
    record.draft_changes = { changed_file_count: 0, changed_files: [], isolation_mode: 'read_only_no_worktree' };
    await this._saveTask(record);
    this._stopWatchdog(record.task_id);
    await this._releaseWorkerTab(record);
    await this._registerOutcome(true, Math.max(3, record.turns_count * 2), 0);
  }

  async _evaluateDongshouyaCompletion(record) {
    const resultAbs = join(record.draft.working_dir, record.result_rel_path);
    const resultMd = await readFile(resultAbs, 'utf8').catch(() => '');
    const qa = await checkResultMarkdownQuality({
      workingDir: record.draft.working_dir,
      resultMd,
      expectedFiles: record.expected_files,
      requireTestEvidence: Boolean(record.verify_cmd),
    });

    if (!qa.has_done) {
      if (
        !record.mention_attached &&
        /(?:未挂载|没有挂载|未连接|无法调用|没有接入)[^\n]{0,20}(?:动手鸭|dongshouya|dsy_request)/i.test(record.last_reply_excerpt || '')
      ) {
        record.status = 'needs_attention';
        record.error = `当前 Chrome 登录的 Google 账号尚未在 Gemini 网页绑定【动手鸭】MCP 连接器（未弹出 @动手鸭 菜单）。请在该谷歌账号连接动手鸭（${DONGSHOUYA_PORTAL_URL}），或改用 --mode local_relay 免费挡运行。`;
        record.completed_at = this.nowFn().toISOString();
        await this._saveTask(record);
        this._stopWatchdog(record.task_id);
        await this._releaseWorkerTab(record);
        return;
      }
      if (record.continue_count < MAX_CONTINUE_COUNT) {
        record.continue_count += 1;
        await this._sendFollowupToWorker(
          record,
          `系统检测到你已停止输出，但 \`${resultAbs}\` 尚未写入或末行缺少大写 \`DONE\`。请不要停在半路询问，继续在草稿目录 \`${record.draft.working_dir}\` 内完成剩余修改与验证，并将完整交卷单（末行写 DONE）写入 \`${resultAbs}\`（第 ${record.continue_count}/${MAX_CONTINUE_COUNT} 次自动续催）。`,
        );
        return;
      }
      record.status = 'failed';
      record.error = `自动续催 ${MAX_CONTINUE_COUNT} 次后仍未产出带 DONE 的 result.md`;
      record.completed_at = this.nowFn().toISOString();
      record.draft_changes = await inspectDraftChanges(record.draft);
      await this._saveTask(record);
      this._stopWatchdog(record.task_id);
      await this._releaseWorkerTab(record);
      await this._registerOutcome(false, 0, 0, record.error);
      return;
    }

    if (!qa.ok && record.quality_retry_count < 1) {
      record.quality_retry_count += 1;
      await writeFile(resultAbs, stripTrailingDone(resultMd), 'utf8').catch(() => {});
      await this._sendFollowupToWorker(
        record,
        `交卷机检未通过，缺漏项如下：\n- ${qa.issues.join('\n- ')}\n请补齐上述文件或验证记录，重新更新 \`${resultAbs}\` 并在末行写上 \`DONE\`。`,
      );
      return;
    }

    // Optional deterministic local verify_cmd double-check by supervisor
    if (record.verify_cmd) {
      const verifyOut = await runCommandInDraft({ draftRecord: record.draft, command: record.verify_cmd });
      if (!verifyOut.ok && record.test_fix_count < MAX_TEST_FIX_ROUNDS) {
        record.test_fix_count += 1;
        await writeFile(resultAbs, stripTrailingDone(resultMd), 'utf8').catch(() => {});
        await this._sendFollowupToWorker(
          record,
          `本机监工复跑验证命令 \`${record.verify_cmd}\` 未通过（exit ${verifyOut.exit_code}）：\n\`\`\`\n${(verifyOut.stderr || verifyOut.stdout).slice(0, 3000)}\n\`\`\`\n请在草稿目录内修复后重新跑绿，并再次在 \`${resultAbs}\` 末行写 \`DONE\`。`,
        );
        return;
      }
    }

    const changes = await inspectDraftChanges(record.draft);
    record.status = qa.ok ? 'completed' : 'completed_with_warnings';
    record.completed_at = this.nowFn().toISOString();
    record.result_markdown = resultMd;
    record.draft_changes = changes;
    await this._saveTask(record);
    this._stopWatchdog(record.task_id);
    await this._releaseWorkerTab(record);
    await this._registerOutcome(true, record.turns_count * 3, changes.changed_file_count || 1);
  }

  async _evaluateLocalRelayCompletion(record, latestReply) {
    const patchRes = await extractAndApplyPatches({
      workDir: record.draft.working_dir,
      replyText: latestReply,
    });

    if (!patchRes.has_done_sentinel && patchRes.applied_count === 0) {
      if (record.continue_count < MAX_CONTINUE_COUNT) {
        record.continue_count += 1;
        await this._sendFollowupToWorker(
          record,
          `尚未检测到 \`===FILE: ...===\` / \`===PATCH: ...===\` 代码块或末尾 \`===DOCK_DONE===\` 完工暗号。请直接输出完整修改代码块并在最后一行写 \`===DOCK_DONE===\`（第 ${record.continue_count}/${MAX_CONTINUE_COUNT} 次自动续催）。`,
        );
        return;
      }
      record.status = 'failed';
      record.error = '网页回复未包含可解析代码块或 ===DOCK_DONE=== 完工标记';
      record.completed_at = this.nowFn().toISOString();
      await this._saveTask(record);
      this._stopWatchdog(record.task_id);
      await this._releaseWorkerTab(record);
      await this._registerOutcome(false, 0, 0, record.error);
      return;
    }

    if (!patchRes.ok && record.quality_retry_count < 1) {
      record.quality_retry_count += 1;
      await this._sendFollowupToWorker(
        record,
        `部分补丁未能匹配原文件：\n- ${patchRes.errors.join('\n- ')}\n请改用 \`===FILE: 相对路径=== ... ===END_FILE===\` 输出对应文件的完整内容，并在末尾写 \`===DOCK_DONE===\`。`,
      );
      return;
    }

    let verifySummary = '未指定本地测试命令（补丁已落盘）';
    if (record.verify_cmd) {
      const verifyOut = await runCommandInDraft({ draftRecord: record.draft, command: record.verify_cmd });
      if (!verifyOut.ok) {
        if (record.test_fix_count < MAX_TEST_FIX_ROUNDS) {
          record.test_fix_count += 1;
          await this._sendFollowupToWorker(
            record,
            `本机管家已将你的代码块写入草稿目录，但执行验证命令 \`${record.verify_cmd}\` 报错（exit ${verifyOut.exit_code}）：\n\`\`\`\n${(verifyOut.stderr || verifyOut.stdout).slice(0, 3500)}\n\`\`\`\n请输出修复后的 \`===FILE: ...===\` 代码块并在末尾写 \`===DOCK_DONE===\`（第 ${record.test_fix_count}/${MAX_TEST_FIX_ROUNDS} 次自动修错）。`,
          );
          return;
        }
        record.status = 'failed';
        record.error = `本地验证命令未通过（exit ${verifyOut.exit_code}）：${(verifyOut.stderr || verifyOut.stdout).slice(0, 400)}`;
        record.completed_at = this.nowFn().toISOString();
        record.draft_changes = await inspectDraftChanges(record.draft);
        await this._saveTask(record);
        this._stopWatchdog(record.task_id);
        await this._releaseWorkerTab(record);
        await this._registerOutcome(false, 0, 0, record.error);
        return;
      }
      verifySummary = `通过（\`${record.verify_cmd}\` -> exit 0）\n${verifyOut.stdout.slice(0, 800)}`;
    }

    const changes = await inspectDraftChanges(record.draft);
    const md = [
      `状态: ok`,
      `## 结果`,
      `已在隔离草稿目录自动应用 ${patchRes.applied_count} 处代码文件更新。`,
      `## 改动`,
      ...(patchRes.applied.map(a => `- \`${a.path}\` (${a.op}, ${a.bytes} B)`)),
      `## 验证`,
      verifySummary,
      `## 未完成`,
      `无`,
      `DONE`,
    ].join('\n');

    await writeFile(join(record.draft.working_dir, record.result_rel_path), md, 'utf8');
    record.status = 'completed';
    record.completed_at = this.nowFn().toISOString();
    record.result_markdown = md;
    record.draft_changes = changes;
    await this._saveTask(record);
    this._stopWatchdog(record.task_id);
    await this._releaseWorkerTab(record);
    await this._registerOutcome(true, Math.max(3, record.turns_count * 2), changes.changed_file_count || patchRes.applied_count);
  }

  async getStatus({ task_id, wait_sec = 0, all = false } = {}) {
    if (all || !task_id) {
      return { ok: true, ...this.getPublicOverview() };
    }
    const cappedWaitMs = Math.min(MAX_STATUS_WAIT_SEC, Math.max(0, Number(wait_sec || 0))) * 1000;
    const deadline = Date.now() + cappedWaitMs;

    while (true) {
      const rec = await this._loadTask(task_id);
      if (!rec) {
        return { ok: false, code: 'TASK_NOT_FOUND', error: `Task not found: ${task_id}` };
      }
      const terminal = [
        'completed',
        'completed_with_warnings',
        'failed',
        'timed_out',
        'needs_attention',
        'interrupted',
        'promoted',
        'discarded',
      ].includes(rec.status);
      if (terminal || Date.now() >= deadline) {
        const liveDiff = (!terminal && rec.draft && !rec.read_only)
          ? await inspectDraftChanges(rec.draft).catch(() => null)
          : rec.draft_changes;
        return {
          ok: true,
          task_id: rec.task_id,
          title: rec.title,
          mode: rec.mode,
          web_mode: rec.actual_web_mode || rec.web_mode || 'task',
          requested_model: rec.requested_model || 'carbon',
          actual_model: rec.actual_model || null,
          actual_thinking: rec.actual_thinking || null,
          read_only: Boolean(rec.read_only),
          status: rec.status,
          queue_position: rec.status === 'queued' ? this._getQueuePosition(rec.task_id) : 0,
          queued_ahead: rec.status === 'queued' ? Math.max(0, this._getQueuePosition(rec.task_id) - 1) : 0,
          continue_count: rec.continue_count,
          test_fix_count: rec.test_fix_count,
          working_dir: rec.draft?.working_dir,
          source_dir: rec.draft?.source_dir,
          draft_branch: rec.draft?.draft_branch,
          draft_changes: liveDiff,
          result_markdown: rec.result_markdown,
          last_reply_excerpt: rec.last_reply_excerpt,
          error: rec.error,
        };
      }
      await new Promise(r => setTimeout(r, 800));
    }
  }

  async followup({ task_id, text, verify_cmd, wait_sec = 0 } = {}) {
    const rec = await this._loadTask(task_id);
    if (!rec) throw Object.assign(new Error(`Task not found: ${task_id}`), { code: 'TASK_NOT_FOUND' });
    if (['promoted', 'discarded'].includes(rec.status)) {
      throw Object.assign(new Error(`Draft ${task_id} is already ${rec.status}`), { code: 'DRAFT_ALREADY_CLOSED' });
    }
    const cleanText = verifyTaskSafety(text);
    if (!rec.read_only && verify_cmd !== undefined) {
      rec.verify_cmd = verifyDraftCommandSafety(verify_cmd);
    }

    if (!rec.read_only && rec.mode === 'dongshouya' && rec.result_rel_path) {
      const resAbs = join(rec.draft.working_dir, rec.result_rel_path);
      const oldMd = await readFile(resAbs, 'utf8').catch(() => '');
      if (oldMd) await writeFile(resAbs, stripTrailingDone(oldMd), 'utf8').catch(() => {});
    }

    rec.status = 'running';
    rec.error = null;
    rec.completed_at = null;
    rec.continue_count = 0;

    const followupPrompt = rec.read_only
      ? `【同会话只读审查追问】\n${cleanText}\n请输出补充分析报告，并在最后一行单独写 ===DOCK_DONE===。`
      : `【同草稿追问指令｜仍在隔离目录 ${rec.draft.working_dir} 内执行】\n${cleanText}\n完成后请照常输出修改与完工标记（DONE / ===DOCK_DONE===）。`;

    const slotRes = await this.callExtension('allocate_and_send', {
      task_id: rec.task_id,
      tab_id: rec.worker_tab_id,
      mode: rec.mode,
      prompt: followupPrompt,
    }, 40_000);
    rec.worker_tab_id = slotRes.tab_id;
    rec.baseline_turn_count = Number(slotRes.baseline_turn_count || 0);
    rec.last_prompt_sent_at = Date.now();
    await this._saveTask(rec);
    this._startWatchdog(rec.task_id);

    if (Number(wait_sec) > 0) {
      return this.getStatus({ task_id: rec.task_id, wait_sec });
    }
    return { ok: true, task_id: rec.task_id, status: 'running', working_dir: rec.draft.working_dir };
  }

  async promote({ task_id } = {}) {
    const rec = await this._loadTask(task_id);
    if (!rec) throw Object.assign(new Error(`Task not found: ${task_id}`), { code: 'TASK_NOT_FOUND' });
    if (rec.read_only) {
      throw Object.assign(
        new Error('Read-only audit task has no draft worktree to promote; read result_markdown directly from gemini_status.'),
        { code: 'READ_ONLY_TASK_NO_PROMOTE' },
      );
    }
    this._stopWatchdog(task_id);
    const out = await promoteDraft(rec.draft);
    rec.status = 'promoted';
    rec.promoted_at = this.nowFn().toISOString();
    rec.promoted_commit = out.promoted_commit;
    await this._saveTask(rec);
    return { ...out, task_id };
  }

  async discard({ task_id } = {}) {
    const rec = await this._loadTask(task_id);
    if (!rec) throw Object.assign(new Error(`Task not found: ${task_id}`), { code: 'TASK_NOT_FOUND' });
    this._waitQueue = this._waitQueue.filter(item => item.taskId !== task_id);
    this._stopWatchdog(task_id);
    await this._releaseWorkerTab(rec);
    const out = await discardDraft(rec.draft);
    rec.status = 'discarded';
    rec.discarded_at = this.nowFn().toISOString();
    await this._saveTask(rec);
    return out;
  }

  async prune({ dir = null, max_age_hours = 24 } = {}) {
    const protectedDraftRoots = new Set();
    const knownSourceDirs = new Set();
    if (dir) knownSourceDirs.add(resolve(String(dir)));

    for (const rec of this.tasks.values()) {
      if (rec.draft?.source_dir) knownSourceDirs.add(rec.draft.source_dir);
      if ((rec.status === 'running' || rec.status === 'queued') && rec.draft?.draft_root) {
        protectedDraftRoots.add(rec.draft.draft_root);
      }
    }

    const targets = knownSourceDirs.size > 0 ? [...knownSourceDirs] : [null];
    const seenDraftRoots = new Set();
    const pruned = [];

    for (const tDir of targets) {
      const res = await pruneStaleSandboxes({
        stateDir: this.stateDir,
        targetDir: tDir,
        maxAgeHours: Number(max_age_hours ?? 24),
        protectedDraftRoots,
      });
      for (const item of res.pruned) {
        const key = item.draft_root.toLowerCase();
        if (!seenDraftRoots.has(key)) {
          seenDraftRoots.add(key);
          pruned.push(item);
        }
      }
    }

    for (const item of pruned) {
      const rec = this.tasks.get(item.task_id);
      if (rec && !['promoted', 'discarded'].includes(rec.status)) {
        rec.status = 'discarded';
        rec.discarded_at = this.nowFn().toISOString();
        await this._saveTask(rec).catch(() => {});
      }
    }

    return {
      ok: true,
      pruned_count: pruned.length,
      pruned,
    };
  }
}
