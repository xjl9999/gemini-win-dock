import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function createSampleGitProject(baseDir) {
  const repoDir = join(baseDir, 'demo-app');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'node_modules', 'fake-pkg'), { recursive: true });
  await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'demo-app', type: 'module' }), 'utf8');
  await writeFile(join(repoDir, 'node_modules', 'fake-pkg', 'package.json'), JSON.stringify({ name: 'fake-pkg', type: 'module', main: 'index.mjs' }), 'utf8');
  await writeFile(join(repoDir, 'node_modules', 'fake-pkg', 'index.mjs'), 'export const MAGIC_MULT = 10;\n', 'utf8');
  await writeFile(join(repoDir, 'src', 'math.mjs'), 'import { MAGIC_MULT } from "fake-pkg";\nexport function scale(n) { return n * MAGIC_MULT; }\n', 'utf8');
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8');

  const git = (args) => execFileAsync('git', args, { cwd: repoDir, windowsHide: true });
  await git(['init']);
  await git(['config', 'user.email', 'test@example.com']);
  await git(['config', 'user.name', 'Dock Tester']);
  await git(['add', '-A']);
  await git(['commit', '-m', 'initial']);
  return repoDir;
}
