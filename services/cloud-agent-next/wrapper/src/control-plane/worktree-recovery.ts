import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WorktreeRecovery } from '../../../src/shared/worktree-changes-wire.js';
import {
  MAX_RECORDED_SKIPPED_DIFFS,
  type RestoreDiffSkip,
} from '../../../src/shared/restore-outcome.js';

const exec = promisify(execFile);

const ANCESTOR_CACHE_LIMIT = 4096;
const ANCESTOR_CACHE_TTL_MS = 1_000;
const ISOLATED_GIT_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_EXEC_PATH',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
  'GIT_TEMPLATE_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_SHALLOW_FILE',
]);

function isolatedGitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const isolated: NodeJS.ProcessEnv = { ...env };
  for (const name of Object.keys(isolated)) {
    if (ISOLATED_GIT_ENV_KEYS.has(name) || name.startsWith('GIT_CONFIG_')) delete isolated[name];
  }
  isolated.GIT_CONFIG_NOSYSTEM = '1';
  isolated.GIT_CONFIG_GLOBAL = '/dev/null';
  return isolated;
}

class SkipError extends Error {
  constructor(readonly reason: RestoreDiffSkip['reason']) {
    super(reason);
  }
}

type RecoveryFile = WorktreeRecovery['files'][number];
type PreparedPatch = { file: RecoveryFile; patch: string };

/** True when two paths can affect one another because one contains the other. */
function pathsDependent(left: string, right: string): boolean {
  if (left === right) return true;
  const leftParts = left.split('/');
  const rightParts = right.split('/');
  const shorter = Math.min(leftParts.length, rightParts.length);
  for (let index = 0; index < shorter; index++) {
    if (leftParts[index] !== rightParts[index]) return false;
  }
  return true;
}

export async function restoreWorktreeRecovery(
  directory: string,
  recovery: WorktreeRecovery,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal
) {
  const root = await fs.realpath(path.resolve(directory));
  const skippedDiffs: RestoreDiffSkip[] = [];
  let applied = 0;
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo-worktree-recovery-'));
  const patchFile = path.join(temporary, 'change.patch');
  const batchFile = path.join(temporary, 'batch.patch');
  const gitEnv = isolatedGitEnvironment(env);
  const git = (args: string[]) =>
    exec('git', args, {
      cwd: root,
      env: gitEnv,
      signal,
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    });

  // Ancestor lstat results are shared across this operation only. Leaf paths are
  // always checked fresh, and every mutation attempt clears the cache.
  const ancestorCache = new Map<string, { symlink: boolean; expiresAt: number }>();
  const clearAncestors = () => ancestorCache.clear();
  const isSymlinkAncestor = async (candidate: string) => {
    const now = Date.now();
    const cached = ancestorCache.get(candidate);
    if (cached !== undefined && cached.expiresAt > now) return cached.symlink;
    const stat = await fs.lstat(candidate).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    const symlink = stat?.isSymbolicLink() ?? false;
    ancestorCache.delete(candidate);
    if (ancestorCache.size >= ANCESTOR_CACHE_LIMIT) {
      const oldest = ancestorCache.keys().next().value;
      if (oldest !== undefined) ancestorCache.delete(oldest);
    }
    ancestorCache.set(candidate, { symlink, expiresAt: now + ANCESTOR_CACHE_TTL_MS });
    return symlink;
  };

  const recordSkip = (file: string, reason: RestoreDiffSkip['reason']) => {
    if (skippedDiffs.length < MAX_RECORDED_SKIPPED_DIFFS) skippedDiffs.push({ file, reason });
  };

  const validatePath = async (filePath: string) => {
    const parts = filePath.split('/');
    if (
      path.isAbsolute(filePath) ||
      filePath.includes('\\') ||
      filePath.includes('\0') ||
      parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
    ) {
      throw new SkipError('outside_workspace');
    }
    let parent = root;
    for (let index = 0; index < parts.length; index++) {
      parent = path.join(parent, parts[index]);
      const isLeaf = index === parts.length - 1;
      const symlink = isLeaf
        ? await fs
            .lstat(parent)
            .catch((error: unknown) => {
              if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
                return undefined;
              throw error;
            })
            .then(stat => stat?.isSymbolicLink() ?? false)
        : await isSymlinkAncestor(parent);
      if (symlink) throw new Error('Symlink recovery path');
    }
  };

  const prepare = async (
    file: RecoveryFile
  ): Promise<PreparedPatch & { alreadyApplied: boolean }> => {
    await validatePath(file.path);
    if (!file.patch) throw new SkipError('missing_content');
    if (
      /^(?:old mode|new mode|new file mode|deleted file mode|index .*?) (?:120000|160000)$/m.test(
        file.patch
      )
    ) {
      throw new SkipError('outside_workspace');
    }
    await fs.writeFile(patchFile, file.patch, { mode: 0o600 });
    const { stdout } = await git(['apply', '--numstat', '-z', patchFile]);
    const entries = stdout.split('\0').filter(Boolean);
    if (entries.length !== 1 || entries[0].split('\t').slice(2).join('\t') !== file.path) {
      throw new SkipError('outside_workspace');
    }
    const alreadyApplied = await git([
      'apply',
      '--reverse',
      '--check',
      '--whitespace=nowarn',
      patchFile,
    ]).then(
      () => true,
      () => false
    );
    return { file, patch: file.patch, alreadyApplied };
  };

  const applyPrepared = async (prepared: PreparedPatch) => {
    try {
      await fs.writeFile(patchFile, prepared.patch, { mode: 0o600 });
      await git(['apply', '--whitespace=nowarn', patchFile]);
      applied++;
    } catch {
      clearAncestors();
      signal.throwIfAborted();
      recordSkip(prepared.file.path, 'patch_apply_failed');
    } finally {
      clearAncestors();
    }
  };

  const replayIndividually = async (file: RecoveryFile) => {
    try {
      signal.throwIfAborted();
      const prepared = await prepare(file);
      if (prepared.alreadyApplied) {
        applied++;
        return;
      }
      await applyPrepared(prepared);
    } catch (error) {
      signal.throwIfAborted();
      recordSkip(file.path, error instanceof SkipError ? error.reason : 'patch_apply_failed');
    }
  };

  let pending: PreparedPatch[] = [];
  const flushPending = async () => {
    const batch = pending;
    pending = [];
    if (batch.length === 0) return;
    if (batch.length === 1) {
      await applyPrepared(batch[0]);
      return;
    }
    try {
      signal.throwIfAborted();
      const combined = batch
        .map(item => (item.patch.endsWith('\n') ? item.patch : `${item.patch}\n`))
        .join('');
      await fs.writeFile(batchFile, combined, { mode: 0o600 });
      await git(['apply', '--whitespace=nowarn', batchFile]);
      applied += batch.length;
    } catch {
      clearAncestors();
      signal.throwIfAborted();
      // A batch applies all-or-nothing; replay each patch independently so one
      // conflict cannot block its independent siblings.
      for (const item of batch) await replayIndividually(item.file);
    } finally {
      clearAncestors();
    }
  };

  try {
    for (const file of recovery.files) {
      try {
        signal.throwIfAborted();
        if (pending.some(item => pathsDependent(item.file.path, file.path))) await flushPending();
        const prepared = await prepare(file);
        if (prepared.alreadyApplied) {
          applied++;
          continue;
        }
        pending.push({ file: prepared.file, patch: prepared.patch });
      } catch (error) {
        signal.throwIfAborted();
        await flushPending();
        recordSkip(file.path, error instanceof SkipError ? error.reason : 'patch_apply_failed');
      }
    }
    await flushPending();
    return {
      applied,
      skipped: recovery.files.length - applied,
      total: recovery.files.length,
      skippedDiffs,
    };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}
