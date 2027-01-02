import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  WorktreeBranchOperation,
  WorktreeBranchOperationRefusalReason,
  WorktreeBranchOperationResult,
} from '../../../src/shared/worktree-git-operations.js';
import { git, type ExecResult, type ProcessOptions } from '../utils.js';
import {
  WORKLOAD_HARDENED_GIT_CONFIG_ARGS,
  createWorkloadSpawn,
  separatesFromWrapper,
  type WorkloadIdentity,
} from '../control-plane/workload-identity.js';
import { isMissingRemoteRef } from '../git-errors.js';
import {
  CONTROL_RUNTIME_RESERVED_ENV_VARS,
  EXECUTION_RESERVED_ENV_VAR_PREFIXES,
  EXECUTION_RESERVED_ENV_VARS,
  isStrippedRepositorySelectionGitEnvVar,
} from '../../../src/shared/runtime-environment.js';
import {
  closePinnedDescriptor,
  createPinnedExclusiveFileAt,
  lstatPinnedChildAt,
  openPinnedDirectory,
  openPinnedDirectoryAtResult,
  openPinnedFileAtResult,
  renameTrustedEntryAt,
  unlinkPinnedEntryAt,
} from '../control-plane/sandbox-files.js';

const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DURABLE_REF_PREFIX = 'refs/kilo/last-known-remote/';
const PENDING_RESTACK_FILE = 'kilo-pending-restack.json';
const PENDING_RESTACK_VERSION = 1;
const MAX_PENDING_RESTACK_BYTES = 16 * 1024;
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const NETWORK_GIT_TIMEOUT_MS = 120_000;
const MAX_WORKTREE_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_WORKTREE_GIT_POINTER_BYTES = 4096;

const WORKTREE_GIT_HARDENED_CONFIG_ARGS = [
  ...WORKLOAD_HARDENED_GIT_CONFIG_ARGS,
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'core.pager=cat',
  '-c',
  'core.editor=false',
  '-c',
  'sequence.editor=false',
  '-c',
  'core.gitProxy=',
  '-c',
  'core.askPass=false',
  '-c',
  'diff.external=false',
  '-c',
  'filter.lfs.clean=cat',
  '-c',
  'filter.lfs.smudge=cat',
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.required=false',
  '-c',
  'credential.helper=',
  '-c',
  'gpg.program=false',
  '-c',
  'gpg.ssh.program=false',
  '-c',
  'gpg.ssh.defaultKeyCommand=false',
  '-c',
  'http.extraHeader=',
  '-c',
  'http.cookieFile=/dev/null',
  '-c',
  'http.saveCookies=false',
  '-c',
  'http.sslVerify=true',
  '-c',
  'submodule.recurse=false',
  '-c',
  'fetch.recurseSubmodules=false',
  '-c',
  'rebase.autoStash=false',
  '-c',
  'rebase.autoSquash=false',
  '-c',
  'remote.origin.proxy=',
  '-c',
  'remote.origin.uploadpack=git-upload-pack',
  '-c',
  'remote.origin.receivepack=git-receive-pack',
] as const;

const WORKTREE_PINNED_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_LFS_SKIP_SMUDGE: '1',
};

const WORKTREE_STRIPPED_GIT_ENV_VARS: ReadonlySet<string> = new Set([
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_SYSTEM',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXTERNAL_DIFF',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSH_ASKPASS_REQUIRE',
  'GIT_PROXY_COMMAND',
  'GIT_ATTR_GLOBAL',
  'GIT_ATTR_SOURCE',
  'GIT_ATTR_SYSTEM',
  'EDITOR',
  'VISUAL',
  'PAGER',
  ...CONTROL_RUNTIME_RESERVED_ENV_VARS,
  ...EXECUTION_RESERVED_ENV_VARS.filter(name => name !== 'PATH'),
]);

const WORKTREE_PRESERVED_ENV_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'credential.helper',
  'credential.usehttppath',
  'gpg.format',
  'user.signingkey',
  'commit.gpgsign',
  'gpg.ssh.program',
]);

export const CHANGES_REMOTE_REFRESH_TTL_MS = 15_000;
export const CHANGES_REMOTE_REFRESH_CACHE_MAX_ENTRIES = 64;

type ChangesRemoteResolution = { kind: 'ok' } | { kind: 'fallback'; branch: string };

type ChangesRemoteCacheEntry = {
  directory: string;
  branch: string;
  resolution: ChangesRemoteResolution;
  expiresAt: number;
  generation: number;
};

type ChangesRemoteInFlight = {
  directory: string;
  branch: string;
  coalescable: boolean;
  invalidated: boolean;
  generation: number;
  branchInvalidationEpoch: number;
  resolution: Promise<ChangesRemoteResolution>;
};

const changesRemoteCache = new Map<string, ChangesRemoteCacheEntry>();
const changesRemoteInFlight = new Map<string, ChangesRemoteInFlight[]>();
let nextChangesRemoteGeneration = 0;
let changesRemoteBranchInvalidationEpoch = 0;

function canonicalDirectory(directory: string): string {
  return path.resolve(directory);
}

function sanitizeWorktreeGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (
      WORKTREE_STRIPPED_GIT_ENV_VARS.has(name) ||
      isStrippedRepositorySelectionGitEnvVar(name) ||
      EXECUTION_RESERVED_ENV_VAR_PREFIXES.some(prefix => name.startsWith(prefix))
    ) {
      continue;
    }
    sanitized[name] = value;
  }
  return sanitized;
}

function preservedEnvConfigArgs(env: NodeJS.ProcessEnv): string[] {
  const rawCount = env.GIT_CONFIG_COUNT;
  if (rawCount === undefined || !/^\d+$/.test(rawCount)) return [];
  const count = Number(rawCount);
  if (!Number.isSafeInteger(count) || count > 1024) return [];
  const args: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const key = env[`GIT_CONFIG_KEY_${index}`];
    if (key === undefined || !WORKTREE_PRESERVED_ENV_CONFIG_KEYS.has(key.toLowerCase())) continue;
    const value = env[`GIT_CONFIG_VALUE_${index}`] ?? '';
    args.push('-c', `${key}=${value}`);
  }
  return args;
}

function isStrictlyInsideDirectory(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function hasUnsafePathValue(value: string): boolean {
  return value.includes('\0') || value.split(/[\\/]/).includes('..');
}

function changesRemoteCacheKey(directory: string, branch: string): string {
  return `${directory}\0${branch}`;
}

function addInFlightChangesRemote(key: string, entry: ChangesRemoteInFlight): void {
  const entries = changesRemoteInFlight.get(key);
  if (entries === undefined) {
    changesRemoteInFlight.set(key, [entry]);
    return;
  }
  entries.push(entry);
}

function removeInFlightChangesRemote(key: string, entry: ChangesRemoteInFlight): void {
  const entries = changesRemoteInFlight.get(key);
  if (entries === undefined) return;
  const index = entries.indexOf(entry);
  if (index === -1) return;
  entries.splice(index, 1);
  if (entries.length === 0) changesRemoteInFlight.delete(key);
}

function readChangesRemoteCache(key: string, now: number): ChangesRemoteResolution | undefined {
  const entry = changesRemoteCache.get(key);
  if (entry === undefined) return undefined;
  if (now >= entry.expiresAt) {
    changesRemoteCache.delete(key);
    return undefined;
  }
  // Refresh recency so the least recently used entry is evicted first.
  changesRemoteCache.delete(key);
  changesRemoteCache.set(key, entry);
  return entry.resolution;
}

function changesRemoteEntryMatches(
  directory: string,
  branch: string,
  resolution: ChangesRemoteResolution | undefined,
  targetDirectory: string | undefined,
  targetBranch: string | undefined
): boolean {
  if (targetDirectory !== undefined && directory !== targetDirectory) return false;
  if (targetBranch === undefined) return true;
  if (branch === targetBranch) return true;
  return resolution?.kind === 'fallback' && resolution.branch === targetBranch;
}

function writeChangesRemoteCache(
  directory: string,
  branch: string,
  key: string,
  resolution: ChangesRemoteResolution,
  now: number,
  generation: number
): void {
  const existing = changesRemoteCache.get(key);
  if (existing !== undefined) {
    if (now >= existing.expiresAt) changesRemoteCache.delete(key);
    else if (existing.generation > generation) return;
  }
  changesRemoteCache.delete(key);
  changesRemoteCache.set(key, {
    directory,
    branch,
    resolution,
    expiresAt: now + CHANGES_REMOTE_REFRESH_TTL_MS,
    generation,
  });
  if (changesRemoteCache.size <= CHANGES_REMOTE_REFRESH_CACHE_MAX_ENTRIES) return;
  for (const [entryKey, entry] of changesRemoteCache) {
    if (now >= entry.expiresAt) changesRemoteCache.delete(entryKey);
  }
  while (changesRemoteCache.size > CHANGES_REMOTE_REFRESH_CACHE_MAX_ENTRIES) {
    const oldest = changesRemoteCache.keys().next().value;
    if (oldest === undefined) break;
    changesRemoteCache.delete(oldest);
  }
}

/**
 * Evict cached base-refresh outcomes for a directory and/or branch, and fence
 * any matching in-flight fetch so it cannot repopulate stale cache entries or
 * coalesce with post-invalidation callers.
 */
export function invalidateChangesRemoteRefreshCache(directory?: string, branch?: string): void {
  const targetDirectory = directory === undefined ? undefined : canonicalDirectory(directory);
  if (branch !== undefined) changesRemoteBranchInvalidationEpoch += 1;
  for (const [key, entry] of changesRemoteCache) {
    if (
      changesRemoteEntryMatches(
        entry.directory,
        entry.branch,
        entry.resolution,
        targetDirectory,
        branch
      )
    ) {
      changesRemoteCache.delete(key);
    }
  }
  for (const [key, entries] of changesRemoteInFlight) {
    const first = entries[0];
    if (first === undefined) continue;
    if (
      !changesRemoteEntryMatches(first.directory, first.branch, undefined, targetDirectory, branch)
    ) {
      continue;
    }
    for (const entry of entries) entry.invalidated = true;
    changesRemoteInFlight.delete(key);
  }
}

export class WorktreeGitError extends Error {
  constructor(
    message: string,
    readonly code: 'git_network_failed' | 'git_failed' | 'operation_outcome_unknown' = 'git_failed',
    readonly retryable = true
  ) {
    super(message);
    this.name = 'WorktreeGitError';
  }
}

type ParsedGitConfigEntry = {
  section: string;
  subsection: string | undefined;
  key: string;
  value: string;
};

function parseGitConfig(text: string): ParsedGitConfigEntry[] {
  const entries: ParsedGitConfigEntry[] = [];
  let section = '';
  let subsection: string | undefined;
  let index = 0;
  const length = text.length;
  const unescapeQuoted = (value: string): string => {
    let result = '';
    for (let offset = 0; offset < value.length; offset += 1) {
      const char = value[offset];
      if (char === '\\' && offset + 1 < value.length) {
        offset += 1;
        const next = value[offset];
        if (next === 'n') result += '\n';
        else if (next === 't') result += '\t';
        else if (next === 'b') result += '\b';
        else result += next;
      } else {
        result += char;
      }
    }
    return result;
  };
  while (index < length) {
    while (index < length && /\s/.test(text[index])) index += 1;
    if (index >= length) break;
    const char = text[index];
    if (char === '#' || char === ';') {
      while (index < length && text[index] !== '\n') index += 1;
      continue;
    }
    if (char === '[') {
      index += 1;
      let name = '';
      while (index < length && !/[\s\]"]/.test(text[index])) {
        name += text[index];
        index += 1;
      }
      while (index < length && (text[index] === ' ' || text[index] === '\t')) index += 1;
      let sub: string | undefined;
      if (text[index] === '"') {
        index += 1;
        let raw = '';
        while (index < length && text[index] !== '"') {
          if (text[index] === '\\' && index + 1 < length) {
            raw += text[index];
            raw += text[index + 1];
            index += 2;
          } else {
            raw += text[index];
            index += 1;
          }
        }
        if (text[index] === '"') index += 1;
        sub = unescapeQuoted(raw);
      }
      while (index < length && text[index] !== ']' && text[index] !== '\n') index += 1;
      if (text[index] === ']') index += 1;
      while (index < length && text[index] !== '\n') index += 1;
      if (name.includes('.')) {
        const dot = name.indexOf('.');
        sub = name.slice(dot + 1);
        name = name.slice(0, dot);
      }
      section = name.toLowerCase();
      subsection = sub;
      continue;
    }
    let key = '';
    while (index < length && !/[\s=]/.test(text[index])) {
      key += text[index];
      index += 1;
    }
    while (index < length && (text[index] === ' ' || text[index] === '\t')) index += 1;
    let value = '';
    if (text[index] === '=') {
      index += 1;
      while (index < length && (text[index] === ' ' || text[index] === '\t')) index += 1;
      let quoted = false;
      while (index < length) {
        const current = text[index];
        if (current === '\\') {
          if (text[index + 1] === '\n') {
            index += 2;
            continue;
          }
          if (text[index + 1] === '\r' && text[index + 2] === '\n') {
            index += 3;
            continue;
          }
          if (index + 1 < length) {
            const next = text[index + 1];
            if (next === 'n') value += '\n';
            else if (next === 't') value += '\t';
            else if (next === 'b') value += '\b';
            else value += next;
            index += 2;
            continue;
          }
        }
        if (current === '"') {
          quoted = !quoted;
          index += 1;
          continue;
        }
        if (!quoted && (current === '#' || current === ';')) {
          while (index < length && text[index] !== '\n') index += 1;
          break;
        }
        if (current === '\n') break;
        if (current === '\r') {
          index += 1;
          continue;
        }
        value += current;
        index += 1;
      }
      value = value.replace(/[ \t]+$/, '');
    } else {
      value = 'true';
      while (index < length && text[index] !== '\n') index += 1;
    }
    if (key.length > 0) {
      entries.push({ section, subsection, key: key.toLowerCase(), value });
    }
    if (text[index] === '\n') index += 1;
  }
  return entries;
}

function isPathWithinOrEqual(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function readPinnedConfigText(dirFd: number, name: string, maxBytes: number): string | null {
  const opened = openPinnedFileAtResult(dirFd, name);
  if (!opened.ok) {
    if (opened.code === 'ENOENT' || opened.code === 'ENOTDIR') return null;
    if (opened.code === 'ELOOP') {
      throw new WorktreeGitError(
        'Repository git config must not be a symbolic link',
        'git_failed',
        false
      );
    }
    throw new WorktreeGitError('Unable to inspect repository git config', 'git_failed', false);
  }
  const fd = opened.fd;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new WorktreeGitError(
        'Repository git config must be a regular file',
        'git_failed',
        false
      );
    }
    if (stat.size > maxBytes) {
      throw new WorktreeGitError('Repository git config is too large', 'git_failed', false);
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    for (;;) {
      const bytes = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (bytes === 0) break;
      offset += bytes;
      if (offset > maxBytes) {
        throw new WorktreeGitError('Repository git config is too large', 'git_failed', false);
      }
    }
    return buffer.toString('utf8', 0, offset);
  } finally {
    closeSync(fd);
  }
}

type RepositoryConfigGuard = {
  filterNames: string[];
  remoteNames: string[];
};

function hasForbiddenConfigSubsectionChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
    const char = value[index];
    if (char === '=' || char === '"' || char === '\\') return true;
  }
  return false;
}

function analyzeRepositoryConfig(
  text: string,
  gitDirectory: string,
  worktreeDirectory: string,
  guard: RepositoryConfigGuard
): void {
  const filterNames = new Set(guard.filterNames);
  const remoteNames = new Set(guard.remoteNames);
  for (const entry of parseGitConfig(text)) {
    if (entry.section === 'include' || entry.section === 'includeif') {
      if (entry.key === 'path') {
        throw new WorktreeGitError(
          'Repository git config includes are not allowed',
          'git_failed',
          false
        );
      }
      continue;
    }
    if (entry.section === 'merge' && entry.subsection !== undefined && entry.key === 'driver') {
      throw new WorktreeGitError(
        'Repository git merge drivers are not allowed',
        'git_failed',
        false
      );
    }
    if (
      entry.section === 'diff' &&
      entry.subsection !== undefined &&
      (entry.key === 'command' || entry.key === 'textconv')
    ) {
      throw new WorktreeGitError(
        'Repository git diff drivers are not allowed',
        'git_failed',
        false
      );
    }
    if (entry.section === 'core' && entry.key === 'worktree' && entry.value.length > 0) {
      const value = entry.value;
      if (value.includes('\0') || value.startsWith('~')) {
        throw new WorktreeGitError(
          'Repository core.worktree points outside the worktree',
          'git_failed',
          false
        );
      }
      const resolved = path.isAbsolute(value)
        ? path.resolve(value)
        : path.resolve(gitDirectory, value);
      let contained = isPathWithinOrEqual(worktreeDirectory, resolved);
      if (contained) {
        try {
          const realWorktree = realpathSync(worktreeDirectory);
          const realResolved = realpathSync(resolved);
          contained = isPathWithinOrEqual(realWorktree, realResolved);
        } catch {
          // A missing path is still validated lexically above.
        }
      }
      if (!contained) {
        throw new WorktreeGitError(
          'Repository core.worktree points outside the worktree',
          'git_failed',
          false
        );
      }
      continue;
    }
    if (entry.section === 'filter' && entry.subsection !== undefined) {
      if (hasForbiddenConfigSubsectionChar(entry.subsection)) {
        throw new WorktreeGitError('Repository git config is invalid', 'git_failed', false);
      }
      filterNames.add(entry.subsection);
      continue;
    }
    if (entry.section === 'remote' && entry.subsection !== undefined) {
      if (hasForbiddenConfigSubsectionChar(entry.subsection)) {
        throw new WorktreeGitError('Repository git config is invalid', 'git_failed', false);
      }
      remoteNames.add(entry.subsection);
    }
  }
  guard.filterNames = [...filterNames];
  guard.remoteNames = [...remoteNames];
}

function inspectRepositoryGitConfig(directory: string): RepositoryConfigGuard {
  const guard: RepositoryConfigGuard = { filterNames: [], remoteNames: [] };
  const rootFd = openPinnedDirectory(directory, '');
  if (rootFd === null) return guard;
  try {
    const dotGit = lstatPinnedChildAt(rootFd, '.git');
    if (!dotGit.ok) {
      if (dotGit.code === 'ENOENT' || dotGit.code === 'ENOTDIR') return guard;
      throw new WorktreeGitError('Unable to inspect repository git directory', 'git_failed', false);
    }
    if (dotGit.stat.isSymbolicLink()) return guard;
    if (dotGit.stat.isDirectory()) {
      const gitDir = openPinnedDirectoryAtResult(rootFd, '.git');
      if (!gitDir.ok) {
        if (gitDir.code === 'ENOENT' || gitDir.code === 'ENOTDIR') return guard;
        throw new WorktreeGitError(
          'Unable to inspect repository git directory',
          'git_failed',
          false
        );
      }
      try {
        const gitDirectoryPath = path.join(directory, '.git');
        const config = readPinnedConfigText(gitDir.fd, 'config', MAX_WORKTREE_GIT_CONFIG_BYTES);
        if (config !== null) {
          analyzeRepositoryConfig(config, gitDirectoryPath, directory, guard);
        }
        const worktreeConfig = readPinnedConfigText(
          gitDir.fd,
          'config.worktree',
          MAX_WORKTREE_GIT_CONFIG_BYTES
        );
        if (worktreeConfig !== null) {
          analyzeRepositoryConfig(worktreeConfig, gitDirectoryPath, directory, guard);
        }
      } finally {
        closePinnedDescriptor(gitDir.fd);
      }
      return guard;
    }
    if (!dotGit.stat.isFile()) return guard;
    const pointer = readPinnedConfigText(rootFd, '.git', MAX_WORKTREE_GIT_POINTER_BYTES);
    if (pointer === null) return guard;
    const firstLine = pointer.split(/\r?\n/, 1)[0] ?? '';
    const match = /^gitdir:[ \t]*(.+?)[ \t]*$/.exec(firstLine);
    if (match === null) return guard;
    const target = match[1];
    if (target.includes('\0')) {
      throw new WorktreeGitError('Repository git pointer is invalid', 'git_failed', false);
    }
    const resolvedGitDirectory = path.isAbsolute(target)
      ? path.resolve(target)
      : path.resolve(directory, target);
    if (!isStrictlyInsideDirectory(directory, resolvedGitDirectory)) return guard;
    const relativeGitDirectory = path.relative(directory, resolvedGitDirectory);
    const gitDirFd = openPinnedDirectory(directory, relativeGitDirectory);
    if (gitDirFd === null) {
      throw new WorktreeGitError(
        'Unable to inspect contained linked worktree git directory',
        'git_failed',
        false
      );
    }
    try {
      const worktreeConfig = readPinnedConfigText(
        gitDirFd,
        'config.worktree',
        MAX_WORKTREE_GIT_CONFIG_BYTES
      );
      if (worktreeConfig !== null) {
        analyzeRepositoryConfig(worktreeConfig, resolvedGitDirectory, directory, guard);
      }
      const commonDirText = readPinnedConfigText(
        gitDirFd,
        'commondir',
        MAX_WORKTREE_GIT_POINTER_BYTES
      );
      if (commonDirText === null) return guard;
      const commonTarget = commonDirText.trim();
      if (commonTarget.length === 0 || commonTarget.includes('\0')) return guard;
      const resolvedCommonDir = path.resolve(resolvedGitDirectory, commonTarget);
      if (!isPathWithinOrEqual(directory, resolvedCommonDir)) return guard;
      const relativeCommonDir = path.relative(directory, resolvedCommonDir);
      if (relativeCommonDir.length === 0) return guard;
      const commonDirFd = openPinnedDirectory(directory, relativeCommonDir);
      if (commonDirFd === null) {
        throw new WorktreeGitError(
          'Unable to inspect contained linked worktree common directory',
          'git_failed',
          false
        );
      }
      try {
        const config = readPinnedConfigText(commonDirFd, 'config', MAX_WORKTREE_GIT_CONFIG_BYTES);
        if (config !== null) {
          analyzeRepositoryConfig(config, resolvedGitDirectory, directory, guard);
        }
      } finally {
        closePinnedDescriptor(commonDirFd);
      }
    } finally {
      closePinnedDescriptor(gitDirFd);
    }
    return guard;
  } finally {
    closePinnedDescriptor(rootFd);
  }
}

function dynamicRepositoryConfigArgs(guard: RepositoryConfigGuard): string[] {
  const args: string[] = [];
  for (const name of guard.filterNames) {
    args.push(
      '-c',
      `filter.${name}.clean=cat`,
      '-c',
      `filter.${name}.smudge=cat`,
      '-c',
      `filter.${name}.process=`,
      '-c',
      `filter.${name}.required=false`
    );
  }
  for (const name of guard.remoteNames) {
    args.push(
      '-c',
      `remote.${name}.proxy=`,
      '-c',
      `remote.${name}.uploadpack=git-upload-pack`,
      '-c',
      `remote.${name}.receivepack=git-receive-pack`
    );
  }
  return args;
}

type RemoteFetch = { kind: 'ok' } | { kind: 'missing' } | { kind: 'failed'; message: string };

type SyncPrefetch = {
  branch: string;
  originalHead: string;
  previousDurable: string | null;
  remoteSha: string;
  remoteAncestorOfHead?: boolean;
  baseFetch?: RemoteFetch;
};

export type WorktreeGitOptions = {
  directory: string;
  /** The prepared per-worktree environment. Never the raw wrapper environment. */
  env?: NodeJS.ProcessEnv;
  /** Managed host arguments (GitHub `proactiveAuth`/redirect policy), prepended to every command. */
  configArgs?: readonly string[];
  /** Unprivileged workload identity to drop privileges to when invoking git. */
  workload?: WorkloadIdentity;
  /** Test-only opt-in for unit tests that intentionally run without a workload identity. */
  allowUnseparatedIdentityForTest?: boolean;
  runGit?: (args: string[], options?: ProcessOptions) => Promise<ExecResult>;
  signal?: AbortSignal;
  /** Clock used for bounded cache expiry; defaults to the current time. */
  now?: () => number;
};

export type WorktreeGitExecutor = ReturnType<typeof createWorktreeGitExecutor>;

function isValidBranch(branch: string): boolean {
  if (branch.length === 0 || branch.length > 256) return false;
  if (branch.startsWith('-') || branch.startsWith('+') || branch.startsWith('refs/')) return false;
  if (branch === '@' || branch === 'HEAD') return false;
  for (let index = 0; index < branch.length; index += 1) {
    const code = branch.charCodeAt(index);
    if (code <= 32 || code === 127) return false;
  }
  if (/[~^:?*[\\]/.test(branch)) return false;
  if (branch.includes('..') || branch.includes('@{') || branch.includes('//')) return false;
  if (branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')) return false;
  return branch.split('/').every(segment => !segment.startsWith('.') && !segment.endsWith('.lock'));
}

function assertBranch(branch: string): void {
  if (!isValidBranch(branch)) {
    throw new WorktreeGitError('Invalid branch name', 'git_failed', false);
  }
}

type PendingRestack = {
  version: typeof PENDING_RESTACK_VERSION;
  branch: string;
  originalHead: string;
  rebasedHead: string;
  remoteSha: string;
  baseBranch: string;
  baseSha: string;
  previousRemoteSha: string | null;
};

function parsePendingRestack(value: unknown): PendingRestack | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== PENDING_RESTACK_VERSION) return null;
  if (typeof record.branch !== 'string' || !isValidBranch(record.branch)) return null;
  if (typeof record.baseBranch !== 'string' || !isValidBranch(record.baseBranch)) return null;
  if (typeof record.originalHead !== 'string' || !COMMIT_PATTERN.test(record.originalHead)) {
    return null;
  }
  if (typeof record.rebasedHead !== 'string' || !COMMIT_PATTERN.test(record.rebasedHead)) {
    return null;
  }
  if (typeof record.remoteSha !== 'string' || !COMMIT_PATTERN.test(record.remoteSha)) return null;
  if (typeof record.baseSha !== 'string' || !COMMIT_PATTERN.test(record.baseSha)) return null;
  if (
    record.previousRemoteSha !== null &&
    (typeof record.previousRemoteSha !== 'string' || !COMMIT_PATTERN.test(record.previousRemoteSha))
  ) {
    return null;
  }
  return {
    version: PENDING_RESTACK_VERSION,
    branch: record.branch,
    originalHead: record.originalHead,
    rebasedHead: record.rebasedHead,
    remoteSha: record.remoteSha,
    baseBranch: record.baseBranch,
    baseSha: record.baseSha,
    previousRemoteSha: record.previousRemoteSha,
  };
}

let pendingRestackWriteSequence = 0;

type WorktreeGitStatePaths = {
  rebaseMerge: string;
  rebaseApply: string;
  pendingRestack: string;
};

export function lastKnownRemoteRef(branch: string): string {
  assertBranch(branch);
  return `${DURABLE_REF_PREFIX}${branch}`;
}

export function createWorktreeGitExecutor(options: WorktreeGitOptions) {
  const runGit = options.runGit ?? git;
  const allowUnseparatedIdentityForTest = options.allowUnseparatedIdentityForTest === true;
  if (options.workload !== undefined) {
    if (
      !allowUnseparatedIdentityForTest &&
      (options.workload.uid === 0 ||
        options.workload.gid === 0 ||
        !separatesFromWrapper(options.workload))
    ) {
      throw new WorktreeGitError(
        'Workload isolation is unavailable for git operations',
        'git_failed',
        false
      );
    }
  } else if (!allowUnseparatedIdentityForTest && process.getuid?.() === 0) {
    throw new WorktreeGitError(
      'Workload isolation is unavailable for git operations',
      'git_failed',
      false
    );
  }
  const workload =
    options.workload !== undefined && separatesFromWrapper(options.workload)
      ? options.workload
      : undefined;
  const workloadSpawn = workload === undefined ? undefined : createWorkloadSpawn(workload);
  const baseEnv = options.env;
  const prefix = [
    '--no-pager',
    '-c',
    'color.ui=false',
    ...WORKTREE_GIT_HARDENED_CONFIG_ARGS,
    ...(options.configArgs ?? []),
    ...(baseEnv === undefined ? [] : preservedEnvConfigArgs(baseEnv)),
    ...(workload === undefined ? [] : ['-c', 'safe.directory=*']),
  ];
  const hardenedEnv: NodeJS.ProcessEnv =
    baseEnv !== undefined
      ? {
          ...sanitizeWorktreeGitEnv(baseEnv),
          ...(baseEnv.HOME === undefined && workload !== undefined ? { HOME: workload.home } : {}),
          ...WORKTREE_PINNED_GIT_ENV,
        }
      : {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          ...(workload === undefined ? {} : { HOME: workload.home }),
          ...WORKTREE_PINNED_GIT_ENV,
        };
  const directory = canonicalDirectory(options.directory);
  const now = options.now ?? (() => Date.now());
  let cachedRealDirectory: string | null | undefined;

  function allowedRealDirectory(): string | null {
    if (cachedRealDirectory !== undefined) return cachedRealDirectory;
    try {
      const info = lstatSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        cachedRealDirectory = null;
        return null;
      }
      const real = realpathSync(directory);
      cachedRealDirectory = real === directory ? null : real;
      return cachedRealDirectory;
    } catch {
      cachedRealDirectory = null;
      return null;
    }
  }

  function resolveContainedDirectory(
    targetDirectory: string
  ): { resolved: string; relative: string } | null {
    if (targetDirectory.includes('\0')) return null;
    const resolved = path.resolve(targetDirectory);
    let base = directory;
    if (!isStrictlyInsideDirectory(directory, resolved)) {
      const real = allowedRealDirectory();
      if (real === null || !isStrictlyInsideDirectory(real, resolved)) return null;
      base = real;
    }
    const relative = path.relative(base, resolved);
    if (
      relative.length === 0 ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return null;
    }
    return { resolved, relative };
  }

  function pinContainedGitDirectory(
    gitDirectory: string
  ): { dirFd: number; resolved: string } | null {
    const contained = resolveContainedDirectory(gitDirectory);
    if (contained === null) return null;
    const dirFd = openPinnedDirectory(directory, contained.relative);
    if (dirFd === null) return null;
    return { dirFd, resolved: contained.resolved };
  }

  function pinContainedStateFile(filePath: string): { dirFd: number; fileName: string } | null {
    const resolved = path.resolve(filePath);
    if (
      path.basename(filePath) !== PENDING_RESTACK_FILE ||
      path.basename(resolved) !== PENDING_RESTACK_FILE
    ) {
      return null;
    }
    const pinned = pinContainedGitDirectory(path.dirname(resolved));
    if (pinned === null) return null;
    return { dirFd: pinned.dirFd, fileName: path.basename(resolved) };
  }

  function isStateDirectoryAt(dirFd: number, name: string): boolean {
    const entry = lstatPinnedChildAt(dirFd, name);
    return entry.ok && entry.stat.isDirectory() && !entry.stat.isSymbolicLink();
  }

  function readPendingRestackAt(dirFd: number): PendingRestack | null {
    const opened = openPinnedFileAtResult(dirFd, PENDING_RESTACK_FILE);
    if (!opened.ok) return null;
    const fd = opened.fd;
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.size > MAX_PENDING_RESTACK_BYTES
      ) {
        return null;
      }
      const buffer = Buffer.alloc(MAX_PENDING_RESTACK_BYTES + 1);
      let offset = 0;
      for (;;) {
        const bytes = readSync(fd, buffer, offset, buffer.length - offset, null);
        if (bytes === 0) break;
        offset += bytes;
        if (offset > MAX_PENDING_RESTACK_BYTES) return null;
      }
      const raw = buffer.toString('utf8', 0, offset);
      try {
        return parsePendingRestack(JSON.parse(raw));
      } catch {
        return null;
      }
    } catch {
      return null;
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
  }

  async function exec(args: string[], limitMs = DEFAULT_GIT_TIMEOUT_MS): Promise<ExecResult> {
    const dynamicConfigArgs = dynamicRepositoryConfigArgs(inspectRepositoryGitConfig(directory));
    return runGit([...prefix, ...dynamicConfigArgs, ...args], {
      cwd: options.directory,
      ...(workloadSpawn === undefined ? {} : { spawn: workloadSpawn }),
      env: hardenedEnv,
      inheritEnv: false,
      timeoutMs: limitMs,
      signal: options.signal,
    });
  }

  async function text(args: string[], limitMs?: number): Promise<string> {
    const result = await exec(args, limitMs);
    if (result.exitCode !== 0 || result.terminationReason !== undefined) {
      throw new WorktreeGitError(
        `git ${args[0] ?? ''} failed: ${result.stderr.trim() || result.stdout.trim()}`,
        'git_failed',
        false
      );
    }
    return result.stdout;
  }

  async function tryResolve(ref: string): Promise<string | null> {
    const result = await exec(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
    if (result.exitCode !== 0 || result.terminationReason !== undefined) return null;
    const value = result.stdout.trim();
    return COMMIT_PATTERN.test(value) ? value : null;
  }

  async function resolve(ref: string): Promise<string> {
    const value = await tryResolve(ref);
    if (value === null) throw new WorktreeGitError(`Unknown git revision ${ref}`);
    return value;
  }

  async function isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    if (ancestor === descendant) return true;
    const result = await exec(['merge-base', '--is-ancestor', ancestor, descendant]);
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    throw new WorktreeGitError(
      `git merge-base failed: ${result.stderr.trim() || result.stdout.trim()}`
    );
  }

  async function mergeBase(left: string, right: string): Promise<string | null> {
    const result = await exec(['merge-base', left, right]);
    if (result.exitCode !== 0) return null;
    const value = result.stdout.trim();
    return COMMIT_PATTERN.test(value) ? value : null;
  }

  async function currentBranch(): Promise<string | null> {
    const result = await exec(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (result.exitCode !== 0) return null;
    const value = result.stdout.trim();
    return value.length === 0 ? null : value;
  }

  async function head(): Promise<string> {
    return resolve('HEAD');
  }

  async function isDirty(): Promise<boolean> {
    return (await text(['status', '--porcelain'])).trim().length > 0;
  }

  async function resolveValidatedStatePaths(): Promise<{
    paths: WorktreeGitStatePaths;
    relativeGitDirectory: string;
  } | null> {
    const result = await exec([
      'rev-parse',
      '--git-dir',
      '--git-path',
      'rebase-merge',
      '--git-path',
      'rebase-apply',
      '--git-path',
      PENDING_RESTACK_FILE,
    ]);
    if (result.exitCode !== 0 || result.terminationReason !== undefined) return null;
    const values = result.stdout
      .split('\n')
      .map(value => value.trim())
      .filter(value => value.length > 0);
    if (values.length !== 4) return null;
    const [gitDirectoryValue, rebaseMergeValue, rebaseApplyValue, pendingRestackValue] = values;
    if (
      gitDirectoryValue === undefined ||
      rebaseMergeValue === undefined ||
      rebaseApplyValue === undefined ||
      pendingRestackValue === undefined
    ) {
      return null;
    }
    if (
      hasUnsafePathValue(gitDirectoryValue) ||
      hasUnsafePathValue(rebaseMergeValue) ||
      hasUnsafePathValue(rebaseApplyValue) ||
      hasUnsafePathValue(pendingRestackValue)
    ) {
      return null;
    }
    const gitDirectory = path.resolve(directory, gitDirectoryValue);
    const contained = resolveContainedDirectory(gitDirectory);
    if (contained === null) return null;
    const expected = {
      rebaseMerge: path.join(contained.resolved, 'rebase-merge'),
      rebaseApply: path.join(contained.resolved, 'rebase-apply'),
      pendingRestack: path.join(contained.resolved, PENDING_RESTACK_FILE),
    };
    const resolveStatePath = (value: string, expectedPath: string): string | null => {
      const resolved = path.resolve(directory, value);
      return resolved === expectedPath ? resolved : null;
    };
    const rebaseMerge = resolveStatePath(rebaseMergeValue, expected.rebaseMerge);
    const rebaseApply = resolveStatePath(rebaseApplyValue, expected.rebaseApply);
    const pendingRestack = resolveStatePath(pendingRestackValue, expected.pendingRestack);
    if (rebaseMerge === null || rebaseApply === null || pendingRestack === null) return null;
    return {
      paths: { rebaseMerge, rebaseApply, pendingRestack },
      relativeGitDirectory: contained.relative,
    };
  }

  async function resolvePinnedStatePaths(): Promise<{
    dirFd: number;
    paths: WorktreeGitStatePaths;
  } | null> {
    const validated = await resolveValidatedStatePaths();
    if (validated === null) return null;
    const dirFd = openPinnedDirectory(directory, validated.relativeGitDirectory);
    if (dirFd === null) return null;
    return { dirFd, paths: validated.paths };
  }

  async function resolveStatePaths(): Promise<WorktreeGitStatePaths | null> {
    const pinned = await resolvePinnedStatePaths();
    if (pinned === null) return null;
    closePinnedDescriptor(pinned.dirFd);
    return pinned.paths;
  }

  async function readStateSnapshot(): Promise<{
    statePaths: WorktreeGitStatePaths;
    rebaseInProgress: boolean;
    pendingRestack: PendingRestack | null;
  } | null> {
    const pinned = await resolvePinnedStatePaths();
    if (pinned === null) return null;
    try {
      const rebase =
        isStateDirectoryAt(pinned.dirFd, 'rebase-merge') ||
        isStateDirectoryAt(pinned.dirFd, 'rebase-apply');
      const pendingRestack = readPendingRestackAt(pinned.dirFd);
      return { statePaths: pinned.paths, rebaseInProgress: rebase, pendingRestack };
    } finally {
      closePinnedDescriptor(pinned.dirFd);
    }
  }

  async function rebaseInProgress(): Promise<boolean> {
    const pinned = await resolvePinnedStatePaths();
    if (pinned === null) return false;
    try {
      return (
        isStateDirectoryAt(pinned.dirFd, 'rebase-merge') ||
        isStateDirectoryAt(pinned.dirFd, 'rebase-apply')
      );
    } finally {
      closePinnedDescriptor(pinned.dirFd);
    }
  }

  async function readPendingRestack(filePath: string | null): Promise<PendingRestack | null> {
    if (filePath === null) return null;
    const pinned = pinContainedStateFile(filePath);
    if (pinned === null) return null;
    try {
      if (pinned.fileName !== PENDING_RESTACK_FILE) return null;
      return readPendingRestackAt(pinned.dirFd);
    } finally {
      closePinnedDescriptor(pinned.dirFd);
    }
  }

  async function writePendingRestack(filePath: string, pending: PendingRestack): Promise<void> {
    if (parsePendingRestack(pending) === null) {
      throw new WorktreeGitError(
        'Refusing to persist an invalid pending restack record',
        'git_failed',
        false
      );
    }
    const pinned = pinContainedStateFile(filePath);
    if (pinned === null) {
      throw new WorktreeGitError(
        'Refusing to persist pending restack state outside the worktree git directory',
        'git_failed',
        false
      );
    }
    try {
      const existing = lstatPinnedChildAt(pinned.dirFd, PENDING_RESTACK_FILE);
      if (existing.ok) {
        if (!existing.stat.isFile() || existing.stat.isSymbolicLink()) {
          throw new WorktreeGitError(
            'Refusing to replace a non-regular pending restack entry',
            'git_failed',
            false
          );
        }
      } else if (existing.code !== 'ENOENT') {
        throw new WorktreeGitError(
          'Refusing to access the pending restack entry',
          'git_failed',
          false
        );
      }
      const tempName = `${PENDING_RESTACK_FILE}.${process.pid}.${pendingRestackWriteSequence++}.${randomUUID()}.tmp`;
      const created = createPinnedExclusiveFileAt(pinned.dirFd, tempName, 0o600);
      if (!created.ok) {
        throw new WorktreeGitError(
          `Unable to create the pending restack temporary file (${created.code ?? 'unavailable'})`,
          'git_failed',
          false
        );
      }
      let fd: number | null = created.fd;
      try {
        writeFileSync(fd, `${JSON.stringify(pending)}\n`, 'utf8');
        closeSync(fd);
        fd = null;
        renameTrustedEntryAt(pinned.dirFd, tempName, pinned.dirFd, PENDING_RESTACK_FILE);
      } catch (error) {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // Already closed.
          }
        }
        unlinkPinnedEntryAt(pinned.dirFd, tempName);
        if (error instanceof WorktreeGitError) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        throw new WorktreeGitError(
          `Unable to persist pending restack state: ${detail}`,
          'git_failed',
          false
        );
      }
    } finally {
      closePinnedDescriptor(pinned.dirFd);
    }
  }

  async function clearPendingRestack(filePath: string): Promise<void> {
    const pinned = pinContainedStateFile(filePath);
    if (pinned === null) {
      throw new WorktreeGitError(
        'Refusing to clear pending restack state outside the worktree git directory',
        'git_failed',
        false
      );
    }
    try {
      const entry = lstatPinnedChildAt(pinned.dirFd, PENDING_RESTACK_FILE);
      if (!entry.ok) {
        if (entry.code === 'ENOENT') return;
        throw new WorktreeGitError(
          'Refusing to access the pending restack entry',
          'git_failed',
          false
        );
      }
      if (!entry.stat.isFile() || entry.stat.isSymbolicLink()) {
        throw new WorktreeGitError(
          'Refusing to remove a non-regular pending restack entry',
          'git_failed',
          false
        );
      }
      const removed = unlinkPinnedEntryAt(pinned.dirFd, PENDING_RESTACK_FILE);
      if (!removed.ok && removed.code !== 'ENOENT') {
        throw new WorktreeGitError(
          `Unable to clear pending restack state (${removed.code ?? 'unavailable'})`,
          'git_failed',
          false
        );
      }
    } finally {
      closePinnedDescriptor(pinned.dirFd);
    }
  }

  async function conflictedFiles(): Promise<string[]> {
    const result = await exec([
      'diff',
      '--name-only',
      '--diff-filter=U',
      '-z',
      '--no-ext-diff',
      '--no-textconv',
    ]);
    if (result.exitCode !== 0) return [];
    return result.stdout
      .split('\0')
      .map(value => value.trim())
      .filter(value => value.length > 0);
  }

  async function resolveLastKnownRemote(branch: string): Promise<string | null> {
    return tryResolve(lastKnownRemoteRef(branch));
  }

  async function writeLastKnownRemote(branch: string, sha: string): Promise<void> {
    if (!COMMIT_PATTERN.test(sha)) {
      throw new WorktreeGitError(
        'Refusing to record an invalid remote commit',
        'git_failed',
        false
      );
    }
    await text(['update-ref', lastKnownRemoteRef(branch), sha]);
  }

  async function deleteLastKnownRemote(branch: string): Promise<void> {
    await exec(['update-ref', '-d', lastKnownRemoteRef(branch)]);
  }

  async function fetchBranch(branch: string): Promise<RemoteFetch> {
    assertBranch(branch);
    const result = await exec(['fetch', '--no-tags', 'origin', branch], NETWORK_GIT_TIMEOUT_MS);
    if (result.exitCode === 0 && result.terminationReason === undefined) return { kind: 'ok' };
    if (isMissingRemoteRef(result)) return { kind: 'missing' };
    return { kind: 'failed', message: result.stderr.trim() || result.stdout.trim() };
  }

  async function fetchBranches(branches: readonly string[]): Promise<Map<string, RemoteFetch>> {
    const unique = [...new Set(branches)];
    for (const branch of unique) assertBranch(branch);
    if (unique.length === 0) return new Map();
    if (unique.length === 1) {
      const branch = unique[0];
      return new Map([[branch, await fetchBranch(branch)]]);
    }
    const result = await exec(['fetch', '--no-tags', 'origin', ...unique], NETWORK_GIT_TIMEOUT_MS);
    if (result.exitCode === 0 && result.terminationReason === undefined) {
      return new Map(unique.map((branch): [string, RemoteFetch] => [branch, { kind: 'ok' }]));
    }
    if (!isMissingRemoteRef(result)) {
      const failure: RemoteFetch = {
        kind: 'failed',
        message: result.stderr.trim() || result.stdout.trim(),
      };
      return new Map(unique.map((branch): [string, RemoteFetch] => [branch, failure]));
    }
    const outcomes = new Map<string, RemoteFetch>();
    for (const branch of unique) outcomes.set(branch, await fetchBranch(branch));
    return outcomes;
  }

  async function fetchAll(): Promise<void> {
    const result = await exec(['fetch', '--no-tags', 'origin'], NETWORK_GIT_TIMEOUT_MS);
    if (result.exitCode !== 0 || result.terminationReason !== undefined) {
      throw new WorktreeGitError(
        `git fetch origin failed: ${result.stderr.trim() || result.stdout.trim()}`,
        'git_network_failed',
        true
      );
    }
  }

  async function defaultRemoteBranch(): Promise<string | null> {
    const symbolic = await exec(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
    if (symbolic.exitCode === 0) {
      const value = symbolic.stdout.trim();
      if (value.startsWith('refs/remotes/origin/'))
        return value.slice('refs/remotes/origin/'.length);
    }
    for (const candidate of ['main', 'master']) {
      if ((await tryResolve(`refs/remotes/origin/${candidate}`)) !== null) return candidate;
    }
    return null;
  }

  async function seedLastKnownRemoteFromOrigin(branch: string): Promise<string | null> {
    const existing = await resolveLastKnownRemote(branch);
    if (existing !== null) return existing;
    const remote = await tryResolve(`refs/remotes/origin/${branch}`);
    if (remote === null) return null;
    const local = await head();
    if (!(await isAncestor(remote, local))) return null;
    await writeLastKnownRemote(branch, remote);
    return remote;
  }

  /**
   * Record the remote commit a successful push published. Auto-commit uses this
   * so the next Sync knows which local commits were already published.
   */
  async function rememberPushedRemote(
    branch: string,
    remoteBranch = branch
  ): Promise<string | null> {
    try {
      const remote = await tryResolve(`refs/remotes/origin/${remoteBranch}`);
      const value = remote ?? (await head());
      await writeLastKnownRemote(branch, value);
      return value;
    } finally {
      // A stacked worktree compares against this branch from a different
      // directory, so evict every cached resolution for the branch even when
      // recording the durable ref fails.
      invalidateChangesRemoteRefreshCache(undefined, branch);
      if (remoteBranch !== branch) invalidateChangesRemoteRefreshCache(undefined, remoteBranch);
    }
  }

  return {
    exec,
    text,
    tryResolve,
    resolve,
    isAncestor,
    mergeBase,
    currentBranch,
    head,
    isDirty,
    rebaseInProgress,
    resolveStatePaths,
    readStateSnapshot,
    readPendingRestack,
    writePendingRestack,
    clearPendingRestack,
    conflictedFiles,
    resolveLastKnownRemote,
    writeLastKnownRemote,
    deleteLastKnownRemote,
    fetchBranch,
    fetchBranches,
    fetchAll,
    defaultRemoteBranch,
    seedLastKnownRemoteFromOrigin,
    rememberPushedRemote,
    directory,
    signal: options.signal,
    now,
  };
}

export type WorktreeGitExecutorInternal = ReturnType<typeof createWorktreeGitExecutor>;

type WorktreePreflight = {
  branch: string | null;
  headSha: string | null;
  dirty: boolean;
  rebaseInProgress: boolean;
  pendingRestackPath: string | null;
  pendingRestack: PendingRestack | null;
};

async function readPreflight(executor: WorktreeGitExecutorInternal): Promise<WorktreePreflight> {
  const [branch, headSha, dirty, snapshot] = await Promise.all([
    executor.currentBranch(),
    executor.tryResolve('HEAD'),
    executor.isDirty(),
    executor.readStateSnapshot(),
  ]);
  const pendingRestackPath = snapshot?.statePaths.pendingRestack ?? null;
  return {
    branch,
    headSha,
    dirty,
    rebaseInProgress: snapshot?.rebaseInProgress ?? false,
    pendingRestackPath,
    pendingRestack: snapshot?.pendingRestack ?? null,
  };
}

/** Quote a ref for a shell command that the agent may run. Branch names can contain `$(...)`. */
function shellArg(value: string): string {
  return /^[\w./:@=+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

function filesForInstruction(files: readonly string[]): string {
  if (files.length === 0) return 'the conflicted files';
  const shown = files.slice(0, 20).join(', ');
  return files.length > 20 ? `${shown}, and ${files.length - 20} more` : shown;
}

function refused(
  operation: WorktreeBranchOperation,
  branch: string | null,
  reason: WorktreeBranchOperationRefusalReason,
  message: string,
  values: {
    baseBranch?: string | null;
    baseSha?: string | null;
    previousRemoteSha?: string | null;
    remoteSha?: string | null;
    headSha: string;
  }
): WorktreeBranchOperationResult {
  return {
    status: 'refused',
    operation,
    branch,
    reason,
    message,
    baseBranch: values.baseBranch ?? null,
    baseSha: values.baseSha ?? null,
    previousRemoteSha: values.previousRemoteSha ?? null,
    remoteSha: values.remoteSha ?? null,
    headSha: values.headSha,
  };
}

async function abortRebase(
  executor: WorktreeGitExecutorInternal,
  originalHead: string
): Promise<void> {
  if (await executor.rebaseInProgress()) {
    await executor.exec(['rebase', '--abort']);
  }
  const head = await executor.tryResolve('HEAD');
  if (head === originalHead) return;
  // The abort did not restore the branch; only a clean tree may be reset, and
  // the caller learns if even that failed.
  if (await executor.isDirty()) {
    throw new WorktreeGitError(
      'A branch rewrite could not be rolled back because the worktree is dirty',
      'git_failed',
      false
    );
  }
  await executor.exec(['reset', '--hard', originalHead]);
  if ((await executor.tryResolve('HEAD')) !== originalHead) {
    throw new WorktreeGitError('A branch rewrite could not be rolled back', 'git_failed', false);
  }
}

async function rollbackAfterPushFailure(
  executor: WorktreeGitExecutorInternal,
  originalHead: string,
  rebasedHead: string
): Promise<void> {
  if (await executor.rebaseInProgress()) {
    await executor.exec(['rebase', '--abort']);
  }
  const head = await executor.tryResolve('HEAD');
  if (head !== rebasedHead) {
    throw new WorktreeGitError(
      'Refusing to roll back a branch whose HEAD moved unexpectedly',
      'git_failed',
      false
    );
  }
  if (await executor.isDirty()) {
    throw new WorktreeGitError(
      'Refusing to roll back a dirty worktree after a failed push',
      'git_failed',
      false
    );
  }
  await executor.exec(['reset', '--hard', originalHead]);
  if ((await executor.tryResolve('HEAD')) !== originalHead) {
    throw new WorktreeGitError(
      'A failed push left the worktree at a rewritten commit that could not be rolled back',
      'git_failed',
      false
    );
  }
}

function completedRestackResult(
  pending: PendingRestack,
  remoteSha: string
): WorktreeBranchOperationResult {
  return {
    status: 'changed',
    operation: 'restack',
    branch: pending.branch,
    baseBranch: pending.baseBranch,
    baseSha: pending.baseSha,
    previousRemoteSha: pending.previousRemoteSha ?? pending.remoteSha,
    remoteSha,
    headSha: pending.rebasedHead,
  };
}

type PendingRestackReconciliation =
  | { kind: 'none' }
  | { kind: 'finalized'; result: WorktreeBranchOperationResult }
  | { kind: 'rolled_back'; originalHead: string };

async function reconcilePendingRestack(
  executor: WorktreeGitExecutorInternal,
  input: {
    pending: PendingRestack | null;
    pendingPath: string | null;
    branch: string;
    currentHead: string;
    remoteSha: string | null;
  }
): Promise<PendingRestackReconciliation> {
  const pending = input.pending;
  if (pending === null || input.pendingPath === null || pending.branch !== input.branch) {
    return { kind: 'none' };
  }
  if (input.currentHead !== pending.rebasedHead) {
    await executor.clearPendingRestack(input.pendingPath);
    return { kind: 'none' };
  }
  const remoteSha = input.remoteSha;
  if (remoteSha !== null && (await executor.isAncestor(pending.rebasedHead, remoteSha))) {
    invalidateChangesRemoteRefreshCache(undefined, pending.branch);
    await executor.text(['update-ref', `refs/remotes/origin/${pending.branch}`, remoteSha]);
    await executor.writeLastKnownRemote(pending.branch, remoteSha);
    await executor.clearPendingRestack(input.pendingPath);
    return { kind: 'finalized', result: completedRestackResult(pending, remoteSha) };
  }
  await rollbackAfterPushFailure(executor, pending.originalHead, pending.rebasedHead);
  await executor.clearPendingRestack(input.pendingPath);
  return { kind: 'rolled_back', originalHead: pending.originalHead };
}

type RemoteBranchInspection =
  | { kind: 'ok'; sha: string }
  | { kind: 'missing' }
  | { kind: 'failed' };

async function inspectRemoteBranch(
  executor: WorktreeGitExecutorInternal,
  branch: string
): Promise<RemoteBranchInspection> {
  assertBranch(branch);
  const result = await executor.exec(
    ['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    NETWORK_GIT_TIMEOUT_MS
  );
  if (result.exitCode === 0 && result.terminationReason === undefined) {
    const sha = await executor.tryResolve(`refs/remotes/origin/${branch}`);
    return sha === null ? { kind: 'failed' } : { kind: 'ok', sha };
  }
  if (isMissingRemoteRef(result)) return { kind: 'missing' };
  return { kind: 'failed' };
}

async function effectiveSyncBase(
  executor: WorktreeGitExecutorInternal,
  finalHead: string,
  baseBranch: string | null,
  upstreamSha: string | undefined
): Promise<{ baseBranch: string | null; baseSha: string | null }> {
  if (baseBranch === null) return { baseBranch: null, baseSha: null };
  const baseRef = await executor.tryResolve(`refs/remotes/origin/${baseBranch}`);
  if (baseRef === null) return { baseBranch: null, baseSha: null };
  const candidate = await executor.mergeBase(finalHead, baseRef);
  if (candidate === null) return { baseBranch: null, baseSha: null };
  if (upstreamSha === undefined) return { baseBranch, baseSha: candidate };
  const boundary = await executor.tryResolve(upstreamSha);
  if (boundary === null) return { baseBranch: null, baseSha: null };
  // A boundary that is no longer in HEAD means Sync accepted an own-remote
  // rewrite, so the new base is the only truthful one.
  if (!(await executor.isAncestor(boundary, finalHead))) {
    return { baseBranch, baseSha: candidate };
  }
  // Candidate must not regress behind the recorded parent boundary.
  if (await executor.isAncestor(boundary, candidate)) {
    return { baseBranch, baseSha: candidate };
  }
  return { baseBranch: null, baseSha: null };
}

export type SyncOptions = {
  /** The branch the route expects; HEAD must be on it. */
  expectedBranch?: string;
};

export async function runWorktreeSync(
  executor: WorktreeGitExecutorInternal,
  request: { baseBranch?: string; upstreamSha?: string },
  options: SyncOptions = {}
): Promise<WorktreeBranchOperationResult> {
  invalidateChangesRemoteRefreshCache(executor.directory);
  try {
    return await runWorktreeSyncBody(executor, request, options);
  } finally {
    invalidateChangesRemoteRefreshCache(executor.directory);
  }
}

async function runWorktreeSyncBody(
  executor: WorktreeGitExecutorInternal,
  request: { baseBranch?: string; upstreamSha?: string },
  options: SyncOptions = {},
  prefetched?: SyncPrefetch
): Promise<WorktreeBranchOperationResult> {
  let branch: string;
  let originalHead: string;
  let previousDurable: string | null;
  let remoteSha: string;
  let baseFetch: RemoteFetch | undefined;
  if (prefetched === undefined) {
    const preflight = await readPreflight(executor);
    const pendingRestack = preflight.pendingRestack;
    const pendingRestackPath = preflight.pendingRestackPath;
    if (preflight.branch === null) {
      return refused('sync', null, 'branch_mismatch', 'HEAD is detached', {
        headSha: preflight.headSha ?? '0'.repeat(40),
      });
    }
    branch = preflight.branch;
    if (preflight.headSha === null) {
      throw new WorktreeGitError('Unknown git revision HEAD');
    }
    originalHead = preflight.headSha;
    if (options.expectedBranch !== undefined && options.expectedBranch !== branch) {
      return refused(
        'sync',
        branch,
        'branch_mismatch',
        `The worktree is on ${branch}, not ${options.expectedBranch}`,
        { headSha: originalHead }
      );
    }
    if (preflight.dirty) {
      return refused(
        'sync',
        branch,
        'dirty_worktree',
        'Commit or discard the worktree changes before syncing the branch',
        { headSha: originalHead }
      );
    }
    if (preflight.rebaseInProgress) {
      return refused('sync', branch, 'rebase_in_progress', 'A rebase is already in progress', {
        headSha: originalHead,
      });
    }

    previousDurable = await executor.resolveLastKnownRemote(branch);
    const requestedBaseBranch = request.baseBranch ?? null;
    const fetches = await executor.fetchBranches(
      requestedBaseBranch === null ? [branch] : [branch, requestedBaseBranch]
    );
    const ownFetch = fetches.get(branch);
    if (ownFetch?.kind === 'failed') {
      throw new WorktreeGitError(
        `git fetch origin ${branch} failed: ${ownFetch.message}`,
        'git_network_failed',
        true
      );
    }
    const resolvedRemote =
      ownFetch?.kind === 'missing'
        ? null
        : await executor.tryResolve(`refs/remotes/origin/${branch}`);
    const reconciled = await reconcilePendingRestack(executor, {
      pending: pendingRestack,
      pendingPath: pendingRestackPath,
      branch,
      currentHead: originalHead,
      remoteSha: resolvedRemote,
    });
    if (reconciled.kind === 'finalized') return reconciled.result;
    if (reconciled.kind === 'rolled_back') originalHead = reconciled.originalHead;
    if (resolvedRemote === null) {
      return refused(
        'sync',
        branch,
        'remote_branch_missing',
        `The remote branch origin/${branch} does not exist`,
        { previousRemoteSha: previousDurable, headSha: originalHead }
      );
    }
    remoteSha = resolvedRemote;
    baseFetch = requestedBaseBranch === null ? undefined : fetches.get(requestedBaseBranch);
  } else {
    branch = prefetched.branch;
    originalHead = prefetched.originalHead;
    previousDurable = prefetched.previousDurable;
    remoteSha = prefetched.remoteSha;
    baseFetch = prefetched.baseFetch;
  }

  let previousRemoteSha = previousDurable;
  let remoteAncestorOfHead = prefetched?.remoteAncestorOfHead;
  if (remoteSha === originalHead) remoteAncestorOfHead = true;
  if (previousRemoteSha === null) {
    if (remoteAncestorOfHead === undefined) {
      remoteAncestorOfHead = await executor.isAncestor(remoteSha, originalHead);
    }
    if (remoteAncestorOfHead) {
      previousRemoteSha = remoteSha;
      await executor.writeLastKnownRemote(branch, remoteSha);
    }
  }

  let baseBranch: string | null = request.baseBranch ?? null;
  if (baseBranch !== null) {
    const resolvedBaseFetch = baseFetch ?? (await executor.fetchBranch(baseBranch));
    if (resolvedBaseFetch.kind === 'failed') {
      throw new WorktreeGitError(
        `git fetch origin ${baseBranch} failed: ${resolvedBaseFetch.message}`,
        'git_network_failed',
        true
      );
    }
    if (resolvedBaseFetch.kind === 'missing') {
      const fallback = await executor.defaultRemoteBranch();
      if (fallback === null) {
        throw new WorktreeGitError(
          `The base branch origin/${baseBranch} does not exist and there is no default branch`,
          'git_network_failed',
          true
        );
      }
      baseBranch = fallback;
    }
  }

  // The durable ref proves nothing after HEAD was rewound, so HEAD must also contain the remote tip.
  if (previousRemoteSha === remoteSha) {
    if (remoteAncestorOfHead === undefined) {
      remoteAncestorOfHead = await executor.isAncestor(remoteSha, originalHead);
    }
    if (remoteAncestorOfHead) {
      const effective = await effectiveSyncBase(
        executor,
        originalHead,
        baseBranch,
        request.upstreamSha
      );
      return {
        status: 'unchanged',
        operation: 'sync',
        branch,
        ...effective,
        previousRemoteSha,
        remoteSha,
        headSha: originalHead,
      };
    }
  }

  if (originalHead === remoteSha || (await executor.isAncestor(originalHead, remoteSha))) {
    const reset = await executor.exec(['reset', '--hard', remoteSha]);
    if (reset.exitCode !== 0 || reset.terminationReason !== undefined) {
      throw new WorktreeGitError(
        `git reset --hard failed: ${reset.stderr.trim() || reset.stdout.trim()}`,
        'git_failed',
        false
      );
    }
    const resetHead = await executor.head();
    await executor.writeLastKnownRemote(branch, remoteSha);
    const effective = await effectiveSyncBase(executor, resetHead, baseBranch, request.upstreamSha);
    return {
      status: 'changed',
      operation: 'sync',
      branch,
      ...effective,
      previousRemoteSha,
      remoteSha,
      headSha: resetHead,
    };
  }

  const rebaseBase = previousRemoteSha ?? (await executor.mergeBase(originalHead, remoteSha));
  if (rebaseBase === null) {
    return refused(
      'sync',
      branch,
      'missing_upstream_sha',
      'There is no common commit with the remote branch to rebase from',
      { previousRemoteSha, remoteSha, headSha: originalHead }
    );
  }
  if ((await executor.tryResolve(rebaseBase)) === null) {
    return refused(
      'sync',
      branch,
      'missing_upstream_sha',
      'The last known remote commit is no longer available',
      { previousRemoteSha, remoteSha, headSha: originalHead }
    );
  }

  const command = `git rebase --onto ${remoteSha} ${rebaseBase}`;
  const rebase = await executor.exec(['rebase', '--onto', remoteSha, rebaseBase]);
  if (rebase.exitCode !== 0 || rebase.terminationReason !== undefined) {
    const files = await executor.conflictedFiles();
    await abortRebase(executor, originalHead);
    const effective = await effectiveSyncBase(
      executor,
      originalHead,
      baseBranch,
      request.upstreamSha
    );
    return {
      status: 'conflict',
      operation: 'sync',
      branch,
      ...effective,
      previousRemoteSha,
      remoteSha,
      headSha: originalHead,
      files,
      command,
      instruction: [
        `Sync of ${branch} was aborted and the branch is unchanged at ${originalHead}.`,
        `Run \`${command}\`, resolve the conflicts in ${filesForInstruction(files)}, and run the tests.`,
        `Then push normally (no force push): \`git push origin ${shellArg(`HEAD:${branch}`)}\`.`,
      ].join(' '),
    };
  }

  const syncedHead = await executor.head();
  await executor.writeLastKnownRemote(branch, remoteSha);
  const effective = await effectiveSyncBase(executor, syncedHead, baseBranch, request.upstreamSha);
  return {
    status: 'changed',
    operation: 'sync',
    branch,
    ...effective,
    previousRemoteSha,
    remoteSha,
    headSha: syncedHead,
  };
}

export type RestackOptions = {
  expectedBranch?: string;
};

function leaseRejected(output: string): boolean {
  return /(?:stale info|\[rejected\]|\(fetch first\)|non-fast-forward)/i.test(output);
}

export async function runWorktreeRestack(
  executor: WorktreeGitExecutorInternal,
  request: { baseBranch?: string; upstreamSha?: string },
  options: RestackOptions = {}
): Promise<WorktreeBranchOperationResult> {
  invalidateChangesRemoteRefreshCache(executor.directory);
  try {
    return await runWorktreeRestackBody(executor, request, options);
  } finally {
    invalidateChangesRemoteRefreshCache(executor.directory);
  }
}

async function runWorktreeRestackBody(
  executor: WorktreeGitExecutorInternal,
  request: { baseBranch?: string; upstreamSha?: string },
  options: RestackOptions = {}
): Promise<WorktreeBranchOperationResult> {
  const preflight = await readPreflight(executor);
  if (preflight.branch === null) {
    return refused('restack', null, 'branch_mismatch', 'HEAD is detached', {
      headSha: preflight.headSha ?? '0'.repeat(40),
    });
  }
  const branch = preflight.branch;
  if (preflight.headSha === null) {
    throw new WorktreeGitError('Unknown git revision HEAD');
  }
  let originalHead = preflight.headSha;
  const pendingRestack = preflight.pendingRestack;
  const pendingRestackPath = preflight.pendingRestackPath;
  if (options.expectedBranch !== undefined && options.expectedBranch !== branch) {
    return refused(
      'restack',
      branch,
      'branch_mismatch',
      `The worktree is on ${branch}, not ${options.expectedBranch}`,
      { headSha: originalHead }
    );
  }
  if (preflight.dirty) {
    return refused(
      'restack',
      branch,
      'dirty_worktree',
      'Commit or discard the worktree changes before restacking the branch',
      { headSha: originalHead }
    );
  }
  if (preflight.rebaseInProgress) {
    return refused('restack', branch, 'rebase_in_progress', 'A rebase is already in progress', {
      headSha: originalHead,
    });
  }

  // Restack only needs the current branch and target base branch. Fall back to a
  // full fetch when no default branch can be resolved from local refs first.
  let baseBranch: string | null = request.baseBranch ?? null;
  let fetches: Map<string, RemoteFetch> | undefined;
  if (baseBranch === null) {
    const localDefault = await executor.defaultRemoteBranch();
    if (localDefault === null) {
      await executor.fetchAll();
      baseBranch = await executor.defaultRemoteBranch();
    } else {
      baseBranch = localDefault;
      fetches = await executor.fetchBranches([branch, baseBranch]);
    }
  } else {
    fetches = await executor.fetchBranches([branch, baseBranch]);
  }
  const ownFetch = fetches?.get(branch);
  const baseFetch =
    fetches === undefined || baseBranch === null ? undefined : fetches.get(baseBranch);
  if (ownFetch?.kind === 'failed') {
    throw new WorktreeGitError(
      `git fetch origin failed: ${ownFetch.message}`,
      'git_network_failed',
      true
    );
  }
  if (baseFetch?.kind === 'failed') {
    throw new WorktreeGitError(
      `git fetch origin failed: ${baseFetch.message}`,
      'git_network_failed',
      true
    );
  }
  const remoteSha =
    ownFetch?.kind === 'missing'
      ? null
      : await executor.tryResolve(`refs/remotes/origin/${branch}`);
  const reconciled = await reconcilePendingRestack(executor, {
    pending: pendingRestack,
    pendingPath: pendingRestackPath,
    branch,
    currentHead: originalHead,
    remoteSha,
  });
  if (reconciled.kind === 'finalized') return reconciled.result;
  if (reconciled.kind === 'rolled_back') originalHead = reconciled.originalHead;
  if (remoteSha === null) {
    return refused(
      'restack',
      branch,
      'remote_branch_missing',
      `The remote branch origin/${branch} does not exist`,
      { headSha: originalHead }
    );
  }

  const previousDurable = await executor.resolveLastKnownRemote(branch);
  const unseen = await executor.exec(['rev-list', '--count', `HEAD..${remoteSha}`]);
  const unseenCount = unseen.exitCode === 0 ? Number(unseen.stdout.trim()) : Number.NaN;
  if (!Number.isSafeInteger(unseenCount) || unseenCount < 0) {
    throw new WorktreeGitError('Unable to compare the branch with origin');
  }
  if (unseenCount > 0) {
    // Bring in commits this worktree has not seen before ever force-pushing over
    // them. Sync is safe (no force push), and the caller must not claim the
    // branch was restacked onto the new base.
    invalidateChangesRemoteRefreshCache(executor.directory);
    try {
      const synced = await runWorktreeSyncBody(executor, request, options, {
        branch,
        originalHead,
        previousDurable,
        remoteSha,
        remoteAncestorOfHead: false,
        ...(request.baseBranch !== undefined && baseFetch !== undefined ? { baseFetch } : {}),
      });
      return { ...synced, operation: 'sync' };
    } finally {
      invalidateChangesRemoteRefreshCache(executor.directory);
    }
  }

  if (baseBranch === null) {
    return refused(
      'restack',
      branch,
      'remote_branch_missing',
      'No base branch was provided and no default branch exists',
      { previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }
  if (baseFetch?.kind === 'missing') {
    return refused(
      'restack',
      branch,
      'remote_branch_missing',
      `The base branch origin/${baseBranch} does not exist`,
      { baseBranch, previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }
  const newBaseRef = `refs/remotes/origin/${baseBranch}`;
  const newBaseSha = await executor.tryResolve(newBaseRef);
  if (newBaseSha === null) {
    return refused(
      'restack',
      branch,
      'remote_branch_missing',
      `The base branch origin/${baseBranch} does not exist`,
      { baseBranch, previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }

  if (request.upstreamSha === undefined) {
    return refused(
      'restack',
      branch,
      'missing_upstream_sha',
      'Restack requires the parent commit to replay from',
      { baseBranch, previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }
  const upstreamSha = await executor.tryResolve(request.upstreamSha);
  if (upstreamSha === null) {
    return refused(
      'restack',
      branch,
      'missing_upstream_sha',
      `The upstream commit ${request.upstreamSha} is not available`,
      { baseBranch, previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }
  if (!(await executor.isAncestor(upstreamSha, originalHead))) {
    return refused(
      'restack',
      branch,
      'missing_upstream_sha',
      `The upstream commit ${upstreamSha} is not an ancestor of ${branch}`,
      { baseBranch, previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }

  if (pendingRestackPath === null) {
    throw new WorktreeGitError(
      'Unable to resolve the pending restack state path',
      'git_failed',
      false
    );
  }
  if (previousDurable === null) {
    // This worktree has seen all remote commits (`unseenCount` is 0), so the
    // current remote tip is a safe last-reconciled baseline.
    await executor.writeLastKnownRemote(branch, remoteSha);
  }

  const command = `git rebase --onto ${shellArg(`origin/${baseBranch}`)} ${upstreamSha}`;
  const rebase = await executor.exec(['rebase', '--onto', newBaseSha, upstreamSha]);
  if (rebase.exitCode !== 0 || rebase.terminationReason !== undefined) {
    const files = await executor.conflictedFiles();
    await abortRebase(executor, originalHead);
    return {
      status: 'conflict',
      operation: 'restack',
      branch,
      baseBranch,
      baseSha: newBaseSha,
      previousRemoteSha: previousDurable ?? remoteSha,
      remoteSha,
      headSha: originalHead,
      files,
      command,
      instruction: [
        `Restack of ${branch} was aborted and the branch is unchanged at ${originalHead}.`,
        `Run \`${command}\`, resolve the conflicts in ${filesForInstruction(files)}, and run the tests.`,
        `Then force-push with the lease: \`git push ${shellArg(`--force-with-lease=refs/heads/${branch}:${remoteSha}`)} origin ${shellArg(`HEAD:refs/heads/${branch}`)}\`.`,
      ].join(' '),
    };
  }

  const rebasedHead = await executor.head();
  if (rebasedHead === originalHead) {
    const currentBase = await executor.mergeBase(rebasedHead, newBaseSha);
    return {
      status: 'unchanged',
      operation: 'restack',
      branch,
      baseBranch,
      baseSha: currentBase,
      previousRemoteSha: previousDurable ?? remoteSha,
      remoteSha,
      headSha: originalHead,
    };
  }

  const pending: PendingRestack = {
    version: PENDING_RESTACK_VERSION,
    branch,
    originalHead,
    rebasedHead,
    remoteSha,
    baseBranch,
    baseSha: newBaseSha,
    previousRemoteSha: previousDurable,
  };
  try {
    await executor.writePendingRestack(pendingRestackPath, pending);
  } catch (error) {
    await rollbackAfterPushFailure(executor, originalHead, rebasedHead);
    if (error instanceof WorktreeGitError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorktreeGitError(
      `Unable to persist pending restack state: ${detail}`,
      'git_failed',
      false
    );
  }

  // The lease is the freshly fetched remote tip. It is only used after proving
  // above that origin/<branch> had no commits this worktree had not seen.
  const destination = `refs/heads/${branch}`;
  const push = await executor.exec(
    ['push', `--force-with-lease=${destination}:${remoteSha}`, 'origin', `HEAD:${destination}`],
    NETWORK_GIT_TIMEOUT_MS
  );
  if (push.exitCode !== 0 || push.terminationReason !== undefined) {
    const output = `${push.stderr}\n${push.stdout}`;
    if (push.terminationReason === undefined && leaseRejected(output)) {
      await rollbackAfterPushFailure(executor, originalHead, rebasedHead);
      await executor.clearPendingRestack(pendingRestackPath);
      return refused(
        'restack',
        branch,
        'lease_rejected',
        `The remote branch ${branch} changed while restacking; the local branch was restored`,
        {
          baseBranch,
          baseSha: newBaseSha,
          previousRemoteSha: previousDurable ?? remoteSha,
          remoteSha,
          headSha: originalHead,
        }
      );
    }

    // A timeout, abort, dropped connection or 5xx may have reached the remote.
    // Inspect the remote branch before deciding whether the local rewrite can
    // be rolled back.
    const inspection = await inspectRemoteBranch(executor, branch);
    if (inspection.kind === 'failed') {
      const pushFailure = push.stderr.trim() || push.stdout.trim();
      throw new WorktreeGitError(
        `Unable to verify remote branch state after git push failed: ${pushFailure}`,
        'operation_outcome_unknown',
        false
      );
    }
    if (inspection.kind === 'missing') {
      await rollbackAfterPushFailure(executor, originalHead, rebasedHead);
      await executor.clearPendingRestack(pendingRestackPath);
      return refused(
        'restack',
        branch,
        'remote_branch_missing',
        `The remote branch origin/${branch} no longer exists; the local branch was restored`,
        {
          baseBranch,
          baseSha: newBaseSha,
          previousRemoteSha: previousDurable ?? remoteSha,
          remoteSha: null,
          headSha: originalHead,
        }
      );
    }
    const pushedTip = inspection.sha;
    if (pushedTip === rebasedHead || (await executor.isAncestor(rebasedHead, pushedTip))) {
      invalidateChangesRemoteRefreshCache(undefined, branch);
      await executor.text(['update-ref', `refs/remotes/origin/${branch}`, pushedTip]);
      await executor.writeLastKnownRemote(branch, pushedTip);
      await executor.clearPendingRestack(pendingRestackPath);
      return {
        status: 'changed',
        operation: 'restack',
        branch,
        baseBranch,
        baseSha: newBaseSha,
        previousRemoteSha: previousDurable ?? remoteSha,
        remoteSha: pushedTip,
        headSha: rebasedHead,
      };
    }
    await rollbackAfterPushFailure(executor, originalHead, rebasedHead);
    await executor.clearPendingRestack(pendingRestackPath);
    if (inspection.sha === remoteSha) {
      throw new WorktreeGitError(
        `git push --force-with-lease failed: ${push.stderr.trim() || push.stdout.trim()}`,
        'git_network_failed',
        true
      );
    }
    return refused(
      'restack',
      branch,
      'lease_rejected',
      `The remote branch ${branch} changed while restacking; the local branch was restored`,
      {
        baseBranch,
        baseSha: newBaseSha,
        previousRemoteSha: previousDurable ?? remoteSha,
        remoteSha: inspection.sha,
        headSha: originalHead,
      }
    );
  }

  // The force-push replaced origin/<branch>; a stacked worktree compares
  // against it from a different directory, so evict it everywhere before the
  // durable-ref write can fail.
  invalidateChangesRemoteRefreshCache(undefined, branch);
  await executor.writeLastKnownRemote(branch, rebasedHead);
  await executor.clearPendingRestack(pendingRestackPath);
  return {
    status: 'changed',
    operation: 'restack',
    branch,
    baseBranch,
    baseSha: newBaseSha,
    previousRemoteSha: previousDurable ?? remoteSha,
    remoteSha: rebasedHead,
    headSha: rebasedHead,
  };
}

export type ChangesRemoteRefresh = {
  /** The request to capture, with `baseRef` pointing at the branch actually compared. */
  request: { baseRef?: string };
  baseRefFallback?: { requested: string; used: string };
};

function remoteBranchFromRef(ref: string): string | null {
  if (ref.startsWith('refs/remotes/origin/')) {
    return ref.slice('refs/remotes/origin/'.length);
  }
  if (ref.startsWith('origin/')) return ref.slice('origin/'.length);
  return null;
}

/**
 * Refresh the base branch the Changes panel compares. A missing base branch
 * falls back to the default branch; other fetch failures are retryable errors.
 */
async function resolveChangesRemoteRefresh(
  executor: WorktreeGitExecutorInternal,
  baseBranch: string
): Promise<ChangesRemoteResolution> {
  const base = await executor.fetchBranch(baseBranch);
  if (base.kind === 'failed') {
    throw new WorktreeGitError(
      `git fetch origin ${baseBranch} failed: ${base.message}`,
      'git_network_failed',
      true
    );
  }
  if (base.kind === 'missing') {
    const fallback = await executor.defaultRemoteBranch();
    if (fallback === null) {
      throw new WorktreeGitError(
        `The base branch origin/${baseBranch} does not exist and there is no default branch`,
        'git_network_failed',
        true
      );
    }
    return { kind: 'fallback', branch: fallback };
  }
  return { kind: 'ok' };
}

export async function refreshChangesRemotes(
  executor: WorktreeGitExecutorInternal,
  request: { baseRef?: string }
): Promise<ChangesRemoteRefresh> {
  if (request.baseRef === undefined) {
    return { request };
  }
  const baseBranch = remoteBranchFromRef(request.baseRef);
  if (baseBranch === null || baseBranch === 'HEAD') {
    return { request };
  }
  assertBranch(baseBranch);
  const directory = canonicalDirectory(executor.directory);
  const key = changesRemoteCacheKey(directory, baseBranch);
  const cached = readChangesRemoteCache(key, executor.now());
  let resolution: ChangesRemoteResolution;
  if (cached !== undefined) {
    resolution = cached;
  } else {
    const coalescable = executor.signal === undefined;
    const existing = coalescable ? changesRemoteInFlight.get(key) : undefined;
    // A branch-scoped invalidation may not know that this in-flight request
    // will fall back to the invalidated branch, so never coalesce post-invalidation
    // callers with a fetch that started before the invalidation.
    const inFlight = existing?.find(
      entry =>
        entry.coalescable &&
        !entry.invalidated &&
        entry.branchInvalidationEpoch === changesRemoteBranchInvalidationEpoch
    );
    if (inFlight !== undefined) {
      resolution = await inFlight.resolution;
    } else {
      const entry: ChangesRemoteInFlight = {
        directory,
        branch: baseBranch,
        coalescable,
        invalidated: false,
        generation: nextChangesRemoteGeneration++,
        branchInvalidationEpoch: changesRemoteBranchInvalidationEpoch,
        resolution: Promise.resolve({ kind: 'ok' }),
      };
      addInFlightChangesRemote(key, entry);
      entry.resolution = (async () => {
        try {
          const result = await resolveChangesRemoteRefresh(executor, baseBranch);
          const fallbackInvalidated =
            result.kind === 'fallback' &&
            entry.branchInvalidationEpoch !== changesRemoteBranchInvalidationEpoch;
          if (!entry.invalidated && !fallbackInvalidated) {
            writeChangesRemoteCache(
              directory,
              baseBranch,
              key,
              result,
              executor.now(),
              entry.generation
            );
          }
          return result;
        } finally {
          removeInFlightChangesRemote(key, entry);
        }
      })();
      resolution = await entry.resolution;
    }
  }
  if (resolution.kind === 'fallback') {
    const effectiveBaseRef = `refs/remotes/origin/${resolution.branch}`;
    return {
      request: { ...request, baseRef: effectiveBaseRef },
      baseRefFallback: { requested: request.baseRef, used: effectiveBaseRef },
    };
  }
  return { request: { ...request, baseRef: request.baseRef } };
}

/** Auto-commit's safe classification of a rejected push. */
export function pushFailureReason(output: string): 'remote_branch_changed' | null {
  return /(?:\[rejected\]|non-fast-forward|fetch first|updates were rejected|stale info)/i.test(
    output
  )
    ? 'remote_branch_changed'
    : null;
}
