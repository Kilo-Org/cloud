import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WorktreeRecovery } from '../../../src/shared/worktree-changes-wire.js';
import { MAX_RECORDED_SKIPPED_DIFFS, type RestoreDiffSkip } from '../restore-outcome.js';
import { HARDENED_GIT_ENV } from '../hardened-git-env.js';

const exec = promisify(execFile);

const ANCESTOR_CACHE_LIMIT = 4096;
const ANCESTOR_CACHE_TTL_MS = 1_000;
const PREFLIGHT_CONCURRENCY = 4;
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
  isolated.GIT_CONFIG_NOSYSTEM = HARDENED_GIT_ENV.GIT_CONFIG_NOSYSTEM;
  isolated.GIT_CONFIG_GLOBAL = HARDENED_GIT_ENV.GIT_CONFIG_GLOBAL;
  return isolated;
}

class SkipError extends Error {
  constructor(readonly reason: RestoreDiffSkip['reason']) {
    super(reason);
  }
}

type RecoveryFile = WorktreeRecovery['files'][number];
type PreparedPatch = { file: RecoveryFile; patch: string; patchFile: string };
type PreparedRecovery = PreparedPatch & { alreadyApplied: boolean };
type PreflightResult =
  | { file: RecoveryFile; ok: true; prepared: PreparedRecovery }
  | { file: RecoveryFile; ok: false; error: unknown };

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
  const batchFile = path.join(temporary, 'batch.patch');
  let patchSequence = 0;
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
  const ancestorChecks = new Map<string, Promise<boolean>>();
  const clearAncestors = () => {
    ancestorCache.clear();
    ancestorChecks.clear();
  };
  const isSymlinkAncestor = async (candidate: string) => {
    const now = Date.now();
    const cached = ancestorCache.get(candidate);
    if (cached !== undefined && cached.expiresAt > now) return cached.symlink;
    const inFlight = ancestorChecks.get(candidate);
    if (inFlight !== undefined) return inFlight;
    const check = (async () => {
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
    })();
    ancestorChecks.set(candidate, check);
    try {
      return await check;
    } finally {
      if (ancestorChecks.get(candidate) === check) ancestorChecks.delete(candidate);
    }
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

  const prepare = async (file: RecoveryFile): Promise<PreparedRecovery> => {
    await validatePath(file.path);
    if (!file.patch) throw new SkipError('missing_content');
    if (
      /^(?:old mode|new mode|new file mode|deleted file mode|index .*?) (?:120000|160000)$/m.test(
        file.patch
      )
    ) {
      throw new SkipError('outside_workspace');
    }
    const patchFile = path.join(temporary, `change-${patchSequence++}.patch`);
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
    return { file, patch: file.patch, patchFile, alreadyApplied };
  };

  const applyPrepared = async (prepared: PreparedPatch) => {
    try {
      await git(['apply', '--whitespace=nowarn', prepared.patchFile]);
      applied++;
    } catch {
      clearAncestors();
      signal.throwIfAborted();
      recordSkip(prepared.file.path, 'patch_apply_failed');
    } finally {
      clearAncestors();
    }
  };

  const replayPrepared = async (prepared: PreparedPatch) => {
    try {
      signal.throwIfAborted();
      await validatePath(prepared.file.path);
      const alreadyApplied = await git([
        'apply',
        '--reverse',
        '--check',
        '--whitespace=nowarn',
        prepared.patchFile,
      ]).then(
        () => true,
        () => false
      );
      if (alreadyApplied) {
        applied++;
        return;
      }
      await applyPrepared(prepared);
    } catch (error) {
      signal.throwIfAborted();
      recordSkip(
        prepared.file.path,
        error instanceof SkipError ? error.reason : 'patch_apply_failed'
      );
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
      for (const item of batch) await replayPrepared(item);
    } finally {
      clearAncestors();
    }
  };

  try {
    const files = recovery.files;
    let index = 0;
    while (index < files.length) {
      const group: RecoveryFile[] = [];
      while (index < files.length && group.length < PREFLIGHT_CONCURRENCY) {
        const candidate = files[index];
        if (
          group.some(item => pathsDependent(item.path, candidate.path)) ||
          pending.some(item => pathsDependent(item.file.path, candidate.path))
        ) {
          break;
        }
        group.push(candidate);
        index++;
      }
      if (group.length === 0) {
        await flushPending();
        continue;
      }
      const results = await Promise.all(
        group.map(async (file): Promise<PreflightResult> => {
          try {
            signal.throwIfAborted();
            const prepared = await prepare(file);
            return { file, ok: true, prepared };
          } catch (error) {
            return { file, ok: false, error };
          }
        })
      );
      signal.throwIfAborted();
      for (const result of results) {
        if (!result.ok) {
          signal.throwIfAborted();
          await flushPending();
          recordSkip(
            result.file.path,
            result.error instanceof SkipError ? result.error.reason : 'patch_apply_failed'
          );
          continue;
        }
        const prepared = result.prepared;
        if (prepared.alreadyApplied) {
          applied++;
          continue;
        }
        pending.push({ file: prepared.file, patch: prepared.patch, patchFile: prepared.patchFile });
      }
    }
    await flushPending();
    return {
      applied,
      skipped: files.length - applied,
      total: files.length,
      skippedDiffs,
    };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}
