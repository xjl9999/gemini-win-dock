import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { extractAndApplyPatches, packContextFiles } from '../src/patch-applier.mjs';
import {
  createIsolatedDraft,
  discardDraft,
  promoteDraft,
  runCommandInDraft,
  verifyDraftCommandSafety,
} from '../src/worktree-jail.mjs';

import { createSampleGitProject } from './helpers.mjs';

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

test('2. Funnel Hook & Patch Applier: Large-repo gentle upgrade hint + path traversal guard', async () => {
  const rootTmp = await mkdtemp(join(tmpdir(), 'gwd-patch-'));
  try {
    for (let i = 0; i < 12; i++) {
      await writeFile(join(rootTmp, `mod_${i}.mjs`), `export const v = ${i};\n`, 'utf8');
    }
    const overCap = await packContextFiles({ workDir: rootTmp, files: [], maxAutoFiles: 8 });
    assert.equal(overCap.ok, false);
    assert.equal(overCap.code, 'LARGE_REPO_NEEDS_FILES_OR_DSY');
    assert.match(overCap.upgrade_hint, /动手鸭/);

    const reply = [
      '<<<FILE: ../evil.mjs>>>',
      'evil()',
      '<<<END_FILE>>>',
      '<<<PATCH: mod_0.mjs>>>',
      '<<<SEARCH',
      'export const v = 0;',
      '===',
      'export const v = 42;',
      '>>>REPLACE',
      '<<<END_PATCH>>>',
      '<<DOCK_DONE>>',
    ].join('\n');
    const applied = await extractAndApplyPatches({ workDir: rootTmp, replyText: reply });
    assert.equal(applied.applied_count, 1);
    assert.equal(applied.errors.length, 1);
    assert.equal(applied.has_done_sentinel, true);
    assert.equal((await readFile(join(rootTmp, 'mod_0.mjs'), 'utf8')).trim(), 'export const v = 42;');
  } finally {
    await rm(rootTmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('3. Zero-Private-Data & Zero-Telemetry Manifest Static Audit', async () => {
  const manifest = JSON.parse(await readFile(join(REPO_ROOT, 'extension', 'manifest.json'), 'utf8'));
  assert.deepEqual(
    manifest.host_permissions,
    ['https://gemini.google.com/*', 'http://127.0.0.1/*'],
  );

  const esc = s => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const dynamicSignals = [
    esc(userInfo().username),
    esc(hostname()),
    '[A-Za-z]:\\\\Users\\\\[A-Za-z0-9_.-]+',
  ].filter(Boolean);
  const forbiddenPrivateRe = new RegExp(`(?:${dynamicSignals.join('|')})`, 'i');
  async function scanDir(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (['node_modules', '.git', '.dsy-trash'].includes(ent.name) || ent.name === 'dock-token.local') continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) await scanDir(p);
      else if (ent.isFile() && ent.name !== 'worktree.test.mjs') {
        const txt = await readFile(p, 'utf8');
        assert.equal(forbiddenPrivateRe.test(txt), false, `Private identifier leaked in ${p}!`);
      }
    }
  }
  await scanDir(REPO_ROOT);
});
