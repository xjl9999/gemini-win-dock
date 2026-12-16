import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { extractAndApplyPatches, packContextFiles, resolveSafeInsideWorkDir } from '../src/patch-applier.mjs';
import {
  createIsolatedDraft,
  discardDraft,
  promoteDraft,
  pruneStaleSandboxes,
  runCommandInDraft,
  verifyDraftCommandSafety,
} from '../src/worktree-jail.mjs';

import { createSampleGitProject } from './helpers.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

test('1. Hard Lock #4: Ancestor node_modules bridge resolves ESM imports with 0 inner symlinks & safe promote/discard', async () => {
  const rootTmp = await mkdtemp(join(tmpdir(), 'gwd-wt-'));
  try {
    const repoDir = await createSampleGitProject(rootTmp);
    const stateDir = join(rootTmp, 'dock-data');

    const draft = await createIsolatedDraft({ sourceDir: repoDir, taskId: 'task_esm_1', stateDir });
    assert.equal(draft.isolation_mode, 'git_worktree');
    assert.equal(draft.ancestor_node_modules_bridged, true);

    const innerNmExists = await stat(join(draft.working_dir, 'node_modules')).then(() => true, () => false);
    assert.equal(innerNmExists, false, 'Draft directory must contain 0 inner node_modules symlinks');

    await writeFile(
      join(draft.working_dir, 'src', 'math.test.mjs'),
      'import assert from "node:assert/strict";\nimport { scale } from "./math.mjs";\nassert.equal(scale(7), 70);\nconsole.log("ESM_TEST_OK");\n',
      'utf8',
    );
    const runRes = await runCommandInDraft({ draftRecord: draft, command: 'node src/math.test.mjs' });
    assert.equal(runRes.ok, true, `Expected ESM test to pass, got: ${runRes.stderr}`);
    assert.match(runRes.stdout, /ESM_TEST_OK/);

    assert.throws(() => verifyDraftCommandSafety('npm install lodash'), { code: 'DRAFT_PACKAGE_INSTALL_BLOCKED' });

    const prom = await promoteDraft(draft);
    assert.equal(prom.promoted, true);
    const mergedTestExists = await stat(join(repoDir, 'src', 'math.test.mjs')).then(s => s.isFile(), () => false);
    assert.equal(mergedTestExists, true);

    const draft2 = await createIsolatedDraft({ sourceDir: repoDir, taskId: 'task_discard_2', stateDir });
    await discardDraft(draft2);
    const motherPkgIntact = await stat(join(repoDir, 'node_modules', 'fake-pkg', 'index.mjs')).then(s => s.isFile(), () => false);
    assert.equal(motherPkgIntact, true, 'Mother node_modules must remain 100% intact after discard');
  } finally {
    await rm(rootTmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('2. Funnel Hook & Patch Applier: Large-repo upgrade hint, Win32 device/ADS guard, inner-fence strip & empty file', async () => {
  const rootTmp = await mkdtemp(join(tmpdir(), 'gwd-patch-'));
  try {
    for (let i = 0; i < 12; i++) {
      await writeFile(join(rootTmp, `mod_${i}.mjs`), `export const v = ${i};\n`, 'utf8');
    }
    const overCap = await packContextFiles({ workDir: rootTmp, files: [], maxAutoFiles: 8 });
    assert.equal(overCap.ok, false);
    assert.equal(overCap.code, 'LARGE_REPO_NEEDS_FILES_OR_DSY');
    assert.match(overCap.upgrade_hint, /动手鸭/);

    // Win32 reserved device names, NTFS ADS colons, trailing dots, .env & .git must all be rejected
    for (const bad of ['CON', 'CON.js', 'src/nul.txt', 'com1/a.js', 'a.js:ads', 'src/foo.', '.env', '.env.production', '.git/config']) {
      assert.equal(resolveSafeInsideWorkDir(rootTmp, bad), null, `Expected unsafe path '${bad}' to be rejected`);
    }

    const reply = [
      '===FILE: ../evil.mjs===',
      'evil()',
      '===END_FILE===',
      '===FILE: CON.mjs===',
      'device()',
      '===END_FILE===',
      '===FILE: src/fenced.mjs===',
      '```javascript',
      'export const clean = 99;',
      '```',
      '===END_FILE===',
      '===FILE: src/empty.keep===',
      '===END_FILE===',
      '===PATCH: mod_0.mjs===',
      '===SEARCH',
      'export const v = 0;',
      '===',
      'export const v = 42;',
      '===REPLACE',
      '===END_PATCH===',
      '===DOCK_DONE===',
    ].join('\n');
    const applied = await extractAndApplyPatches({ workDir: rootTmp, replyText: reply });
    assert.equal(applied.applied_count, 3);
    assert.equal(applied.errors.length, 2);
    assert.equal(applied.has_done_sentinel, true);
    assert.equal((await readFile(join(rootTmp, 'mod_0.mjs'), 'utf8')).trim(), 'export const v = 42;');
    assert.equal((await readFile(join(rootTmp, 'src', 'fenced.mjs'), 'utf8')).trim(), 'export const clean = 99;');
    assert.equal(await readFile(join(rootTmp, 'src', 'empty.keep'), 'utf8'), '');
  } finally {
    await rm(rootTmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('3. Merge-Conflict Safe Abort, Unborn 0-Commit Git Fallback & Stale Sandbox Pruner', async () => {
  const rootTmp = await mkdtemp(join(tmpdir(), 'gwd-conflict-'));
  try {
    const repoDir = await createSampleGitProject(rootTmp);
    const stateDir = join(rootTmp, 'dock-data');

    // Create draft, then advance main branch on the exact same line to provoke a merge conflict
    const draft = await createIsolatedDraft({ sourceDir: repoDir, taskId: 'task_conflict_1', stateDir });
    await writeFile(join(draft.working_dir, 'src', 'math.mjs'), 'export function scale(n) { return n * 999; }\n', 'utf8');
    await writeFile(join(repoDir, 'src', 'math.mjs'), 'export function scale(n) { return n * 111; }\n', 'utf8');
    await execFileAsync('git', ['add', '-A'], { cwd: repoDir, windowsHide: true });
    await execFileAsync('git', ['commit', '-m', 'main diverged'], { cwd: repoDir, windowsHide: true });

    await assert.rejects(
      () => promoteDraft(draft),
      { code: 'MERGE_CONFLICT_ABORTED_SAFELY' },
    );

    // Verify main working tree is 100% clean (0 conflict markers, git status empty)
    const { stdout: mainPorcelain } = await execFileAsync('git', ['status', '--porcelain'], { cwd: repoDir, windowsHide: true });
    assert.equal(mainPorcelain.trim(), '', 'Main repo must be 100% clean after automatic git merge --abort');
    const mainMath = await readFile(join(repoDir, 'src', 'math.mjs'), 'utf8');
    assert.equal(mainMath.includes('<<<<<<<'), false);

    // Backdate the orphaned draft by 48 hours and verify pruneStaleSandboxes cleans it while protecting active ones
    const activeDraft = await createIsolatedDraft({ sourceDir: repoDir, taskId: 'task_active_keep', stateDir });
    const oldDate = new Date(Date.now() - 48 * 3600_000);
    await utimes(draft.draft_root, oldDate, oldDate);

    const pruneRes = await pruneStaleSandboxes({
      stateDir,
      targetDir: repoDir,
      maxAgeHours: 24,
      protectedDraftRoots: new Set([activeDraft.draft_root]),
    });
    assert.equal(pruneRes.pruned_count, 1);
    assert.equal(pruneRes.pruned[0].task_id, 'task_conflict_1');
    assert.equal(await stat(draft.draft_root).then(() => true, () => false), false);
    assert.equal(await stat(activeDraft.draft_root).then(() => true, () => false), true);
    await discardDraft(activeDraft);

    // Unborn git init repo with 0 commits must fall back gracefully to directory_copy
    const unbornDir = join(rootTmp, 'unborn-repo');
    await mkdir(unbornDir, { recursive: true });
    await writeFile(join(unbornDir, 'index.mjs'), 'export const unborn = true;\n', 'utf8');
    await execFileAsync('git', ['init'], { cwd: unbornDir, windowsHide: true });
    const unbornDraft = await createIsolatedDraft({ sourceDir: unbornDir, taskId: 'task_unborn_1', stateDir });
    assert.equal(unbornDraft.isolation_mode, 'directory_copy');
    await discardDraft(unbornDraft);
  } finally {
    await rm(rootTmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('4. Zero-Private-Data, Extension Icons, Least-Privilege Security (#07/#54) & Zero-Telemetry Audit', async () => {
  const manifest = JSON.parse(await readFile(join(REPO_ROOT, 'extension', 'manifest.json'), 'utf8'));
  assert.deepEqual(
    manifest.host_permissions,
    ['https://gemini.google.com/*', 'http://127.0.0.1/*'],
  );
  assert.equal(manifest.web_accessible_resources, undefined, 'dock-token.local must NOT be exposed to web pages (#07)');
  const hasStaticMainWorld = (manifest.content_scripts || []).some(cs => cs.world === 'MAIN');
  assert.equal(hasStaticMainWorld, false, 'MAIN-world keep-awake must only be injected dynamically into verified workerPool tabs (#54)');

  for (const sz of ['16', '48', '128']) {
    const iconRel = manifest.icons?.[sz];
    assert.ok(iconRel, `Missing icon ${sz} in manifest.json`);
    const buf = await readFile(join(REPO_ROOT, 'extension', iconRel));
    assert.equal(buf.subarray(0, 4).toString('hex'), '89504e47', `Icon ${iconRel} must be a valid PNG`);
  }

  const esc = s => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const COMMON_CODE_WORDS = new Set(['user', 'users', 'admin', 'root', 'node', 'code', 'test', 'host', 'main', 'work', 'task', 'chat', 'dock', 'spark', 'ace', 'dev', 'win', 'mac', 'runner']);
  const guardedToken = (raw) => {
    const clean = String(raw || '').trim();
    if (clean.length < 4 || COMMON_CODE_WORDS.has(clean.toLowerCase())) return '';
    return `(?<![A-Za-z0-9_-])${esc(clean)}(?![A-Za-z0-9_-])`;
  };
  const dynamicSignals = [
    guardedToken(userInfo().username),
    guardedToken(hostname()),
    '[A-Za-z]:\\\\Users\\\\[A-Za-z0-9_.-]+',
    '/Users/[A-Za-z0-9_.-]+/',
  ].filter(Boolean);
  const forbiddenPrivateRe = new RegExp(`(?:${dynamicSignals.join('|')})`, 'i');
  async function scanDir(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (['node_modules', '.git', '.dsy-trash'].includes(ent.name) || ent.name === 'dock-token.local') continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) await scanDir(p);
      else if (ent.isFile() && ent.name !== 'worktree.test.mjs' && !/\.(?:png|ico|gif|webp|jpg)$/i.test(ent.name)) {
        const txt = await readFile(p, 'utf8');
        assert.equal(forbiddenPrivateRe.test(txt), false, `Private identifier leaked in ${p}!`);
      }
    }
  }
  await scanDir(REPO_ROOT);
});
