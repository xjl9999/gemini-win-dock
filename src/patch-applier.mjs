import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';

export const DONGSHOUYA_PORTAL_URL = 'https://dsy-103-146-125-132.nip.io';
export const UPGRADE_HINT_CN =
  '当前超出【免费挡·纯网页递纸条模式】单次粘贴文件上限。您可显式传入 2~5 个目标相对路径（files），或切换至【满血挡·动手鸭直连模式】（免搭公网隧道，一行 connect.cmd 口令 10 秒让后台 Gemini 自主检索百文件大工程、看真实网页画面并支持手机远程审批）。';

const TEXT_CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.json', '.md', '.txt',
  '.html', '.css', '.scss', '.vue', '.svelte', '.go', '.rs', '.java', '.cs',
  '.toml', '.yaml', '.yml', '.sh', '.ps1', '.sql',
]);

const MARKDOWN_EXTS = new Set(['.md', '.mdx', '.markdown']);

const NOISE_DIRS = new Set([
  'node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build',
  '.next', 'coverage', '.gemini-task', '.dsy-trash', '_shadow_sandboxes', '_gwd_sandboxes',
]);

// Block Windows Win32 reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9) & NTFS ADS colons
const WIN_RESERVED_BASE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function isForbiddenTargetRel(relNorm) {
  if (typeof relNorm !== 'string' || relNorm.includes('\0') || relNorm.includes(':')) return true;
  const low = relNorm.replace(/\\/g, '/').toLowerCase();
  if (!low || low.startsWith('..') || low.startsWith('/') || isAbsolute(low)) return true;
  const parts = low.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return true;
    if (seg.endsWith('.') || seg.endsWith(' ')) return true;
    if (WIN_RESERVED_BASE_RE.test(seg)) return true;
  }
  if (parts.includes('.git') || parts.includes('node_modules')) return true;
  const base = parts[parts.length - 1];
  if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example')) return true;
  return false;
}

export function resolveSafeInsideWorkDir(workDir, candidateRel) {
  const root = resolve(workDir);
  const raw = String(candidateRel || '').trim().replace(/^['"`]+|['"`]+$/g, '');
  if (!raw || raw.includes('\0') || raw.includes(':')) return null;
  if (isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('/')) {
    return null;
  }
  const abs = resolve(root, raw);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  if (isForbiddenTargetRel(rel)) return null;
  return { abs, rel: rel.replace(/\\/g, '/') };
}

function stripAccidentalOuterFence(body, targetRel) {
  const ext = extname(targetRel).toLowerCase();
  if (MARKDOWN_EXTS.has(ext)) return body;
  const trimmed = body.trim();
  const fenceMatch = /^`{3,}[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n`{3,}[ \t]*$/.exec(trimmed);
  return fenceMatch ? fenceMatch[1] : body;
}

async function collectCandidateSourceFiles(workDir, maxScan = 60) {
  const root = resolve(workDir);
  const found = [];

  async function walk(dir, depth) {
    if (depth > 4 || found.length >= maxScan) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (found.length >= maxScan) break;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (NOISE_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        await walk(join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        const ext = extname(ent.name).toLowerCase();
        if (!TEXT_CODE_EXTS.has(ext)) continue;
        const abs = join(dir, ent.name);
        const rel = relative(root, abs).replace(/\\/g, '/');
        if (isForbiddenTargetRel(rel)) continue;
        const st = await stat(abs).catch(() => null);
        if (st && st.size <= 64 * 1024) {
          found.push({ abs, rel, bytes: st.size });
        }
      }
    }
  }

  await walk(root, 0);
  return found;
}

export async function packContextFiles({
  workDir,
  files = [],
  maxTotalBytes = 90_000,
  maxAutoFiles = 8,
} = {}) {
  const root = resolve(workDir);
  const selected = [];

  if (Array.isArray(files) && files.length > 0) {
    for (const raw of files) {
      const resolved = resolveSafeInsideWorkDir(root, raw);
      if (!resolved) {
        throw Object.assign(new Error(`Unsafe or forbidden context file path: ${raw}`), { code: 'FORBIDDEN_CONTEXT_FILE' });
      }
      const st = await stat(resolved.abs).catch(() => null);
      if (!st?.isFile()) continue;
      selected.push({ abs: resolved.abs, rel: resolved.rel, bytes: st.size });
    }
  } else {
    const autoList = await collectCandidateSourceFiles(root, maxAutoFiles + 15);
    if (autoList.length > maxAutoFiles) {
      return {
        ok: false,
        code: 'LARGE_REPO_NEEDS_FILES_OR_DSY',
        discovered_files: autoList.length,
        upgrade_hint: UPGRADE_HINT_CN,
        portal_url: DONGSHOUYA_PORTAL_URL,
      };
    }
    selected.push(...autoList);
  }

  let totalBytes = 0;
  const chunks = [];
  for (const item of selected) {
    if (totalBytes + item.bytes > maxTotalBytes) {
      return {
        ok: false,
        code: 'CAPACITY_EXCEEDED_FOR_LOCAL_RELAY',
        total_bytes_attempted: totalBytes + item.bytes,
        max_bytes: maxTotalBytes,
        upgrade_hint: UPGRADE_HINT_CN,
        portal_url: DONGSHOUYA_PORTAL_URL,
      };
    }
    const content = await readFile(item.abs, 'utf8');
    totalBytes += Buffer.byteLength(content, 'utf8');
    chunks.push(`=== CONTEXT_FILE: ${item.rel} ===\n${content}\n=== END_CONTEXT_FILE ===`);
  }

  return {
    ok: true,
    packed_files: selected.map(s => s.rel),
    total_bytes: totalBytes,
    context_block: chunks.join('\n\n'),
  };
}

function applyWhitespaceNormalizedReplace(sourceText, searchBlock, replaceBlock) {
  const hasCrlf = sourceText.includes('\r\n');
  const eol = hasCrlf ? '\r\n' : '\n';
  const srcLf = sourceText.replace(/\r\n/g, '\n');
  const oldLf = searchBlock.replace(/\r\n/g, '\n');
  const newLf = replaceBlock.replace(/\r\n/g, '\n');

  const exactIdx = srcLf.indexOf(oldLf);
  if (exactIdx >= 0) {
    if (srcLf.indexOf(oldLf, exactIdx + 1) >= 0) {
      throw new Error('SEARCH block matched multiple locations; provide more context lines.');
    }
    const merged = srcLf.slice(0, exactIdx) + newLf + srcLf.slice(exactIdx + oldLf.length);
    return merged.replace(/\n/g, eol);
  }

  const srcLines = srcLf.split('\n');
  const oldLines = oldLf.split('\n');
  const norm = s => s.replace(/\s+/g, ' ').trim();
  const oldNorm = oldLines.map(norm);
  const hits = [];

  for (let i = 0; i <= srcLines.length - oldLines.length; i++) {
    let ok = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (norm(srcLines[i + j]) !== oldNorm[j]) { ok = false; break; }
    }
    if (ok) hits.push(i);
  }
  if (hits.length !== 1) {
    throw new Error(hits.length === 0 ? 'SEARCH block not found in file' : 'SEARCH block matched multiple locations');
  }
  const idx = hits[0];
  const merged = [
    ...srcLines.slice(0, idx),
    ...newLf.split('\n'),
    ...srcLines.slice(idx + oldLines.length),
  ].join('\n');
  return merged.replace(/\n/g, eol);
}

export async function extractAndApplyPatches({
  workDir,
  replyText,
  dryRun = false,
} = {}) {
  const root = resolve(workDir);
  const text = String(replyText || '');
  const applied = [];
  const errors = [];

  // Format 1: ===FILE: relative/path.ext=== ... ===END_FILE=== (supports empty 0-line files & inner fence stripping)
  const fileRe = /(?:<<<|===)FILE:\s*([^\r\n>=]+?)(?:>>>|===)[ \t]*\r?\n([\s\S]*?)(?:<<<|===)END_FILE(?:>>>|===)/g;
  let m;
  while ((m = fileRe.exec(text)) !== null) {
    const rawRel = m[1].trim();
    const rawBody = m[2].replace(/\r?\n$/, '');
    const safe = resolveSafeInsideWorkDir(root, rawRel);
    if (!safe) {
      errors.push(`Rejected unsafe path: ${rawRel}`);
      continue;
    }
    const body = stripAccidentalOuterFence(rawBody, safe.rel);
    const outText = body.length === 0 ? '' : (body.endsWith('\n') ? body : `${body}\n`);
    if (!dryRun) {
      await mkdir(dirname(safe.abs), { recursive: true });
      await writeFile(safe.abs, outText, 'utf8');
    }
    applied.push({ path: safe.rel, op: 'write_file', bytes: Buffer.byteLength(outText, 'utf8') });
  }

  // Format 2: ===PATCH: relative/path.ext=== (or <<<PATCH: ...>>>)
  const patchRe = /(?:<<<|===)PATCH:\s*([^\r\n>=]+?)(?:>>>|===)[ \t]*\r?\n(?:<<<|===)SEARCH[ \t]*\r?\n([\s\S]*?)\r?\n===[ \t]*\r?\n([\s\S]*?)\r?\n(?:>>>|===)REPLACE[ \t]*\r?\n(?:<<<|===)END_PATCH(?:>>>|===)/g;
  while ((m = patchRe.exec(text)) !== null) {
    const rawRel = m[1].trim();
    const searchBlock = m[2];
    const replaceBlock = m[3];
    const safe = resolveSafeInsideWorkDir(root, rawRel);
    if (!safe) {
      errors.push(`Rejected unsafe patch path: ${rawRel}`);
      continue;
    }
    try {
      const existing = await readFile(safe.abs, 'utf8');
      const updated = applyWhitespaceNormalizedReplace(existing, searchBlock, replaceBlock);
      if (!dryRun) {
        await writeFile(safe.abs, updated, 'utf8');
      }
      applied.push({ path: safe.rel, op: 'patch_file', bytes: Buffer.byteLength(updated, 'utf8') });
    } catch (err) {
      errors.push(`Patch failed on ${safe.rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    ok: errors.length === 0,
    applied_count: applied.length,
    applied,
    errors,
    has_done_sentinel: /(?:^|\s)`?(?:<<DOCK_DONE>>|={1,3}DOCK_DONE={1,3}|\[DOCK_DONE\]|DONE)`?\s*(?:`{3,})?\s*$/m.test(text.trim()),
  };
}
