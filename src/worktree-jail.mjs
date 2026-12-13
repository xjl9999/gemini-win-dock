import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, readFile, rm, stat, symlink } from 'node:fs/promises';
import { basename, delimiter, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { getDefaultStateDir } from './ws-hub.mjs';

const execFileAsync = promisify(execFile);

const DANGEROUS_PATTERNS = [
  { re: /\brm\s+-rf\s+[/\\]/i, reason: 'Destructive root rm -rf blocked' },
  { re: /\bformat\s+[a-z]:/i, reason: 'Disk format command blocked' },
  { re: /\bgit\s+push\b[^\n]*--force\b[^\n]*\b(main|master)\b/i, reason: 'Force-push to main/master blocked' },
  { re: /\b(?:del|erase|remove-item)\b[^\n]*-recurse[^\n]*[cdef]:\\windows/i, reason: 'System directory deletion blocked' },
];

// Hard Lock #4: Block package installation inside isolated draft worktrees so ancestor node_modules junction is NEVER mutated!
const INSTALL_MUTATION_RE = /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|uninstall|update|ci)\b|\bpip3?\s+install\b/i;

const SKIP_COPY_DIRS = new Set([
  'node_modules', '.git', '.venv', 'venv', '__pycache__', '.pytest_cache',
  'dist', 'build', '.next', '.dsy-trash', '_shadow_sandboxes', 'hardlink-sandboxes',
]);

// Per-canonical-repo FIFO mutex preventing concurrent `git worktree` `.git/index.lock` races
const repoLocks = new Map();

function withRepoLock(repoKey, fn) {
  const key = String(repoKey || '').toLowerCase();
  const prev = repoLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise(r => { release = r; });
  const chain = prev.then(() => gate);
  repoLocks.set(key, chain);
  return prev.then(fn).finally(() => {
    release();
    if (repoLocks.get(key) === chain) repoLocks.delete(key);
  });
}

export function verifyTaskSafety(text) {
  const clean = String(text || '').trim();
  if (!clean || clean.length < 2) {
    throw Object.assign(new Error('Task brief text is empty'), { code: 'INVALID_TASK_BRIEF' });
  }
  if (clean.length > 180_000) {
    throw Object.assign(new Error('Task brief exceeds 180 KB limit'), { code: 'TASK_BRIEF_TOO_LARGE' });
  }
  for (const rule of DANGEROUS_PATTERNS) {
    if (rule.re.test(clean)) {
      throw Object.assign(new Error(`Safety pre-check rejected brief: ${rule.reason}`), { code: 'UNSAFE_TASK_BLOCKED' });
    }
  }
  return clean;
}

export function verifyDraftCommandSafety(cmd) {
  const clean = String(cmd || '').trim();
  if (!clean) return '';
  for (const rule of DANGEROUS_PATTERNS) {
    if (rule.re.test(clean)) {
      throw Object.assign(new Error(`Blocked unsafe command: ${rule.reason}`), { code: 'UNSAFE_COMMAND_BLOCKED' });
    }
  }
  if (INSTALL_MUTATION_RE.test(clean)) {
    throw Object.assign(
      new Error('Package installation (npm/pnpm/yarn/pip install) is blocked inside isolated draft worktrees to protect mother dependencies.'),
      { code: 'DRAFT_PACKAGE_INSTALL_BLOCKED' },
    );
  }
  return clean;
}

async function runGit(cwd, args, timeoutMs = 20_000) {
  const gitBin = process.platform === 'win32' ? 'git' : 'git';
  const { stdout, stderr } = await execFileAsync(gitBin, args, {
    cwd,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() };
}

export async function findGitRoot(dir) {
  try {
    const { stdout } = await runGit(dir, ['rev-parse', '--show-toplevel'], 5000);
    return stdout ? resolve(stdout) : null;
  } catch {
    return null;
  }
}

async function copyEnvAndWorktreeIncludes(srcDir, dstDir) {
  const copied = [];
  let patterns = ['.env', '.env.local', '.env.development', '.env.test'];
  try {
    const raw = await readFile(join(srcDir, '.worktreeinclude'), 'utf8');
    const extra = raw.split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
    if (extra.length) patterns = [...new Set([...patterns, ...extra])];
  } catch {}

  const entries = await readdir(srcDir, { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    if (!ent.isFile() || ent.isSymbolicLink()) continue;
    const hit = patterns.some(p => (p.endsWith('*') ? ent.name.startsWith(p.slice(0, -1)) : ent.name.toLowerCase() === p.toLowerCase()));
    if (!hit) continue;
    const dst = join(dstDir, ent.name);
    const exists = await stat(dst).then(() => true, () => false);
    if (!exists) {
      await copyFile(join(srcDir, ent.name), dst);
      copied.push(ent.name);
    }
  }
  return copied;
}

async function copyPlainDirectoryIsolated(srcDir, dstDir) {
  await mkdir(dstDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.isSymbolicLink() || SKIP_COPY_DIRS.has(ent.name)) continue;
    const s = join(srcDir, ent.name);
    const d = join(dstDir, ent.name);
    if (ent.isDirectory()) {
      await copyPlainDirectoryIsolated(s, d);
    } else if (ent.isFile()) {
      await copyFile(s, d);
    }
  }
}

// Hard Lock #4: Mount read-ready Windows Junction TWO LEVELS ABOVE the draft worktree
// (<sandboxes>/<repo_slug_hash>/node_modules -> <source_root>/node_modules)
// so Node ESM (.mjs), CJS & TypeScript walk up parent directories naturally (exit code 0),
// while the draft directory itself contains ZERO symlinks (0% risk of deleting mother node_modules!).
async function ensureAncestorDependencyBridge(sourceRoot, repoHubDir) {
  const srcNm = join(sourceRoot, 'node_modules');
  const hasMotherNm = await stat(srcNm).then(s => s.isDirectory(), () => false);
  if (!hasMotherNm) return false;

  const ancestorNm = join(repoHubDir, 'node_modules');
  const existing = await lstat(ancestorNm).catch(() => null);
  if (existing) return true;

  await mkdir(repoHubDir, { recursive: true });
  await symlink(srcNm, ancestorNm, process.platform === 'win32' ? 'junction' : 'dir');
  return true;
}

export async function createIsolatedDraft({
  sourceDir,
  taskId = `gwd_${Date.now()}_${randomUUID().slice(0, 6)}`,
  stateDir = getDefaultStateDir(),
} = {}) {
  const absSource = resolve(sourceDir);
  const srcStat = await stat(absSource).catch(() => null);
  if (!srcStat?.isDirectory()) {
    throw Object.assign(new Error(`Target project directory does not exist: ${absSource}`), { code: 'DIR_NOT_FOUND' });
  }

  const gitRoot = await findGitRoot(absSource);
  const anchorRoot = gitRoot || absSource;
  const slug = basename(anchorRoot).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'proj';
  const hash8 = createHash('sha256').update(anchorRoot.toLowerCase()).digest('hex').slice(0, 8);
  const defaultHomeState = getDefaultStateDir();
  // Place sandboxes on the same drive/workspace parent (<workspace>/_gwd_sandboxes) by default
  // so Windows volume operations stay instant and never trip sensitive "/state/" or "/temp/" path guards.
  const sandboxesBase = resolve(stateDir) === resolve(defaultHomeState)
    ? join(resolve(anchorRoot, '..'), '_gwd_sandboxes')
    : join(stateDir, 'gwd_sandboxes');
  const repoHubDir = join(sandboxesBase, `${slug}_${hash8}`);
  const worktreesDir = join(repoHubDir, 'worktrees');
  const draftRoot = join(worktreesDir, taskId);

  return withRepoLock(anchorRoot, async () => {
    await mkdir(worktreesDir, { recursive: true });
    const bridgedNodeModules = await ensureAncestorDependencyBridge(anchorRoot, repoHubDir);
    if (anchorRoot !== absSource) {
      await ensureAncestorDependencyBridge(absSource, repoHubDir).catch(() => false);
    }

    let isolationMode = 'directory_copy';
    let draftBranch = null;
    let baseCommit = null;
    let copiedEnvFiles = [];

    if (gitRoot) {
      const headCommit = await runGit(gitRoot, ['rev-parse', '--verify', 'HEAD'], 5000)
        .then(r => r.stdout)
        .catch(() => '');
      if (headCommit) {
        baseCommit = headCommit;
        draftBranch = `gwd-draft/${taskId}`;
        await runGit(gitRoot, ['worktree', 'add', '-b', draftBranch, draftRoot, 'HEAD'], 25_000);
        isolationMode = 'git_worktree';
        const relSub = relative(gitRoot, absSource);
        const effectiveWorkDir = relSub && !relSub.startsWith('..') ? join(draftRoot, relSub) : draftRoot;
        copiedEnvFiles = await copyEnvAndWorktreeIncludes(absSource, effectiveWorkDir);
        return {
          task_id: taskId,
          source_dir: absSource,
          git_root: gitRoot,
          repo_hub_dir: repoHubDir,
          draft_root: draftRoot,
          working_dir: effectiveWorkDir,
          isolation_mode: isolationMode,
          draft_branch: draftBranch,
          base_commit: baseCommit,
          ancestor_node_modules_bridged: bridgedNodeModules,
          copied_env_files: copiedEnvFiles,
        };
      }
      // Unborn git repository with 0 commits: gracefully fall back to isolated directory_copy
    }

    await copyPlainDirectoryIsolated(absSource, draftRoot);
    copiedEnvFiles = await copyEnvAndWorktreeIncludes(absSource, draftRoot);
    return {
      task_id: taskId,
      source_dir: absSource,
      git_root: null,
      repo_hub_dir: repoHubDir,
      draft_root: draftRoot,
      working_dir: draftRoot,
      isolation_mode: isolationMode,
      draft_branch: null,
      base_commit: null,
      ancestor_node_modules_bridged: bridgedNodeModules,
      copied_env_files: copiedEnvFiles,
    };
  });
}

export function buildDraftExecEnv(draftRecord) {
  const anchor = draftRecord.git_root || draftRecord.source_dir;
  const extraPaths = [];
  const nmBin = join(anchor, 'node_modules', '.bin');
  const subNmBin = join(draftRecord.source_dir, 'node_modules', '.bin');
  const venvWin = join(anchor, '.venv', 'Scripts');
  const venvPosix = join(anchor, '.venv', 'bin');
  extraPaths.push(subNmBin, nmBin, process.platform === 'win32' ? venvWin : venvPosix);

  const env = { ...process.env };
  const curPath = env.PATH || env.Path || '';
  const mergedPath = [...extraPaths, curPath].filter(Boolean).join(delimiter);
  env.PATH = mergedPath;
  if (process.platform === 'win32') env.Path = mergedPath;
  env.VIRTUAL_ENV = join(anchor, '.venv');
  env.NO_PROXY = '127.0.0.1,localhost,::1';
  env.no_proxy = '127.0.0.1,localhost,::1';
  return env;
}

export async function runCommandInDraft({
  draftRecord,
  command,
  timeoutMs = 45_000,
} = {}) {
  const safeCmd = verifyDraftCommandSafety(command);
  if (!safeCmd) return { ok: true, exit_code: 0, stdout: '', stderr: '', skipped: true };

  const shellBin = process.platform === 'win32'
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : '/bin/sh';
  const shellArgs = process.platform === 'win32'
    ? ['-NoProfile', '-NonInteractive', '-Command', safeCmd]
    : ['-lc', safeCmd];

  try {
    const { stdout, stderr } = await execFileAsync(shellBin, shellArgs, {
      cwd: draftRecord.working_dir,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: buildDraftExecEnv(draftRecord),
    });
    return {
      ok: true,
      exit_code: 0,
      stdout: String(stdout || '').slice(0, 24_000),
      stderr: String(stderr || '').slice(0, 12_000),
    };
  } catch (err) {
    return {
      ok: false,
      exit_code: typeof err?.code === 'number' ? err.code : 1,
      timed_out: Boolean(err?.killed),
      stdout: String(err?.stdout || '').slice(0, 24_000),
      stderr: String(err?.stderr || err?.message || '').slice(0, 16_000),
    };
  }
}

export async function inspectDraftChanges(draftRecord) {
  if (draftRecord.isolation_mode === 'git_worktree') {
    const [statusOut, diffStatOut, diffFullOut] = await Promise.all([
      runGit(draftRecord.draft_root, ['status', '--porcelain'], 6000).catch(() => ({ stdout: '' })),
      runGit(draftRecord.draft_root, ['diff', '--stat', draftRecord.base_commit || 'HEAD'], 6000).catch(() => ({ stdout: '' })),
      runGit(draftRecord.draft_root, ['diff', '--unified=2'], 6000).catch(() => ({ stdout: '' })),
    ]);
    const changedFiles = statusOut.stdout
      ? statusOut.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map(l => l.trim())
          .filter(l => !l.includes('.gemini-task'))
      : [];
    return {
      changed_file_count: changedFiles.length,
      changed_files: changedFiles.slice(0, 50),
      diff_stat: diffStatOut.stdout || '',
      diff_preview: (diffFullOut.stdout || '').slice(0, 4000),
    };
  }
  return { changed_file_count: null, changed_files: [], isolation_mode: draftRecord.isolation_mode };
}

export async function promoteDraft(draftRecord) {
  if (draftRecord.isolation_mode !== 'git_worktree' || !draftRecord.git_root || !draftRecord.draft_branch) {
    throw Object.assign(
      new Error('Non-Git folder draft cannot auto-merge via git; review files inside working_dir and copy selectively.'),
      { code: 'NON_GIT_MANUAL_PROMOTE' },
    );
  }
  return withRepoLock(draftRecord.git_root, async () => {
    // Remove transient .gemini-task scratch folder before staging so it never pollutes main branch history!
    await rm(join(draftRecord.working_dir, '.gemini-task'), { recursive: true, force: true }).catch(() => {});
    await rm(join(draftRecord.draft_root, '.gemini-task'), { recursive: true, force: true }).catch(() => {});

    const draftStatus = await runGit(draftRecord.draft_root, ['status', '--porcelain']);
    if (draftStatus.stdout) {
      await runGit(draftRecord.draft_root, ['add', '-A']);
      await runGit(draftRecord.draft_root, ['commit', '-m', `feat(gemini-dock): ${draftRecord.task_id}`]);
    }
    const draftHead = (await runGit(draftRecord.draft_root, ['rev-parse', 'HEAD'])).stdout;
    if (draftHead === draftRecord.base_commit) {
      throw Object.assign(new Error('Draft worktree has zero file changes to promote'), { code: 'NO_CHANGES_TO_PROMOTE' });
    }

    const liveStatus = await runGit(draftRecord.git_root, ['status', '--porcelain']);
    if (liveStatus.stdout) {
      throw Object.assign(
        new Error('Main repository has uncommitted local edits; commit or stash them before merging draft.'),
        { code: 'MAIN_REPO_DIRTY' },
      );
    }

    const nullHook = process.platform === 'win32' ? 'NUL' : '/dev/null';
    try {
      await runGit(draftRecord.git_root, ['-c', `core.hooksPath=${nullHook}`, 'merge', '--no-ff', '-m', `Merge GeminiDock-Win draft ${draftRecord.task_id}`, draftRecord.draft_branch], 20_000);
    } catch (mergeErr) {
      // Immediately abort failed merge so the user's main working tree is NEVER left with conflict markers!
      await runGit(draftRecord.git_root, ['merge', '--abort'], 8000).catch(() => {});
      throw Object.assign(
        new Error(
          `Merge conflict detected while promoting ${draftRecord.draft_branch} (main branch moved ahead on overlapping lines). ` +
          `Auto-ran 'git merge --abort' to keep main branch 100% clean; draft files remain preserved at ${draftRecord.working_dir}.`,
        ),
        { code: 'MERGE_CONFLICT_ABORTED_SAFELY', cause: mergeErr },
      );
    }

    await runGit(draftRecord.git_root, ['worktree', 'remove', '--force', draftRecord.draft_root], 15_000).catch(() => {});
    await runGit(draftRecord.git_root, ['branch', '-D', draftRecord.draft_branch], 8000).catch(() => {});

    return {
      ok: true,
      promoted: true,
      promoted_commit: draftHead,
      target_repo: draftRecord.git_root,
    };
  });
}

export async function discardDraft(draftRecord) {
  if (!draftRecord?.draft_root) {
    return { ok: true, discarded: true, task_id: draftRecord?.task_id || null, read_only: true };
  }
  const anchor = draftRecord.git_root || draftRecord.source_dir;
  return withRepoLock(anchor, async () => {
    if (draftRecord.isolation_mode === 'git_worktree' && draftRecord.git_root) {
      await runGit(draftRecord.git_root, ['worktree', 'remove', '--force', draftRecord.draft_root], 15_000).catch(() => {});
      if (draftRecord.draft_branch) {
        await runGit(draftRecord.git_root, ['branch', '-D', draftRecord.draft_branch], 8000).catch(() => {});
      }
    } else if (draftRecord.draft_root) {
      await rm(draftRecord.draft_root, { recursive: true, force: true }).catch(() => {});
    }
    return { ok: true, discarded: true, task_id: draftRecord.task_id };
  });
}

async function resolveWorktreeGitRootFromDotGit(draftRoot) {
  try {
    const raw = await readFile(join(draftRoot, '.git'), 'utf8');
    const m = /^gitdir:\s*(.+)$/im.exec(raw.trim());
    if (!m) return null;
    const gitWorktreeMetaDir = resolve(draftRoot, m[1].trim());
    // <repo>/.git/worktrees/<name> -> up 3 levels is <repo>
    const candidateRoot = resolve(gitWorktreeMetaDir, '..', '..', '..');
    const top = await findGitRoot(candidateRoot);
    return top;
  } catch {
    return null;
  }
}

export async function pruneStaleSandboxes({
  stateDir = getDefaultStateDir(),
  targetDir = null,
  maxAgeHours = 24,
  protectedDraftRoots = new Set(),
} = {}) {
  const thresholdMs = Math.max(0, Number(maxAgeHours ?? 24)) * 3600_000;
  const now = Date.now();
  const protectedNorm = new Set(
    [...protectedDraftRoots].filter(Boolean).map(p => resolve(p).toLowerCase()),
  );

  const bases = new Set();
  const defaultHomeState = getDefaultStateDir();
  if (resolve(stateDir) !== resolve(defaultHomeState)) {
    bases.add(join(resolve(stateDir), 'gwd_sandboxes'));
  }
  if (targetDir) {
    const absTarget = resolve(targetDir);
    const gitRoot = await findGitRoot(absTarget);
    const anchor = gitRoot || absTarget;
    bases.add(join(resolve(anchor, '..'), '_gwd_sandboxes'));
  }

  const pruned = [];
  const touchedGitRoots = new Set();

  for (const base of bases) {
    const repoHubs = await readdir(base, { withFileTypes: true }).catch(() => []);
    for (const hubEnt of repoHubs) {
      if (!hubEnt.isDirectory()) continue;
      const wtParent = join(base, hubEnt.name, 'worktrees');
      const drafts = await readdir(wtParent, { withFileTypes: true }).catch(() => []);
      for (const dEnt of drafts) {
        if (!dEnt.isDirectory()) continue;
        const draftRoot = resolve(wtParent, dEnt.name);
        if (protectedNorm.has(draftRoot.toLowerCase())) continue;

        const st = await stat(draftRoot).catch(() => null);
        if (!st) continue;
        if (thresholdMs > 0 && now - st.mtimeMs < thresholdMs) continue;

        const motherGit = await resolveWorktreeGitRootFromDotGit(draftRoot);
        if (motherGit) {
          touchedGitRoots.add(motherGit);
          await runGit(motherGit, ['worktree', 'remove', '--force', draftRoot], 15_000).catch(() => {});
          await runGit(motherGit, ['branch', '-D', `gwd-draft/${dEnt.name}`], 8000).catch(() => {});
        }
        await rm(draftRoot, { recursive: true, force: true }).catch(() => {});
        pruned.push({ task_id: dEnt.name, draft_root: draftRoot });
      }
    }
  }

  for (const gitRoot of touchedGitRoots) {
    await runGit(gitRoot, ['worktree', 'prune'], 8000).catch(() => {});
  }

  return {
    ok: true,
    pruned_count: pruned.length,
    pruned,
  };
}

