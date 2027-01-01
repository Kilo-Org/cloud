import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { WorkspaceFailureSubtype } from '../../src/shared/wrapper-bootstrap.js';
import { selectedRuntimeCli } from '../../src/shared/runtime-distribution.js';
import {
  closePinnedDescriptor,
  createPinnedDirectoryAt,
  ensureTrustedChildDirectory,
  lstatPinnedChildAt,
  openPinnedDirectory,
  openPinnedDirectoryAtResult,
  openPinnedFileAtResult,
  openPinnedWriteFileAt,
  openTrustedFileAt,
  pinTrustedHome,
  pinnedDescriptorPath,
  pinnedDirectoryOpenFlags,
  renameTrustedEntryAt,
  unlinkPinnedEntryAt,
  unlinkTrustedFileAt,
} from './control-plane/sandbox-files.js';
import {
  createWorkloadSpawn,
  grantWorkloadReadAccess,
  separatesFromWrapper,
  WORKLOAD_HARDENED_GIT_CONFIG_ARGS,
  type WorkloadIdentity,
} from './control-plane/workload-identity.js';
import {
  MAX_RECORDED_SKIPPED_DIFFS,
  type RestoreDiffSkip,
  type RestoreSkipReason,
} from './restore-outcome.js';
import { isWithinWorkspaceRoot, routeRestoreDiffs, type RestoreRoots } from './restore-roots.js';
import {
  createSafeProcessDiagnostic,
  isTimeoutTermination,
  logToFile,
  runProcess,
} from './utils.js';

const ISOLATED_GIT_ENV: NodeJS.ProcessEnv = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_LFS_SKIP_SMUDGE: '1',
};

const STRIPPED_GIT_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXTERNAL_DIFF',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_ASKPASS',
  'GIT_ATTR_GLOBAL',
  'GIT_ATTR_SOURCE',
  'GIT_ATTR_SYSTEM',
]);

const ISOLATED_GIT_GLOBAL_ARGS = [
  '--no-pager',
  '--no-optional-locks',
  ...WORKLOAD_HARDENED_GIT_CONFIG_ARGS,
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.clean=',
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.required=false',
] as const;

function isolatedGitEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const source = env ?? process.env;
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    // GIT_CONFIG_PARAMETERS and every other GIT_CONFIG_* override would
    // circumvent the isolated config files (including a repository-defined
    // merge driver).
    if (key === 'GIT_CONFIG' || key.startsWith('GIT_CONFIG_')) continue;
    if (STRIPPED_GIT_ENV_KEYS.has(key)) continue;
    result[key] = value;
  }
  return { ...result, ...ISOLATED_GIT_ENV };
}

// Repository-local configuration that is safe to keep for patch application and
// index resets. Driver definitions (merge.*.driver, filter.*), command hooks,
// and includes stay out of the shadow configuration so selecting them from
// attributes cannot execute anything.
const SAFE_LOCAL_GIT_CONFIG_KEYS = new Set([
  'apply.ignorewhitespace',
  'core.autocrlf',
  'core.bare',
  'core.eol',
  'core.filemode',
  'core.ignorecase',
  'core.longpaths',
  'core.precomposeunicode',
  'core.protecthfs',
  'core.protectntfs',
  'core.quotepath',
  'core.repositoryformatversion',
  'core.safecrlf',
  'core.sharedrepository',
  'core.sparsecheckout',
  'core.sparsecheckoutcone',
  'core.symlinks',
]);
const SAFE_LOCAL_GIT_CONFIG_PREFIXES = ['extensions.'] as const;

const MAX_GIT_CONFIG_BYTES = 1024 * 1024;
const MAX_GIT_HEAD_BYTES = 4096;

type RestoreGitContext = {
  baseEnv: NodeJS.ProcessEnv;
  workspaceEnvs: Map<string, Promise<NodeJS.ProcessEnv>>;
  shadowDirs: string[];
  workload: WorkloadIdentity | undefined;
};

function createRestoreGitContext(
  env: NodeJS.ProcessEnv | undefined,
  workload: WorkloadIdentity | undefined
): RestoreGitContext {
  return { baseEnv: isolatedGitEnv(env), workspaceEnvs: new Map(), shadowDirs: [], workload };
}

function isolatedGitGlobalArgs(context: RestoreGitContext): string[] {
  return context.workload === undefined
    ? [...ISOLATED_GIT_GLOBAL_ARGS]
    : [...ISOLATED_GIT_GLOBAL_ARGS, '-c', 'safe.directory=*'];
}

function gitSpawnIdentity(context: RestoreGitContext): { uid?: number; gid?: number } {
  return context.workload === undefined
    ? {}
    : { uid: context.workload.uid, gid: context.workload.gid };
}

function serializeGitConfigValue(value: string): string {
  let escaped = '';
  for (const char of value) {
    if (char === '\\') escaped += '\\\\';
    else if (char === '"') escaped += '\\"';
    else if (char === '\n') escaped += '\\n';
    else if (char === '\r') escaped += '\\r';
    else if (char === '\t') escaped += '\\t';
    else if (char === '\b') escaped += '\\b';
    else escaped += char;
  }
  return `"${escaped}"`;
}

function workspaceRelativePath(workspacePath: string, target: string): string | null {
  const relative = path.relative(workspacePath, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return relative;
}

/**
 * Opens a repository metadata directory without following any symlink along
 * the path, so a process that can write the workspace cannot swap it for a
 * directory that points elsewhere between lookup and use.
 */
function openPinnedWorkspaceDirectory(workspacePath: string, target: string): number | null {
  const lexicalRoot = path.resolve(workspacePath);
  const lexicalTarget = path.resolve(lexicalRoot, target);
  const relative = workspaceRelativePath(lexicalRoot, lexicalTarget);
  if (relative !== null) {
    const roots = new Set<string>([lexicalRoot]);
    try {
      roots.add(fs.realpathSync(lexicalRoot));
    } catch {
      // Fall through to resolving the target path directly.
    }
    const input = relative.split(path.sep).join('/');
    for (const root of roots) {
      const fd = openPinnedDirectory(root, input);
      if (fd !== null) return fd;
    }
  }
  let resolved: string;
  try {
    resolved = fs.realpathSync(lexicalTarget);
  } catch {
    return null;
  }
  const root = path.parse(resolved).root;
  const relativeResolved = path.relative(root, resolved);
  return openPinnedDirectory(root, relativeResolved.split(path.sep).join('/'));
}

type PinnedMetadataFile = { ok: true; content: Buffer } | { ok: false; missing: boolean };

function readPinnedMetadataFile(
  parentFd: number,
  name: string,
  maxBytes: number
): PinnedMetadataFile {
  const opened = openPinnedFileAtResult(parentFd, name);
  if (!opened.ok) return { ok: false, missing: opened.code === 'ENOENT' };
  try {
    const stat = fs.fstatSync(opened.fd);
    if (!stat.isFile() || stat.size > maxBytes) return { ok: false, missing: false };
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const bytesRead = fs.readSync(opened.fd, buffer, offset, stat.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return { ok: true, content: buffer.subarray(0, offset) };
  } finally {
    closePinnedDescriptor(opened.fd);
  }
}

function isSafeShadowEntryName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

function listPinnedDirectory(fd: number): string[] {
  return fs.readdirSync(pinnedDescriptorPath(fd));
}

async function readSanitizedGitConfig(
  context: RestoreGitContext,
  sourceFd: number,
  name: string,
  scratchDir: string,
  signal?: AbortSignal
): Promise<string | null> {
  const pinned = readPinnedMetadataFile(sourceFd, name, MAX_GIT_CONFIG_BYTES);
  // Missing config is absent; a symlink, special file, or oversized config is
  // treated as empty so nothing outside the pinned descriptor is read.
  if (!pinned.ok) return pinned.missing ? null : '';
  const inputPath = path.join(scratchDir, `.${name}.input`);
  fs.writeFileSync(inputPath, pinned.content, { mode: 0o600 });
  try {
    const proc = Bun.spawn(
      ['git', 'config', '--file', inputPath, '--no-includes', '--null', '--list'],
      {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'ignore',
        signal,
        env: context.baseEnv,
      }
    );
    const stdout = await new Response(proc.stdout).text().catch(() => '');
    const exitCode = await proc.exited;
    signal?.throwIfAborted();
    if (exitCode !== 0) return '';
    return sanitizeGitConfigOutput(stdout);
  } finally {
    try {
      fs.rmSync(inputPath, { force: true });
    } catch {
      // best-effort cleanup
    }
  }
}

function sanitizeGitConfigOutput(stdout: string): string {
  let output = '';
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    const separator = record.indexOf('\n');
    const key = separator === -1 ? record : record.slice(0, separator);
    const value = separator === -1 ? '' : record.slice(separator + 1);
    if (!SAFE_LOCAL_GIT_CONFIG_KEYS.has(key)) {
      if (!SAFE_LOCAL_GIT_CONFIG_PREFIXES.some(prefix => key.startsWith(prefix))) continue;
    }
    const dot = key.indexOf('.');
    if (dot <= 0 || dot === key.length - 1) continue;
    const section = key.slice(0, dot);
    const variable = key.slice(dot + 1);
    if (!/^[a-z][a-z0-9-]*$/.test(section) || !/^[a-z][a-z0-9-]*$/.test(variable)) continue;
    output += `[${section}]\n\t${variable} = ${serializeGitConfigValue(value)}\n`;
  }
  return output;
}

async function createShadowGitDir(
  context: RestoreGitContext,
  workspacePath: string,
  sourceDir: string,
  options: { includeInfo: boolean; skipComm: boolean },
  signal?: AbortSignal
): Promise<string> {
  const sourceFd = openPinnedWorkspaceDirectory(workspacePath, sourceDir);
  if (sourceFd === null) {
    throw new Error('Invalid repository metadata');
  }
  // Keep the shadow outside the workload-writable workspace so the workload
  // cannot rename it and substitute configuration of its own.
  let shadowDir: string;
  try {
    shadowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-restore-git-'));
  } catch (err) {
    closePinnedDescriptor(sourceFd);
    throw err;
  }
  context.shadowDirs.push(shadowDir);
  try {
    const skip = new Set(['config', 'config.worktree']);
    if (options.includeInfo) skip.add('info');
    if (options.skipComm) skip.add('commondir');
    for (const entry of listPinnedDirectory(sourceFd)) {
      if (skip.has(entry) || !isSafeShadowEntryName(entry)) continue;
      if (entry === 'HEAD') {
        // Git validates HEAD without following symlinks, so mirror its contents.
        const head = readPinnedMetadataFile(sourceFd, entry, MAX_GIT_HEAD_BYTES);
        if (!head.ok) throw new Error('Invalid repository metadata');
        fs.writeFileSync(path.join(shadowDir, entry), head.content);
        continue;
      }
      const child = lstatPinnedChildAt(sourceFd, entry);
      if (!child.ok) {
        if (child.code === 'ENOENT') continue;
        throw new Error('Invalid repository metadata');
      }
      if (child.stat.isSymbolicLink()) throw new Error('Invalid repository metadata');
      fs.symlinkSync(path.join(sourceDir, entry), path.join(shadowDir, entry));
    }
    const config = await readSanitizedGitConfig(context, sourceFd, 'config', shadowDir, signal);
    fs.writeFileSync(path.join(shadowDir, 'config'), config ?? '');
    const worktreeConfig = await readSanitizedGitConfig(
      context,
      sourceFd,
      'config.worktree',
      shadowDir,
      signal
    );
    if (worktreeConfig !== null) {
      fs.writeFileSync(path.join(shadowDir, 'config.worktree'), worktreeConfig);
    }
    if (options.includeInfo) {
      const shadowInfoDir = path.join(shadowDir, 'info');
      fs.mkdirSync(shadowInfoDir);
      const sourceInfoDir = path.join(sourceDir, 'info');
      const openedInfo = openPinnedDirectoryAtResult(sourceFd, 'info');
      if (openedInfo.ok) {
        try {
          for (const entry of listPinnedDirectory(openedInfo.fd)) {
            if (entry === 'attributes' || !isSafeShadowEntryName(entry)) continue;
            const infoChild = lstatPinnedChildAt(openedInfo.fd, entry);
            if (!infoChild.ok) {
              if (infoChild.code === 'ENOENT') continue;
              throw new Error('Invalid repository metadata');
            }
            if (infoChild.stat.isSymbolicLink()) continue;
            fs.symlinkSync(path.join(sourceInfoDir, entry), path.join(shadowInfoDir, entry));
          }
        } finally {
          closePinnedDescriptor(openedInfo.fd);
        }
      }
    }
  } catch (err) {
    fs.rmSync(shadowDir, { recursive: true, force: true });
    const index = context.shadowDirs.indexOf(shadowDir);
    if (index >= 0) context.shadowDirs.splice(index, 1);
    throw err;
  } finally {
    closePinnedDescriptor(sourceFd);
  }
  if (context.workload !== undefined) {
    await grantShadowTreeAccess(context.workload, shadowDir);
  }
  return shadowDir;
}

/**
 * Grants the workload group read/traverse access to the wrapper-owned shadow
 * git metadata without giving it write access. Symlinks point at the workspace
 * under the workload's own ownership and are left untouched.
 */
async function grantShadowTreeAccess(workload: WorkloadIdentity, directory: string): Promise<void> {
  await grantWorkloadReadAccess(workload, directory);
  for (const entry of fs.readdirSync(directory)) {
    const child = path.join(directory, entry);
    const stat = fs.lstatSync(child);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      await grantShadowTreeAccess(workload, child);
    } else if (stat.isFile()) {
      await grantWorkloadReadAccess(workload, child, directory);
    }
  }
}

/**
 * Points git at shadow git directories whose configuration contains only safe
 * repository settings and whose info directories omit attributes. Repository
 * driver definitions in `.git/config`/`config.worktree` and `.git/info/attributes`
 * therefore cannot run during patch application or index resets.
 */
async function prepareIsolatedGitWorkspace(
  context: RestoreGitContext,
  workspacePath: string,
  signal?: AbortSignal
): Promise<NodeJS.ProcessEnv> {
  signal?.throwIfAborted();
  const probe = Bun.spawn(
    [
      'git',
      ...isolatedGitGlobalArgs(context),
      'rev-parse',
      '--absolute-git-dir',
      '--git-common-dir',
    ],
    {
      cwd: workspacePath,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      signal,
      env: context.baseEnv,
      ...gitSpawnIdentity(context),
    }
  );
  const stdout = await new Response(probe.stdout).text();
  const exitCode = await probe.exited;
  signal?.throwIfAborted();
  if (exitCode !== 0) return context.baseEnv;
  const [gitDirValue, commonDirValue] = stdout.split('\n').map(line => line.trim());
  if (!gitDirValue || !commonDirValue) return context.baseEnv;
  const gitDir = path.resolve(workspacePath, gitDirValue);
  const commonDir = path.resolve(workspacePath, commonDirValue);
  const indexFile = path.join(gitDir, 'index');
  if (gitDir === commonDir) {
    const shadowDir = await createShadowGitDir(
      context,
      workspacePath,
      commonDir,
      { includeInfo: true, skipComm: false },
      signal
    );
    return {
      ...context.baseEnv,
      GIT_DIR: shadowDir,
      GIT_COMMON_DIR: shadowDir,
      GIT_INDEX_FILE: indexFile,
      GIT_WORK_TREE: workspacePath,
    };
  }
  const shadowCommonDir = await createShadowGitDir(
    context,
    workspacePath,
    commonDir,
    { includeInfo: true, skipComm: false },
    signal
  );
  const shadowGitDir = await createShadowGitDir(
    context,
    workspacePath,
    gitDir,
    { includeInfo: false, skipComm: true },
    signal
  );
  return {
    ...context.baseEnv,
    GIT_DIR: shadowGitDir,
    GIT_COMMON_DIR: shadowCommonDir,
    GIT_INDEX_FILE: indexFile,
    GIT_WORK_TREE: workspacePath,
  };
}

function isolatedGitEnvForWorkspace(
  context: RestoreGitContext,
  workspacePath: string,
  signal?: AbortSignal
): Promise<NodeJS.ProcessEnv> {
  const key = path.resolve(workspacePath);
  let pending = context.workspaceEnvs.get(key);
  if (!pending) {
    pending = prepareIsolatedGitWorkspace(context, key, signal);
    context.workspaceEnvs.set(key, pending);
  }
  return pending;
}

export type { RestoreDiffSkip, RestoreSkipReason };

export type RestoreResult =
  | {
      ok: true;
      downloaded: boolean;
      imported: true;
      diffs: {
        applied: number;
        skipped: number;
        total: number;
        skippedDiffs?: RestoreDiffSkip[];
      };
    }
  | {
      ok: false;
      error: string;
      code: number | null;
      step: 'download' | 'import' | 'diffs';
      subtype?: WorkspaceFailureSubtype;
      detail?: string;
    };

type SnapshotDiff = {
  file: string;
  after?: string;
  patch?: string;
  status: string;
};

export type RestoreSessionOptions = {
  timings?: Partial<Record<'downloadMs' | 'importMs' | 'diffsMs', number>>;
  restoreFiles?: boolean;
  /** The git roots of a multi-repository route; without it every diff applies at the workspace path. */
  roots?: RestoreRoots;
  /** Unprivileged workload identity to drop to for import and workspace git commands. */
  workload?: WorkloadIdentity;
  env?: NodeJS.ProcessEnv;
  importTimeoutMs?: number;
  importTerminationGraceMs?: number;
  downloadTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxSnapshotBytes?: number;
  signal?: AbortSignal;
};

const KILO_IMPORT_TIMEOUT_MS = 120_000;
const KILO_DOWNLOAD_TIMEOUT_MS = 120_000;
const KILO_DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const MAX_SESSION_EXPORT_BYTES = 1024 * 1024 * 1024;
const MAX_EMPTY_SNAPSHOT_BYTES = 1_024;
const SNAPSHOT_VALIDATION_CHUNK_BYTES = 64 * 1024;
// Targeted sanitization: clamp negative token counts on the only fields that
// carry them, without walking huge `.sessionDiff`, message-summary, or
// tool-output payloads. The type guards keep the filter total so non-object
// JSON passes through unchanged instead of producing empty output that
// sanitizeSnapshotWithJq would mistake for success and rename (0 bytes) over a
// user-supplied --file snapshot. Transient lifecycle parts are dropped in the
// same pass: they leak into durable session history when snapshot progress
// cleanup fails, and toModelMessages copies part.metadata into providerOptions
// where AI SDK rejects string values under providerOptions.kilocode.lifecycle.
const JQ_SANITIZE_SNAPSHOT_FILTER = [
  'def sanitize_tokens: if (type == "object") and ((.tokens? | type) == "object") then .tokens |= walk(if (type == "number") and . < 0 then 0 else . end) else . end;',
  'def sanitize_part: if (type == "object") and ((.metadata["kilocode.lifecycle"]? // null) == "transient") then empty else sanitize_tokens end;',
  'def sanitize_message: if (type == "object") then (if (.info | type) == "object" then .info |= sanitize_tokens else . end) | (if (.parts | type) == "array" then .parts |= map(sanitize_part) else . end) else . end;',
  'def sanitize_session: if (type == "object") then (if (.info | type) == "object" then .info |= sanitize_tokens else . end) | (if (.messages | type) == "array" then .messages |= map(sanitize_message) else . end) | (if (.subagents | type) == "array" then .subagents |= map(sanitize_session) else . end) else . end;',
  'sanitize_session',
].join(' ');

// The jq pass already parses the whole snapshot, so it also emits the small
// top-level metadata block the restore guardrail needs. This avoids a second
// full-file JavaScript JSON scan before sanitization. Duplicate top-level keys
// and canonical-empty boundary checks are confirmed by the streaming validator
// only for the tiny empty-candidate case, where the exact field set matters.
const JQ_SNAPSHOT_METADATA_FILTER = [
  'if type == "object" then',
  '{isObject: true, id: (if ((.info | type) == "object") and ((.info.id | type) == "string") then .info.id else null end), emptyCandidate: (((.info | type) == "object") and (.info == {}) and has("messages") and (.messages == []) and has("sessionDiff") and (.sessionDiff == []) and ((has("subagents") | not) or (.subagents == [])) and ((keys_unsorted | map(select(. != "info" and . != "messages" and . != "sessionDiff" and . != "subagents")) | length) == 0))}',
  'else {isObject: false, id: null, emptyCandidate: false} end',
].join(' ');

type SnapshotJqMetadata = {
  isObject: boolean;
  infoId?: string;
  emptyCandidate: boolean;
};

type JqMetadataValidator = (metadata: SnapshotJqMetadata) => boolean | Promise<boolean>;

function log(msg: string): void {
  const message = `restore-session: ${msg}`;
  console.error(message);
  logToFile(message);
}

function fail(
  error: string,
  code: number | null,
  step: Extract<RestoreResult, { ok: false }>['step'],
  subtype?: WorkspaceFailureSubtype,
  detail?: string
): Extract<RestoreResult, { ok: false }> {
  return {
    ok: false,
    error,
    code,
    step,
    ...(subtype ? { subtype } : {}),
    ...(detail ? { detail } : {}),
  };
}

function classifyDownloadFailure(
  callerSignal: AbortSignal | undefined,
  idleSignal: AbortSignal,
  timeoutSignal: AbortSignal,
  idleTimeoutMs: number,
  downloadTimeoutMs: number
): Extract<RestoreResult, { ok: false }> {
  if (callerSignal?.aborted) {
    log('snapshot download aborted');
    return fail('snapshot download failed', null, 'download');
  }
  if (idleSignal.aborted) {
    log(`snapshot download stalled idleTimeoutMs=${idleTimeoutMs}`);
    return fail('snapshot download stalled', null, 'download');
  }
  if (timeoutSignal.aborted) {
    log(`snapshot download timed out timeoutMs=${downloadTimeoutMs}`);
    return fail('snapshot download timed out', null, 'download');
  }
  log('snapshot download failed');
  return fail('snapshot download failed', null, 'download');
}

function tryUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
    log('cleaned up temp file');
  } catch {
    // temp file may not exist yet
  }
}

function resolveKilocodeToken(env: NodeJS.ProcessEnv): string | undefined {
  if (env.KILOCODE_TOKEN) {
    return env.KILOCODE_TOKEN;
  }

  const tokenFile = env.KILOCODE_TOKEN_FILE;
  if (!tokenFile) {
    return undefined;
  }

  return fs.readFileSync(tokenFile, 'utf8').replace(/[\r\n]+$/, '');
}

export async function seedSessionIngestRegistration(
  kiloSessionId: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  options: { workload?: WorkloadIdentity } = {}
): Promise<void> {
  signal?.throwIfAborted();
  if (
    kiloSessionId.length === 0 ||
    kiloSessionId.length > 128 ||
    /[^A-Za-z0-9_-]/.test(kiloSessionId)
  ) {
    throw new Error('Invalid Kilo session ID for ingest registration');
  }
  const dataHome = env.XDG_DATA_HOME;
  if (
    !dataHome ||
    !path.isAbsolute(dataHome) ||
    ['\0', '\r', '\n'].some(char => dataHome.includes(char))
  ) {
    throw new Error('Ingest registration requires an explicit absolute XDG_DATA_HOME');
  }

  const workload =
    options.workload !== undefined && separatesFromWrapper(options.workload)
      ? options.workload
      : undefined;
  const owner =
    workload !== undefined && process.getuid?.() === 0
      ? { uid: workload.uid, gid: workload.gid }
      : undefined;
  const allowedUid = workload?.uid;
  const resolvedDataHome = path.resolve(dataHome);
  const directory = path.join(resolvedDataHome, 'kilo', 'storage', 'session_share');
  const home =
    env.HOME !== undefined && env.HOME.length > 0 ? path.resolve(env.HOME) : workload?.home;
  const resolvedHome = home === undefined ? undefined : path.resolve(home);
  const pinRoot =
    resolvedHome !== undefined &&
    (resolvedDataHome === resolvedHome || resolvedDataHome.startsWith(`${resolvedHome}${path.sep}`))
      ? resolvedHome
      : resolvedDataHome;
  const segments = [
    ...path
      .relative(pinRoot, resolvedDataHome)
      .split(path.sep)
      .filter(segment => segment.length > 0),
    'kilo',
    'storage',
    'session_share',
  ];
  await fs.promises.mkdir(resolvedDataHome, { recursive: true, mode: 0o700 });
  signal?.throwIfAborted();
  const chainFds: number[] = [];
  try {
    const dataHomePin = pinTrustedHome(pinRoot, allowedUid === undefined ? {} : { allowedUid });
    chainFds.push(dataHomePin.fd);
    let parentFd = dataHomePin.fd;
    let parentPath = dataHomePin.path;
    for (const segment of segments) {
      const childFd = ensureTrustedChildDirectory(parentFd, segment, {
        lexicalParent: parentPath,
        ...(allowedUid === undefined ? {} : { allowedUid }),
      });
      parentFd = childFd;
      parentPath = path.join(parentPath, segment);
      chainFds.push(childFd);
    }
    const directoryFd = parentFd;
    const temporaryName = `.${kiloSessionId}.${crypto.randomUUID()}.tmp`;
    const fileFd = openTrustedFileAt(directoryFd, temporaryName, {
      mode: 'write',
      createMode: 0o600,
      lexicalParent: directory,
      ...(allowedUid === undefined ? {} : { allowedUid }),
    });
    try {
      try {
        signal?.throwIfAborted();
        fs.writeFileSync(
          fileFd,
          JSON.stringify({
            id: kiloSessionId,
            ingestPath: `/api/session/${kiloSessionId}/ingest`,
          }),
          { encoding: 'utf8' }
        );
        signal?.throwIfAborted();
        if (owner !== undefined) fs.fchownSync(fileFd, owner.uid, owner.gid);
      } finally {
        fs.closeSync(fileFd);
      }
      signal?.throwIfAborted();
      renameTrustedEntryAt(directoryFd, temporaryName, directoryFd, `${kiloSessionId}.json`);
    } finally {
      try {
        unlinkTrustedFileAt(directoryFd, temporaryName, { lexicalParent: directory });
      } catch {
        // The temporary file may already have been renamed or not created.
      }
    }
    if (owner !== undefined) {
      for (const fd of chainFds) fs.fchownSync(fd, owner.uid, owner.gid);
    }
  } finally {
    for (let index = chainFds.length - 1; index >= 0; index -= 1) {
      closePinnedDescriptor(chainFds[index]);
    }
  }
}

type SnapshotInfoValidation = 'valid' | 'empty' | 'missing' | 'invalid';
type SnapshotInfoValidationResult = {
  validation: SnapshotInfoValidation;
  infoId?: string;
  depthExceeded?: boolean;
};

async function resolveDownloadedSnapshotMetadata(
  metadata: SnapshotJqMetadata,
  snapshotPath: string,
  bytesWritten: number,
  signal?: AbortSignal
): Promise<SnapshotInfoValidationResult> {
  if (!metadata.isObject) return { validation: 'invalid' };
  if (metadata.infoId !== undefined) {
    return { validation: 'valid', infoId: metadata.infoId };
  }
  if (metadata.emptyCandidate && bytesWritten <= MAX_EMPTY_SNAPSHOT_BYTES) {
    return validateSnapshotInfoId(snapshotPath, bytesWritten, signal);
  }
  return { validation: 'missing' };
}

function validateDownloadedSnapshotMetadata(
  validation: SnapshotInfoValidationResult,
  kiloSessionId: string,
  bytesWritten: number
): Extract<RestoreResult, { ok: false }> | null {
  log(
    `snapshot metadata validated status=${validation.validation} expectedKiloSessionId=${kiloSessionId} snapshotInfoId=${validation.infoId ?? '(missing)'} idMatchesExpected=${validation.infoId === kiloSessionId} bytes=${bytesWritten}`
  );
  if (validation.validation === 'invalid') {
    log('snapshot is not valid JSON before info.id metadata');
    return fail(`snapshot is not valid JSON (${bytesWritten} bytes)`, null, 'download');
  }
  if (validation.validation === 'empty') {
    log('snapshot is an empty session export; treating it as not found');
    return fail('snapshot not found (404)', 404, 'download');
  }
  if (validation.validation === 'missing') {
    log('snapshot missing info.id — likely an error response');
    return fail(
      `snapshot missing info.id (${bytesWritten} bytes); session-ingest may have returned an error body`,
      null,
      'download'
    );
  }
  // Every outcome above returned already, so this is a well-formed export
  // of one session. Its identity must be the session that asked for it:
  // the transcript and its file diffs belong to that identity.
  if (validation.infoId !== kiloSessionId) {
    log(
      `snapshot belongs to a different session; refusing to import expectedKiloSessionId=${kiloSessionId} snapshotInfoId=${validation.infoId ?? '(missing)'} bytes=${bytesWritten}`
    );
    return fail(
      `snapshot belongs to a different session (${bytesWritten} bytes)`,
      null,
      'download'
    );
  }
  return null;
}

const NEED_CHUNK = Symbol('need-chunk');
const STRING_TOO_LONG = Symbol('string-too-long');
const MAX_JSON_DEPTH = 1_000;
const MAX_JSON_KEY_RAW_LENGTH = 128;
const MAX_JSON_INFO_ID_RAW_LENGTH = 4_096;

type JsonReader = {
  tryNext: () => string | null | typeof NEED_CHUNK;
  unread: (char: string) => void;
  drive: <T>(body: Generator<void, T, void>) => Promise<T>;
};

function createJsonReader(snapshotPath: string, signal?: AbortSignal): JsonReader {
  const buffer = Buffer.allocUnsafe(SNAPSHOT_VALIDATION_CHUNK_BYTES);
  const decoder = new TextDecoder();
  let handle: fs.promises.FileHandle | undefined;
  let chunk = '';
  let offset = 0;
  let eof = false;
  let unreadChar: string | undefined;

  // Chunks are read asynchronously so validation of a large snapshot yields to
  // the event loop between reads; each chunk is then parsed synchronously
  // character by character until it is exhausted.
  const refill = async (): Promise<void> => {
    if (!handle) {
      handle = await fs.promises.open(snapshotPath, 'r');
      signal?.throwIfAborted();
    }
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      signal?.throwIfAborted();
      if (bytesRead === 0) {
        eof = true;
        chunk = decoder.decode();
        offset = 0;
        return;
      }
      const decoded = decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
      if (decoded.length > 0) {
        chunk = decoded;
        offset = 0;
        return;
      }
    }
  };

  function tryNext(): string | null | typeof NEED_CHUNK {
    if (unreadChar !== undefined) {
      const char = unreadChar;
      unreadChar = undefined;
      return char;
    }
    if (offset >= chunk.length) {
      return eof ? null : NEED_CHUNK;
    }
    const char = chunk[offset];
    offset += 1;
    return char ?? null;
  }

  async function drive<T>(body: Generator<void, T, void>): Promise<T> {
    try {
      while (true) {
        const step = body.next();
        if (step.done) return step.value;
        await refill();
      }
    } finally {
      const openHandle = handle;
      handle = undefined;
      await openHandle?.close().catch(() => {});
    }
  }

  return {
    tryNext,
    unread(char: string): void {
      unreadChar = char;
    },
    drive,
  };
}

function isJsonWhitespace(char: string): boolean {
  return char === ' ' || char === '\n' || char === '\r' || char === '\t';
}

function* nextChar(reader: JsonReader): Generator<void, string | null, void> {
  let char = reader.tryNext();
  while (char === NEED_CHUNK) {
    yield;
    char = reader.tryNext();
  }
  return char;
}

function* nextNonWhitespace(reader: JsonReader): Generator<void, string | null, void> {
  while (true) {
    const char = yield* nextChar(reader);
    if (char === null || !isJsonWhitespace(char)) return char;
  }
}

type JsonStringResult = string | null | typeof STRING_TOO_LONG;

function* readJsonString(
  reader: JsonReader,
  options: { collect: boolean; maxRawLength?: number }
): Generator<void, JsonStringResult, void> {
  let raw = '';
  let overflowed = false;
  const maxRawLength = options.maxRawLength ?? Number.POSITIVE_INFINITY;

  const append = (piece: string): void => {
    if (!options.collect || overflowed) return;
    if (raw.length + piece.length > maxRawLength) {
      raw = '';
      overflowed = true;
      return;
    }
    raw += piece;
  };

  while (true) {
    const char = yield* nextChar(reader);
    if (char === null || char.charCodeAt(0) < 0x20) return null;
    if (char === '"') {
      if (!options.collect) return '';
      if (overflowed) return STRING_TOO_LONG;
      try {
        const value: unknown = JSON.parse(`"${raw}"`);
        return typeof value === 'string' ? value : null;
      } catch {
        return null;
      }
    }
    if (char === '\\') {
      const escaped = yield* nextChar(reader);
      if (escaped === null) return null;
      if ('"\\/bfnrt'.includes(escaped)) {
        append(`${char}${escaped}`);
        continue;
      }
      if (escaped !== 'u') return null;

      let unicodeEscape = `${char}${escaped}`;
      for (let digitIndex = 0; digitIndex < 4; digitIndex++) {
        const digit = yield* nextChar(reader);
        if (digit === null || !/^[0-9A-Fa-f]$/.test(digit)) return null;
        unicodeEscape += digit;
      }
      append(unicodeEscape);
      continue;
    }
    append(char);
  }
}

function* skipJsonLiteral(reader: JsonReader, remaining: string): Generator<void, boolean, void> {
  for (const expected of remaining) {
    if ((yield* nextChar(reader)) !== expected) return false;
  }
  const terminator = yield* nextChar(reader);
  if (terminator === null || isJsonWhitespace(terminator)) return true;
  if (terminator === ',' || terminator === '}' || terminator === ']') {
    reader.unread(terminator);
    return true;
  }
  return false;
}

type JsonNumberState =
  | 'minus'
  | 'zero'
  | 'int'
  | 'fracStart'
  | 'frac'
  | 'expStart'
  | 'expSign'
  | 'expDigits';

function isJsonNumberTerminalState(state: JsonNumberState): boolean {
  return state === 'zero' || state === 'int' || state === 'frac' || state === 'expDigits';
}

function* skipJsonNumber(reader: JsonReader, firstChar: string): Generator<void, boolean, void> {
  let state: JsonNumberState;
  if (firstChar === '-') state = 'minus';
  else if (firstChar === '0') state = 'zero';
  else if (firstChar >= '1' && firstChar <= '9') state = 'int';
  else return false;

  while (true) {
    const char = yield* nextChar(reader);
    if (state === 'minus') {
      if (char === null) return false;
      if (char === '0') state = 'zero';
      else if (char >= '1' && char <= '9') state = 'int';
      else return false;
      continue;
    }
    if (char === null || isJsonWhitespace(char)) return isJsonNumberTerminalState(state);
    if (char === ',' || char === '}' || char === ']') {
      const valid = isJsonNumberTerminalState(state);
      if (valid) reader.unread(char);
      return valid;
    }
    if (state === 'zero') {
      if (char === '.') {
        state = 'fracStart';
        continue;
      }
      if (char === 'e' || char === 'E') {
        state = 'expStart';
        continue;
      }
      return false;
    }
    if (state === 'int') {
      if (char >= '0' && char <= '9') continue;
      if (char === '.') {
        state = 'fracStart';
        continue;
      }
      if (char === 'e' || char === 'E') {
        state = 'expStart';
        continue;
      }
      return false;
    }
    if (state === 'fracStart') {
      if (char >= '0' && char <= '9') {
        state = 'frac';
        continue;
      }
      return false;
    }
    if (state === 'frac') {
      if (char >= '0' && char <= '9') continue;
      if (char === 'e' || char === 'E') {
        state = 'expStart';
        continue;
      }
      return false;
    }
    if (state === 'expStart') {
      if (char === '+' || char === '-') {
        state = 'expSign';
        continue;
      }
      if (char >= '0' && char <= '9') {
        state = 'expDigits';
        continue;
      }
      return false;
    }
    if (state === 'expSign') {
      if (char >= '0' && char <= '9') {
        state = 'expDigits';
        continue;
      }
      return false;
    }
    // expDigits
    if (char >= '0' && char <= '9') continue;
    return false;
  }
}

function* skipJsonScalar(reader: JsonReader, firstChar: string): Generator<void, boolean, void> {
  if (firstChar === 't') return yield* skipJsonLiteral(reader, 'rue');
  if (firstChar === 'f') return yield* skipJsonLiteral(reader, 'alse');
  if (firstChar === 'n') return yield* skipJsonLiteral(reader, 'ull');
  return yield* skipJsonNumber(reader, firstChar);
}

type JsonSkipResult = 'ok' | 'invalid' | 'depth_exceeded';

type JsonArrayValidation = { ok: true; empty: boolean } | { ok: false; depthExceeded?: boolean };

function* validateJsonArray(
  reader: JsonReader,
  parentDepth: number
): Generator<void, JsonArrayValidation, void> {
  const depth = parentDepth + 1;
  if (depth > MAX_JSON_DEPTH) return { ok: false, depthExceeded: true };
  const firstChar = yield* nextNonWhitespace(reader);
  if (firstChar === null) return { ok: false };
  if (firstChar === ']') return { ok: true, empty: true };
  reader.unread(firstChar);

  while (true) {
    const element = yield* skipJsonValue(reader, depth);
    if (element !== 'ok') {
      return element === 'depth_exceeded' ? { ok: false, depthExceeded: true } : { ok: false };
    }

    const separator = yield* nextNonWhitespace(reader);
    if (separator === ']') return { ok: true, empty: false };
    if (separator !== ',') return { ok: false };

    const nextValue = yield* nextNonWhitespace(reader);
    if (nextValue === null || nextValue === ']') return { ok: false };
    reader.unread(nextValue);
  }
}

function* skipJsonValue(
  reader: JsonReader,
  parentDepth: number
): Generator<void, JsonSkipResult, void> {
  // Explicit container stack keeps parsing iterative so deeply nested JSON
  // cannot exhaust the JS call stack.
  type Frame = { kind: 'object' | 'array'; depth: number; phase: number };
  const stack: Frame[] = [];
  let expectingValue = true;

  while (true) {
    if (expectingValue) {
      const depth = stack.length === 0 ? parentDepth : stack[stack.length - 1].depth;
      const firstChar = yield* nextNonWhitespace(reader);
      if (firstChar === null) return 'invalid';
      if (firstChar === '"') {
        if ((yield* readJsonString(reader, { collect: false })) === null) return 'invalid';
      } else if (firstChar === '{' || firstChar === '[') {
        const nextDepth = depth + 1;
        if (nextDepth > MAX_JSON_DEPTH) return 'depth_exceeded';
        stack.push({
          kind: firstChar === '{' ? 'object' : 'array',
          depth: nextDepth,
          phase: 0,
        });
      } else if (!(yield* skipJsonScalar(reader, firstChar))) {
        return 'invalid';
      }
      expectingValue = false;
    }

    const frame = stack[stack.length - 1];
    if (!frame) return 'ok';

    if (frame.kind === 'object') {
      if (frame.phase === 0 || frame.phase === 4) {
        const char = yield* nextNonWhitespace(reader);
        if (char === null) return 'invalid';
        if (char === '}') {
          if (frame.phase === 4) return 'invalid';
          stack.pop();
          continue;
        }
        if (char !== '"') return 'invalid';
        if ((yield* readJsonString(reader, { collect: false })) === null) return 'invalid';
        frame.phase = 1;
        continue;
      }
      if (frame.phase === 1) {
        if ((yield* nextNonWhitespace(reader)) !== ':') return 'invalid';
        frame.phase = 2;
        continue;
      }
      if (frame.phase === 2) {
        frame.phase = 3;
        expectingValue = true;
        continue;
      }
      const char = yield* nextNonWhitespace(reader);
      if (char === '}') {
        stack.pop();
        continue;
      }
      if (char !== ',') return 'invalid';
      frame.phase = 4;
      continue;
    }

    if (frame.phase === 0) {
      const char = yield* nextNonWhitespace(reader);
      if (char === null) return 'invalid';
      if (char === ']') {
        stack.pop();
        continue;
      }
      reader.unread(char);
      frame.phase = 1;
      expectingValue = true;
      continue;
    }
    if (frame.phase === 1) {
      const char = yield* nextNonWhitespace(reader);
      if (char === ']') {
        stack.pop();
        continue;
      }
      if (char !== ',') return 'invalid';
      frame.phase = 2;
      continue;
    }
    const char = yield* nextNonWhitespace(reader);
    if (char === null) return 'invalid';
    reader.unread(char);
    frame.phase = 1;
    expectingValue = true;
  }
}

type InfoObjectValidation =
  | { ok: true; infoId?: string; oversizedInfoId?: boolean; empty: boolean }
  | { ok: false; depthExceeded?: boolean };

function* validateInfoObject(
  reader: JsonReader,
  parentDepth: number
): Generator<void, InfoObjectValidation, void> {
  const depth = parentDepth + 1;
  if (depth > MAX_JSON_DEPTH) return { ok: false, depthExceeded: true };
  let infoId: string | undefined;
  let oversizedInfoId = false;
  const firstChar = yield* nextNonWhitespace(reader);
  if (firstChar === null) return { ok: false };
  if (firstChar === '}') return { ok: true, empty: true };
  reader.unread(firstChar);

  while (true) {
    if ((yield* nextNonWhitespace(reader)) !== '"') return { ok: false };
    const keyResult = yield* readJsonString(reader, {
      collect: true,
      maxRawLength: MAX_JSON_KEY_RAW_LENGTH,
    });
    if (keyResult === null || (yield* nextNonWhitespace(reader)) !== ':') return { ok: false };

    if (keyResult === 'id') {
      const idValueStart = yield* nextNonWhitespace(reader);
      if (idValueStart === null) return { ok: false };
      if (idValueStart === '"') {
        const nextInfoId = yield* readJsonString(reader, {
          collect: true,
          maxRawLength: MAX_JSON_INFO_ID_RAW_LENGTH,
        });
        if (nextInfoId === null) return { ok: false };
        if (nextInfoId === STRING_TOO_LONG) {
          infoId = undefined;
          oversizedInfoId = true;
        } else {
          infoId = nextInfoId;
          oversizedInfoId = false;
        }
      } else {
        reader.unread(idValueStart);
        const skip = yield* skipJsonValue(reader, depth);
        if (skip !== 'ok') {
          return skip === 'depth_exceeded' ? { ok: false, depthExceeded: true } : { ok: false };
        }
        infoId = undefined;
        oversizedInfoId = false;
      }
    } else {
      const skip = yield* skipJsonValue(reader, depth);
      if (skip !== 'ok') {
        return skip === 'depth_exceeded' ? { ok: false, depthExceeded: true } : { ok: false };
      }
    }

    const separator = yield* nextNonWhitespace(reader);
    if (separator === '}') return { ok: true, infoId, oversizedInfoId, empty: false };
    if (separator !== ',') return { ok: false };

    const nextMember = yield* nextNonWhitespace(reader);
    if (nextMember === null || nextMember === '}') return { ok: false };
    reader.unread(nextMember);
  }
}

async function validateSnapshotInfoId(
  snapshotPath: string,
  bytesWritten: number,
  signal?: AbortSignal
): Promise<SnapshotInfoValidationResult> {
  const reader = createJsonReader(snapshotPath, signal);
  return reader.drive(validateSnapshotInfoIdBody(reader, bytesWritten));
}

function* validateSnapshotInfoIdBody(
  reader: JsonReader,
  bytesWritten: number
): Generator<void, SnapshotInfoValidationResult, void> {
  if ((yield* nextNonWhitespace(reader)) !== '{') return { validation: 'invalid' };

  const rootDepth = 1;
  let infoId: string | undefined;
  let infoOversized = false;
  let infoIsEmpty = false;
  let messagesIsEmpty = false;
  let sessionDiffIsEmpty = false;
  let subagentsAreEmpty = true;
  let sawInfo = false;
  let sawMessages = false;
  let sawSessionDiff = false;
  let sawSubagents = false;
  let hasUnexpectedTopLevelField = false;
  const firstChar = yield* nextNonWhitespace(reader);
  if (firstChar === null) return { validation: 'invalid' };
  if (firstChar !== '}') {
    reader.unread(firstChar);

    while (true) {
      if ((yield* nextNonWhitespace(reader)) !== '"') return { validation: 'invalid' };
      const keyResult = yield* readJsonString(reader, {
        collect: true,
        maxRawLength: MAX_JSON_KEY_RAW_LENGTH,
      });
      if (keyResult === null || (yield* nextNonWhitespace(reader)) !== ':') {
        return { validation: 'invalid' };
      }
      const key = keyResult === STRING_TOO_LONG ? null : keyResult;

      if (key === 'info') {
        if (sawInfo) hasUnexpectedTopLevelField = true;
        sawInfo = true;
        const infoStart = yield* nextNonWhitespace(reader);
        if (infoStart === null) return { validation: 'invalid' };
        if (infoStart === '{') {
          const infoValidation = yield* validateInfoObject(reader, rootDepth);
          if (!infoValidation.ok) {
            return infoValidation.depthExceeded
              ? { validation: 'invalid', depthExceeded: true }
              : { validation: 'invalid' };
          }
          infoId = infoValidation.infoId;
          infoOversized = infoValidation.oversizedInfoId === true;
          infoIsEmpty = infoValidation.empty;
        } else {
          reader.unread(infoStart);
          const skip = yield* skipJsonValue(reader, rootDepth);
          if (skip !== 'ok') {
            return skip === 'depth_exceeded'
              ? { validation: 'invalid', depthExceeded: true }
              : { validation: 'invalid' };
          }
          infoId = undefined;
          infoOversized = false;
          infoIsEmpty = false;
        }
      } else if (key === 'messages' || key === 'sessionDiff' || key === 'subagents') {
        const valueStart = yield* nextNonWhitespace(reader);
        if (valueStart === null) return { validation: 'invalid' };
        let valueIsEmpty = false;
        if (valueStart === '[') {
          const arrayValidation = yield* validateJsonArray(reader, rootDepth);
          if (!arrayValidation.ok) {
            return arrayValidation.depthExceeded
              ? { validation: 'invalid', depthExceeded: true }
              : { validation: 'invalid' };
          }
          valueIsEmpty = arrayValidation.empty;
        } else {
          reader.unread(valueStart);
          const skip = yield* skipJsonValue(reader, rootDepth);
          if (skip !== 'ok') {
            return skip === 'depth_exceeded'
              ? { validation: 'invalid', depthExceeded: true }
              : { validation: 'invalid' };
          }
        }

        if (key === 'messages') {
          if (sawMessages) hasUnexpectedTopLevelField = true;
          sawMessages = true;
          messagesIsEmpty = valueIsEmpty;
        } else if (key === 'sessionDiff') {
          if (sawSessionDiff) hasUnexpectedTopLevelField = true;
          sawSessionDiff = true;
          sessionDiffIsEmpty = valueIsEmpty;
        } else {
          if (sawSubagents) hasUnexpectedTopLevelField = true;
          sawSubagents = true;
          subagentsAreEmpty = valueIsEmpty;
        }
      } else {
        const skip = yield* skipJsonValue(reader, rootDepth);
        if (skip !== 'ok') {
          return skip === 'depth_exceeded'
            ? { validation: 'invalid', depthExceeded: true }
            : { validation: 'invalid' };
        }
        hasUnexpectedTopLevelField = true;
      }

      const separator = yield* nextNonWhitespace(reader);
      if (separator === '}') break;
      if (separator !== ',') return { validation: 'invalid' };

      const nextMember = yield* nextNonWhitespace(reader);
      if (nextMember === null || nextMember === '}') return { validation: 'invalid' };
      reader.unread(nextMember);
    }
  }

  if ((yield* nextNonWhitespace(reader)) !== null) return { validation: 'invalid' };
  if (
    bytesWritten <= MAX_EMPTY_SNAPSHOT_BYTES &&
    infoId === undefined &&
    sawInfo &&
    sawMessages &&
    sawSessionDiff &&
    infoIsEmpty &&
    messagesIsEmpty &&
    sessionDiffIsEmpty &&
    subagentsAreEmpty &&
    !hasUnexpectedTopLevelField
  ) {
    return { validation: 'empty' };
  }
  if (infoId !== undefined) return { validation: 'valid', infoId };
  if (infoOversized) return { validation: 'valid' };
  return { validation: 'missing' };
}

function tokenSanitizationTempPath(snapshotPath: string): string {
  return path.join(
    path.dirname(snapshotPath),
    `.kilo-sanitized-${path.basename(snapshotPath)}-${process.pid}-${Date.now()}`
  );
}

const MAX_JQ_METADATA_BYTES = 64 * 1024;

type JqLineSplitter = {
  push: (chunk: Uint8Array) => Promise<void>;
  lineCount: () => number;
  hasExtraOutput: () => boolean;
};

// jq emits compact JSON values separated by newlines. Streaming line framing
// keeps the large sanitized snapshot out of memory while exposing the small
// trailing metadata record. Any extra output (for example multiple top-level
// JSON documents) is recorded so the caller can fall back to strict validation.
function createJqLineSplitter(
  expectedLines: number,
  onData: (line: number, data: Uint8Array) => Promise<void>,
  onLine: (line: number) => Promise<void> | void
): JqLineSplitter {
  let line = 0;
  let extra = false;
  return {
    async push(chunk: Uint8Array): Promise<void> {
      let offset = 0;
      while (offset < chunk.byteLength) {
        if (line >= expectedLines) {
          extra = true;
          return;
        }
        const newline = chunk.indexOf(0x0a, offset);
        if (newline === -1) {
          await onData(line, chunk.subarray(offset));
          return;
        }
        if (newline > offset) await onData(line, chunk.subarray(offset, newline));
        await onLine(line);
        line += 1;
        offset = newline + 1;
      }
    },
    lineCount: () => line,
    hasExtraOutput: () => extra,
  };
}

function createMetadataCollector(): {
  add: (data: Uint8Array) => void;
  parse: () => SnapshotJqMetadata | null;
} {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  return {
    add(data: Uint8Array): void {
      bytes += data.byteLength;
      if (bytes > MAX_JQ_METADATA_BYTES) throw new Error('jq metadata too large');
      chunks.push(data.slice());
    },
    parse(): SnapshotJqMetadata | null {
      if (bytes === 0) return null;
      try {
        const parsed: unknown = JSON.parse(
          Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8')
        );
        if (!isRecord(parsed)) return null;
        if (typeof parsed.isObject !== 'boolean') return null;
        if (typeof parsed.emptyCandidate !== 'boolean') return null;
        if (parsed.id !== null && typeof parsed.id !== 'string') return null;
        return {
          isObject: parsed.isObject,
          emptyCandidate: parsed.emptyCandidate,
          ...(typeof parsed.id === 'string' ? { infoId: parsed.id } : {}),
        };
      } catch {
        return null;
      }
    },
  };
}

async function runJqStreaming(
  snapshotPath: string,
  filter: string,
  sink: (chunk: Uint8Array) => Promise<void>,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv
): Promise<number | null> {
  let killProc: (() => void) | undefined;
  let procExited: Promise<number> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    signal?.throwIfAborted();
    const proc = Bun.spawn(['jq', '-c', filter, snapshotPath], {
      stdout: 'pipe',
      stderr: 'ignore',
      signal,
      env,
    });
    killProc = () => proc.kill();
    procExited = proc.exited.then(
      result => {
        killProc = undefined;
        return result;
      },
      error => {
        killProc = undefined;
        throw error;
      }
    );
    void procExited.catch(() => {});
    reader = proc.stdout.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) await sink(value);
    }
    reader = undefined;
    const exitCode = await procExited;
    signal?.throwIfAborted();
    return exitCode;
  } catch {
    signal?.throwIfAborted();
    return null;
  } finally {
    if (reader) void reader.cancel().catch(() => {});
    if (killProc) {
      try {
        killProc();
      } catch {
        // already exited
      }
    }
    if (procExited) await procExited.catch(() => {});
  }
}

const JQ_SANITIZE_AND_METADATA_FILTER = `. as $raw | ($raw | ${JQ_SANITIZE_SNAPSHOT_FILTER}), ($raw | ${JQ_SNAPSHOT_METADATA_FILTER})`;

type SanitizeWithJqOutcome = { ok: true; metadata: SnapshotJqMetadata } | { ok: false };

async function sanitizeSnapshotWithJq(
  snapshotPath: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
  validateMetadata?: JqMetadataValidator
): Promise<SanitizeWithJqOutcome> {
  const tempPath = tokenSanitizationTempPath(snapshotPath);
  let handle: fs.promises.FileHandle | undefined;
  let handleClosed = false;
  let tempCreated = false;
  try {
    signal?.throwIfAborted();
    // Open the destination before spawning jq so a filesystem failure cannot
    // leave an orphaned jq process blocked on unread stdout.
    const file = await fs.promises.open(tempPath, 'wx', 0o600);
    handle = file;
    tempCreated = true;
    const metadata = createMetadataCollector();
    const splitter = createJqLineSplitter(
      2,
      async (line, data) => {
        if (line === 0) {
          await writeAll(file, data);
        } else if (line === 1) {
          metadata.add(data);
        }
      },
      () => {}
    );
    const exitCode = await runJqStreaming(
      snapshotPath,
      JQ_SANITIZE_AND_METADATA_FILTER,
      splitter.push,
      signal,
      env
    );
    if (exitCode === null) {
      log('snapshot_sanitization_jq_unavailable');
      return { ok: false };
    }
    if (exitCode !== 0) {
      log(`snapshot_sanitization_jq_unavailable exitCode=${exitCode}`);
      return { ok: false };
    }
    if (splitter.lineCount() !== 2 || splitter.hasExtraOutput()) {
      log('snapshot_sanitization_jq_unavailable metadata_framing=invalid');
      return { ok: false };
    }
    const parsedMetadata = metadata.parse();
    if (parsedMetadata === null) {
      log('snapshot_sanitization_jq_unavailable metadata_framing=invalid');
      return { ok: false };
    }
    await file.close();
    handleClosed = true;
    if (validateMetadata && !(await validateMetadata(parsedMetadata))) {
      return { ok: false };
    }
    fs.renameSync(tempPath, snapshotPath);
    tempCreated = false;
    return { ok: true, metadata: parsedMetadata };
  } catch {
    signal?.throwIfAborted();
    log('snapshot_sanitization_jq_unavailable');
    return { ok: false };
  } finally {
    if (handle && !handleClosed) await handle.close().catch(() => {});
    if (tempCreated) fs.rmSync(tempPath, { force: true });
  }
}

async function sanitizeSnapshot(
  snapshotPath: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv
): Promise<void> {
  const result = await sanitizeSnapshotWithJq(snapshotPath, signal, env);
  if (result.ok) {
    log('snapshot sanitized');
    return;
  }
  log('snapshot sanitization skipped');
}

// jq filter that extracts diffs from the snapshot JSON using last-write-wins
// deduplication by file path. Runs as a subprocess so the full parsed snapshot
// is never loaded into the main process's heap — jq's C-native parser uses
// ~half the memory of a V8 heap.
// `objects` filters out non-object .summary values (e.g. compaction messages set summary=true)
const JQ_EXTRACT_DIFFS_FILTER =
  'if type == "object" then reduce (if ((.sessionDiff? // []) | length) > 0 then .sessionDiff[] else (.messages[]?.info.summary | objects | .diffs[]? // empty) end) as $d ({}; if (($d.file? | type) == "string") then .[$d.file] = $d else . end) | [.[]] else [] end';

/**
 * Extract last-write-wins diffs from a snapshot file. Prefers a jq subprocess
 * (memory-efficient — the parsed snapshot stays in C-native heap) and falls
 * back to bun-native parsing when jq isn't on PATH. The fallback matters for
 * the devcontainer flow: the user's image is only required to ship `node` +
 * `bun`, so `jq` may be missing.
 */
export async function extractDiffs(
  snapshotPath: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv
): Promise<SnapshotDiff[] | null> {
  signal?.throwIfAborted();
  try {
    const proc = Bun.spawn(['jq', '-c', JQ_EXTRACT_DIFFS_FILTER, snapshotPath], {
      stdout: 'pipe',
      stderr: 'ignore',
      signal,
      env,
    });
    // Drain stdout concurrently with waiting for exit: a large diff array can
    // exceed the OS pipe buffer, deadlocking jq if nobody reads stdout until
    // the process exits. Attach the catch immediately so a non-zero exit or
    // abort cannot leave an unhandled rejection.
    const stdoutPromise = new Response(proc.stdout).text().catch(() => null);
    const exitCode = await proc.exited;
    signal?.throwIfAborted();
    if (exitCode === 0) {
      const stdout = await stdoutPromise;
      signal?.throwIfAborted();
      if (stdout === null) {
        log('jq_output_invalid');
        return null;
      }
      try {
        const parsed: unknown = JSON.parse(stdout);
        signal?.throwIfAborted();
        if (!Array.isArray(parsed)) {
          log('jq_output_invalid');
          return null;
        }
        return parsed as SnapshotDiff[];
      } catch {
        signal?.throwIfAborted();
        log('jq_output_invalid');
        return null;
      }
    }
    log(`jq_unavailable exitCode=${exitCode}`);
  } catch {
    signal?.throwIfAborted();
    log('jq_unavailable');
  }

  return extractDiffsWithBun(snapshotPath, signal);
}

async function writeAll(handle: fs.promises.FileHandle, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
    if (bytesWritten === 0) throw new Error('snapshot write made no progress');
    offset += bytesWritten;
  }
}

// Single jq pass that sanitizes the snapshot, extracts deduplicated diffs, and
// emits the top-level snapshot metadata: line 1 is the diff array, line 2 is
// the sanitized snapshot, and line 3 is the metadata object.
const JQ_SANITIZE_AND_EXTRACT_DIFFS_FILTER = `. as $raw | (${JQ_SANITIZE_SNAPSHOT_FILTER} as $s | (($s | ${JQ_EXTRACT_DIFFS_FILTER}), $s)), ($raw | ${JQ_SNAPSHOT_METADATA_FILTER})`;

type SanitizeAndExtractOutcome =
  | { ok: true; diffs: SnapshotDiff[]; metadata: SnapshotJqMetadata }
  | { ok: false };

async function sanitizeAndExtractDiffsWithJq(
  snapshotPath: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
  validateMetadata?: JqMetadataValidator
): Promise<SanitizeAndExtractOutcome> {
  const sanitizedTempPath = tokenSanitizationTempPath(snapshotPath);
  const diffsTempPath = path.join(
    path.dirname(snapshotPath),
    `.kilo-diffs-${path.basename(snapshotPath)}-${process.pid}-${Date.now()}`
  );
  let sanitizedHandle: fs.promises.FileHandle | undefined;
  let diffsHandle: fs.promises.FileHandle | undefined;
  let sanitizedTempCreated = false;
  let diffsTempCreated = false;
  try {
    signal?.throwIfAborted();
    const sanitizedFile = await fs.promises.open(sanitizedTempPath, 'w', 0o600);
    sanitizedHandle = sanitizedFile;
    sanitizedTempCreated = true;
    const diffsFile = await fs.promises.open(diffsTempPath, 'w', 0o600);
    diffsHandle = diffsFile;
    diffsTempCreated = true;
    const metadata = createMetadataCollector();
    const splitter = createJqLineSplitter(
      3,
      async (line, data) => {
        if (line === 0) {
          await writeAll(diffsFile, data);
        } else if (line === 1) {
          await writeAll(sanitizedFile, data);
        } else if (line === 2) {
          metadata.add(data);
        }
      },
      async line => {
        if (line === 0) {
          await diffsFile.close();
          diffsHandle = undefined;
        }
      }
    );
    const exitCode = await runJqStreaming(
      snapshotPath,
      JQ_SANITIZE_AND_EXTRACT_DIFFS_FILTER,
      splitter.push,
      signal,
      env
    );
    if (exitCode === null) {
      log('snapshot_sanitization_jq_unavailable');
      return { ok: false };
    }
    if (exitCode !== 0 || splitter.lineCount() !== 3 || splitter.hasExtraOutput()) {
      log(`snapshot_sanitization_jq_unavailable exitCode=${exitCode}`);
      return { ok: false };
    }
    const parsedMetadata = metadata.parse();
    if (parsedMetadata === null) {
      log('snapshot_sanitization_jq_unavailable metadata_framing=invalid');
      return { ok: false };
    }
    await sanitizedFile.close();
    sanitizedHandle = undefined;
    if (validateMetadata && !(await validateMetadata(parsedMetadata))) {
      return { ok: false };
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(diffsTempPath, 'utf8'));
    if (!Array.isArray(parsed)) {
      log('jq_output_invalid');
      return { ok: false };
    }
    fs.renameSync(sanitizedTempPath, snapshotPath);
    sanitizedTempCreated = false;
    return { ok: true, diffs: parsed as SnapshotDiff[], metadata: parsedMetadata };
  } catch {
    signal?.throwIfAborted();
    log('snapshot_sanitization_jq_unavailable');
    return { ok: false };
  } finally {
    if (diffsHandle) await diffsHandle.close().catch(() => {});
    if (sanitizedHandle) await sanitizedHandle.close().catch(() => {});
    if (sanitizedTempCreated) fs.rmSync(sanitizedTempPath, { force: true });
    if (diffsTempCreated) fs.rmSync(diffsTempPath, { force: true });
  }
}

/**
 * In-process fallback for environments without `jq`. Loads the whole snapshot
 * into the V8 heap and applies the same last-write-wins dedup the jq filter
 * does. Higher peak memory than jq but avoids a hard dependency.
 */
async function extractDiffsWithBun(
  snapshotPath: string,
  signal?: AbortSignal
): Promise<SnapshotDiff[] | null> {
  let raw: unknown;
  try {
    signal?.throwIfAborted();
    raw = await Bun.file(snapshotPath).json();
    signal?.throwIfAborted();
  } catch {
    signal?.throwIfAborted();
    log('snapshot_parse_failed');
    return null;
  }
  if (!isRecord(raw)) return [];
  const dedup = new Map<string, SnapshotDiff>();
  if (Array.isArray(raw.sessionDiff) && raw.sessionDiff.length > 0) {
    for (const diff of raw.sessionDiff) {
      if (isSnapshotDiff(diff)) dedup.set(diff.file, diff);
    }
    return Array.from(dedup.values());
  }
  if (!Array.isArray(raw.messages)) return [];
  for (const message of raw.messages) {
    if (!isRecord(message)) continue;
    const info = message.info;
    if (!isRecord(info)) continue;
    const summary = info.summary;
    if (!isRecord(summary) || !Array.isArray(summary.diffs)) continue;
    for (const diff of summary.diffs) {
      if (isSnapshotDiff(diff)) dedup.set(diff.file, diff);
    }
  }
  return Array.from(dedup.values());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSnapshotDiff(value: unknown): value is SnapshotDiff {
  return isRecord(value) && typeof value.file === 'string';
}

async function runGitApplyStreaming(
  workspacePath: string,
  chunks: Iterable<string>,
  extraArgs: string[],
  gitContext: RestoreGitContext,
  signal?: AbortSignal
): Promise<{ exitCode: number; stderr: string }> {
  signal?.throwIfAborted();
  const env = await isolatedGitEnvForWorkspace(gitContext, workspacePath, signal);
  const proc = Bun.spawn(
    ['git', ...isolatedGitGlobalArgs(gitContext), 'apply', ...extraArgs, '--whitespace=nowarn'],
    {
      cwd: workspacePath,
      stdin: 'pipe',
      stdout: 'ignore',
      stderr: 'pipe',
      signal,
      env,
      ...gitSpawnIdentity(gitContext),
    }
  );
  const stderrPromise = new Response(proc.stderr).text().catch(() => '');
  let writeError: unknown;
  try {
    for (const chunk of chunks) {
      signal?.throwIfAborted();
      await proc.stdin.write(chunk);
      await proc.stdin.flush();
    }
    await proc.stdin.end();
    signal?.throwIfAborted();
  } catch (err) {
    writeError = err;
    // Kill before closing stdin: ending stdin flushes buffered chunks and sends
    // EOF, which would let git apply commit the partial prefix already streamed.
    try {
      proc.kill();
    } catch {
      // already exited
    }
    try {
      await proc.stdin.end();
    } catch {
      // stdin is already closed or the child was killed
    }
  }
  const exitCode = await proc.exited;
  const stderr = await stderrPromise;
  if (writeError !== undefined) {
    if (signal?.aborted) throw writeError;
    return { exitCode: exitCode === 0 ? 1 : exitCode, stderr: stderr.trim() };
  }
  signal?.throwIfAborted();
  return { exitCode, stderr: stderr.trim() };
}

async function runGitApply(
  workspacePath: string,
  patch: string,
  extraArgs: string[],
  gitContext: RestoreGitContext,
  signal?: AbortSignal
): Promise<{ exitCode: number; stderr: string }> {
  return runGitApplyStreaming(workspacePath, [patch], extraArgs, gitContext, signal);
}

type PatchPathCheck =
  | { ok: true }
  | { ok: false; reason: 'outside_workspace' }
  | { ok: false; reason: 'unparseable'; exitCode: number; stderr: string };

type PatchVerificationEntry = { patch: string; relativeFile: string };

function parseNumstatPaths(stdout: string): string[][] | null {
  const tokens = stdout.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop();
  const records: string[][] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(token);
    if (!match) return null;
    const tokenPath = match[3];
    if (tokenPath.length > 0) {
      records.push([tokenPath]);
    } else {
      const oldPath = tokens[++index];
      const newPath = tokens[++index];
      if (oldPath === undefined || newPath === undefined) return null;
      records.push([oldPath, newPath]);
    }
  }
  return records;
}

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function parseHunkHeader(line: string): { oldLines: number; newLines: number } | null {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (!match) return null;
  return {
    oldLines: match[2] === undefined ? 1 : Number(match[2]),
    newLines: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function isPathHeaderLine(line: string): boolean {
  // Git parses traditional `---`/`+++` headers after applying its path
  // stripping rules, so any non-empty path before a tab or newline can name a
  // file section, including paths whose prefix starts with a space.
  return /^(?:---|\+\+\+) [^\t\r\n]+/.test(line);
}

function isPathHeaderPairAt(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const first = stripTrailingCr(lines[index]);
  const second = stripTrailingCr(lines[index + 1]);
  return (
    first.startsWith('--- ') &&
    second.startsWith('+++ ') &&
    isPathHeaderLine(first) &&
    isPathHeaderLine(second)
  );
}

function pathHeaderSectionAt(lines: string[], index: number): boolean {
  if (!isPathHeaderPairAt(lines, index)) return false;
  for (let next = index + 2; next < lines.length; next++) {
    const line = stripTrailingCr(lines[next]);
    if (parseHunkHeader(line)) return true;
    if (line.length === 0) continue;
    if (
      line.startsWith('index ') ||
      /^(?:new file mode|deleted file mode|old mode|new mode) /.test(line)
    ) {
      continue;
    }
    return false;
  }
  return false;
}

// A corrupt patch has no numstat output, so the parser cannot tell whether a
// later line is hunk content or another file header. Track declared hunk line
// counts so removed/added body lines that resemble path headers stay content,
// and reject embedded path header sections instead of treating them as safe.
function patchBodyReferencesPathHeader(patch: string): boolean {
  const lines = patch.split('\n');
  let index = 0;
  let hunk = parseHunkHeader(stripTrailingCr(lines[0] ?? ''));
  while (index < lines.length && !hunk) {
    index++;
    hunk = parseHunkHeader(stripTrailingCr(lines[index] ?? ''));
  }
  if (!hunk) return false;
  index++;
  while (index < lines.length) {
    const line = stripTrailingCr(lines[index]);
    if (hunk) {
      if (hunk.oldLines === 0 && hunk.newLines === 0) {
        hunk = null;
        continue;
      }
      if (line.startsWith('-') && hunk.oldLines > 0) {
        hunk.oldLines--;
        index++;
        continue;
      }
      if (line.startsWith('+') && hunk.newLines > 0) {
        hunk.newLines--;
        index++;
        continue;
      }
      if (line.startsWith(' ') && hunk.oldLines > 0 && hunk.newLines > 0) {
        hunk.oldLines--;
        hunk.newLines--;
        index++;
        continue;
      }
      if (line.startsWith('\\')) {
        index++;
        continue;
      }
      const nextHunk = parseHunkHeader(line);
      if (!nextHunk) {
        // The declared hunk ended early or is malformed. Stop treating the
        // remaining lines as hunk content and keep scanning so embedded path
        // headers after an incomplete hunk cannot hide from this check.
        hunk = null;
        continue;
      }
      // Path-shaped lines consumed by the active hunk counts are hunk content.
      // An embedded file section only starts after the declared counts end.
      hunk = nextHunk;
      index++;
      continue;
    }
    if (isPathHeaderLine(line)) {
      if (pathHeaderSectionAt(lines, index)) return true;
      index++;
      continue;
    }
    const nextHunk = parseHunkHeader(line);
    if (nextHunk) hunk = nextHunk;
    index++;
  }
  return false;
}

async function verifyPatchesTouchOnlyPaths(
  workspacePath: string,
  entries: ReadonlyArray<PatchVerificationEntry>,
  gitContext: RestoreGitContext,
  signal?: AbortSignal
): Promise<PatchPathCheck> {
  if (entries.length === 0) return { ok: true };
  signal?.throwIfAborted();
  const allowedPaths = new Set(entries.map(entry => entry.relativeFile));
  const env = await isolatedGitEnvForWorkspace(gitContext, workspacePath, signal);
  const proc = Bun.spawn(
    ['git', ...isolatedGitGlobalArgs(gitContext), 'apply', '--numstat', '-z', '--allow-empty'],
    {
      cwd: workspacePath,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      signal,
      env,
      ...gitSpawnIdentity(gitContext),
    }
  );
  const stdoutPromise = new Response(proc.stdout).text().catch(() => null);
  const stderrPromise = new Response(proc.stderr).text().catch(() => '');
  let writeError: unknown;
  try {
    for (const entry of entries) {
      signal?.throwIfAborted();
      const chunk = entry.patch.endsWith('\n') ? entry.patch : `${entry.patch}\n`;
      await proc.stdin.write(chunk);
      await proc.stdin.flush();
    }
    await proc.stdin.end();
    signal?.throwIfAborted();
  } catch (err) {
    writeError = err;
    try {
      proc.kill();
    } catch {
      // already exited
    }
    try {
      await proc.stdin.end();
    } catch {
      // stdin is already closed or the child was killed
    }
  }
  const exitCode = await proc.exited;
  const stdout = await stdoutPromise;
  const stderr = await stderrPromise;
  signal?.throwIfAborted();
  if (stdout === null) return { ok: false, reason: 'outside_workspace' };
  if (writeError !== undefined) return { ok: false, reason: 'outside_workspace' };

  const records = parseNumstatPaths(stdout);
  if (records === null) return { ok: false, reason: 'outside_workspace' };
  if (records.some(record => record.some(filePath => !allowedPaths.has(filePath)))) {
    return { ok: false, reason: 'outside_workspace' };
  }
  // Each entry must contribute exactly one numstat record so records cannot
  // shift across entry boundaries. Reject any patch that embeds another file
  // header section before binding records by position.
  if (entries.some(entry => patchBodyReferencesPathHeader(entry.patch))) {
    return { ok: false, reason: 'outside_workspace' };
  }
  if (exitCode !== 0 || records.length === 0) {
    return { ok: false, reason: 'unparseable', exitCode, stderr };
  }
  if (records.length !== entries.length) return { ok: false, reason: 'outside_workspace' };
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (record.length !== 1 || record[0] !== entries[index].relativeFile) {
      return { ok: false, reason: 'outside_workspace' };
    }
  }
  return { ok: true };
}

function describePatch(patch: string): string {
  const eofMarkers = patch.match(/^\\ No newline at end of file(?:\r?\n|$)/gm)?.length ?? 0;
  const absoluteHeaders =
    (patch.match(/^(?:Index: |--- |\+\+\+ )\//gm)?.length ?? 0) +
    (patch.match(/^diff --git \//gm)?.length ?? 0);

  return [
    `sha256=${createHash('sha256').update(patch).digest('hex')}`,
    `bytes=${Buffer.byteLength(patch, 'utf8')}`,
    `finalNewline=${patch.endsWith('\n')}`,
    `eofMarkers=${eofMarkers}`,
    `hunkHeaders=${patch.match(/^@@ /gm)?.length ?? 0}`,
    `absoluteHeaders=${absoluteHeaders}`,
  ].join(' ');
}

function logPatchMetadata(file: string, phase: 'raw' | 'normalized', patch: string): void {
  log(`patch metadata file=${file} phase=${phase} ${describePatch(patch)}`);
}

function resolveWorkspaceRelativePath(workspacePath: string, file: string): string | null {
  if (file.includes('\0') || file.includes('\r') || file.includes('\n')) return null;
  const resolvedWorkspace = path.resolve(workspacePath);
  const resolvedFile = path.resolve(resolvedWorkspace, file);
  const relativeFile = path.relative(resolvedWorkspace, resolvedFile);
  const normalizedFile = relativeFile.split(path.sep).join('/');

  if (normalizedFile.length === 0 || !isWithinWorkspaceRoot(resolvedWorkspace, resolvedFile)) {
    return null;
  }
  if (normalizedFile.split('/').some(segment => segment.toLowerCase() === '.git')) {
    return null;
  }

  return normalizedFile;
}

function workspaceRelativeSegments(relativeFile: string): string[] | null {
  const segments = relativeFile.split('/').filter(segment => segment.length > 0);
  if (segments.length === 0) return null;
  if (segments.some(segment => segment === '.' || segment === '..' || segment.includes('\0'))) {
    return null;
  }
  return segments;
}

function openWorkspaceRootPinned(workspacePath: string): number | null {
  let root: string;
  try {
    root = fs.realpathSync(path.resolve(workspacePath));
  } catch {
    return null;
  }
  try {
    return fs.openSync(root, pinnedDirectoryOpenFlags());
  } catch {
    return null;
  }
}

function workspaceTargetIsWithinRoot(workspacePath: string, relativeFile: string): boolean {
  const segments = workspaceRelativeSegments(relativeFile);
  if (segments === null) return false;
  const rootFd = openWorkspaceRootPinned(workspacePath);
  if (rootFd === null) return false;
  let current = rootFd;
  try {
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      if (segment === undefined) return false;
      const isLeaf = index === segments.length - 1;
      if (isLeaf) {
        const stat = lstatPinnedChildAt(current, segment);
        if (!stat.ok) return stat.code === 'ENOENT';
        return !stat.stat.isSymbolicLink();
      }
      const opened = openPinnedDirectoryAtResult(current, segment);
      if (!opened.ok) return opened.code === 'ENOENT';
      closePinnedDescriptor(current);
      current = opened.fd;
    }
    return true;
  } finally {
    closePinnedDescriptor(current);
  }
}

type WorkspaceParentPin =
  | { ok: true; parentFd: number; leaf: string }
  | { ok: false; reason: 'missing' | 'outside_workspace' | 'unavailable' };

function pinWorkspaceParent(
  workspacePath: string,
  relativeFile: string,
  options: { createMissingDirectories: boolean; owner?: { uid: number; gid: number } }
): WorkspaceParentPin {
  const segments = workspaceRelativeSegments(relativeFile);
  if (segments === null) return { ok: false, reason: 'outside_workspace' };
  const rootFd = openWorkspaceRootPinned(workspacePath);
  if (rootFd === null) return { ok: false, reason: 'outside_workspace' };
  let current = rootFd;
  const fail = (
    reason: Extract<WorkspaceParentPin, { ok: false }>['reason']
  ): WorkspaceParentPin => {
    closePinnedDescriptor(current);
    return { ok: false, reason };
  };

  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index];
    if (segment === undefined) return fail('outside_workspace');
    let opened = openPinnedDirectoryAtResult(current, segment);
    let created = false;
    if (!opened.ok) {
      if (opened.code === 'ENOENT') {
        if (!options.createMissingDirectories) return fail('missing');
        const made = createPinnedDirectoryAt(current, segment, 0o777);
        if (!made.ok) {
          if (made.code === null) return fail('unavailable');
          if (made.code !== 'EEXIST') return fail('unavailable');
        } else {
          created = true;
        }
        opened = openPinnedDirectoryAtResult(current, segment);
      }
      if (!opened.ok) {
        return fail(
          opened.code === 'ELOOP' || opened.code === 'ENOTDIR' ? 'outside_workspace' : 'unavailable'
        );
      }
    }
    if (created && options.owner !== undefined) {
      try {
        fs.fchownSync(opened.fd, options.owner.uid, options.owner.gid);
      } catch {
        closePinnedDescriptor(opened.fd);
        unlinkPinnedEntryAt(current, segment, { directory: true });
        return fail('unavailable');
      }
    }
    const previous = current;
    current = opened.fd;
    closePinnedDescriptor(previous);
  }

  const leaf = segments[segments.length - 1];
  if (leaf === undefined) return fail('outside_workspace');
  return { ok: true, parentFd: current, leaf };
}

function patchModesAreRegularFiles(patch: string): boolean {
  for (const rawLine of patch.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    // `git apply` matches mode headers by prefix and parses the mode with
    // strtoul(), which tolerates extra whitespace and trailing junk. Fail
    // closed: any line that looks like a mode or index header must match the
    // strict regular-file grammar, otherwise git could accept a symlink or
    // gitlink mode that our permissive parser missed.
    if (/^(?:new file mode|deleted file mode|old mode|new mode)(?:\s|$)/.test(line)) {
      if (!/^(?:new file mode|deleted file mode|old mode|new mode) (?:100644|100755)$/.test(line)) {
        return false;
      }
    }
    if (line.startsWith('index ')) {
      if (!/^index [0-9a-fA-F]+\.\.[0-9a-fA-F]+(?: (?:100644|100755))?$/.test(line)) {
        return false;
      }
    }
  }
  return true;
}

type NormalizedPatch =
  | { ok: true; patch: string; relativeFile: string }
  | { ok: false; reason: Extract<RestoreSkipReason, 'missing_content' | 'outside_workspace'> };

type PatchPreflight = { patch: string; relativeFile: string; check: PatchPathCheck };

function normalizePatchForWorkspace(workspacePath: string, diff: SnapshotDiff): NormalizedPatch {
  if (!diff.patch) return { ok: false, reason: 'missing_content' };

  const relativeFile = resolveWorkspaceRelativePath(workspacePath, diff.file);
  if (!relativeFile) {
    log(`skipping patch outside workspace file=${diff.file}`);
    return { ok: false, reason: 'outside_workspace' };
  }

  const rawPatch = diff.patch;
  const hunkMatch = /^@@ /m.exec(rawPatch);
  if (
    /^(?:rename|copy) (?:from|to|old|new) /m.test(rawPatch) ||
    !patchModesAreRegularFiles(rawPatch) ||
    (rawPatch.match(/^diff --git /gm)?.length ?? 0) > 1 ||
    (hunkMatch !== null && /^diff --git /m.test(rawPatch.slice(hunkMatch.index)))
  ) {
    log(`skipping invalid patch file=${diff.file}`);
    return { ok: false, reason: 'outside_workspace' };
  }

  const headerEnd = hunkMatch?.index ?? rawPatch.length;
  const headers = rawPatch.slice(0, headerEnd);
  const body = rawPatch.slice(headerEnd);
  const headerLines = headers.split('\n');
  if (
    headerLines.filter(line => /^--- /.test(line)).length > 1 ||
    headerLines.filter(line => /^\+\+\+ /.test(line)).length > 1
  ) {
    log(`skipping multi-file patch file=${diff.file}`);
    return { ok: false, reason: 'outside_workspace' };
  }

  // Kilo's session.diff patches use absolute sandbox paths. Git treats those
  // as patch pathnames, not filesystem paths, so rewrite only the leading file
  // headers before the first hunk to the workspace-relative file.
  const normalizedHeaders = headerLines
    .map(line => {
      const hasCr = line.endsWith('\r');
      const content = hasCr ? line.slice(0, -1) : line;
      let rewritten = content;
      if (content.startsWith('diff --git ')) {
        rewritten = `diff --git a/${relativeFile} b/${relativeFile}`;
      } else if (content.startsWith('Index: ')) {
        rewritten = `Index: ${relativeFile}`;
      } else if (content.startsWith('--- ')) {
        if (!/^--- \/dev\/null(?:\s|$)/.test(content)) rewritten = `--- a/${relativeFile}`;
      } else if (content.startsWith('+++ ')) {
        if (!/^\+\+\+ \/dev\/null(?:\s|$)/.test(content)) rewritten = `+++ b/${relativeFile}`;
      }
      return hasCr ? `${rewritten}\r` : rewritten;
    })
    .join('\n');
  const normalizedPatch = `${normalizedHeaders}${body}`;

  return { ok: true, patch: normalizedPatch, relativeFile };
}

function logPatchFailureMetadata(relativeFile: string, rawPatch: string, patch: string): void {
  logPatchMetadata(relativeFile, 'raw', rawPatch);
  if (patch !== rawPatch) {
    log(`normalized patch paths file=${relativeFile}`);
    logPatchMetadata(relativeFile, 'normalized', patch);
  }
}

function logGitPatchDiagnostic(
  file: string,
  mode: string,
  exitCode: number,
  rawStderr: string
): void {
  const stderr = rawStderr.replace(/\s+/g, ' ').slice(0, 512);
  log(`git patch diagnostic file=${file} mode=${mode} exitCode=${exitCode} stderr=${stderr}`);
}

async function applyPatchBatch(
  workspacePath: string,
  diffs: SnapshotDiff[],
  gitContext: RestoreGitContext,
  signal?: AbortSignal,
  preflightCache?: Map<SnapshotDiff, PatchPreflight>
): Promise<boolean> {
  if (diffs.length === 0) return false;
  try {
    const entries: Array<{
      diff: SnapshotDiff;
      patch: string;
      normalized: Extract<NormalizedPatch, { ok: true }>;
    }> = [];
    for (const diff of diffs) {
      if (!diff.patch) return false;
      const normalized = normalizePatchForWorkspace(workspacePath, diff);
      if (!normalized.ok) {
        log(`skipping patch outside workspace file=${diff.file}`);
        return false;
      }
      if (!workspaceTargetIsWithinRoot(workspacePath, normalized.relativeFile)) {
        log(`skipping patch outside workspace file=${diff.file}`);
        return false;
      }
      const patch = normalized.patch.endsWith('\n') ? normalized.patch : `${normalized.patch}\n`;
      entries.push({ diff, patch, normalized });
    }
    const check = await verifyPatchesTouchOnlyPaths(
      workspacePath,
      entries.map(entry => ({ patch: entry.patch, relativeFile: entry.normalized.relativeFile })),
      gitContext,
      signal
    );
    if (!check.ok) {
      log(`skipping patch touching unexpected paths files=${diffs.length}`);
      return false;
    }
    if (preflightCache) {
      for (const entry of entries) {
        preflightCache.set(entry.diff, {
          patch: entry.normalized.patch,
          relativeFile: entry.normalized.relativeFile,
          check: { ok: true },
        });
      }
    }
    function* patches(): Generator<string, void, void> {
      for (const entry of entries) {
        signal?.throwIfAborted();
        yield entry.patch;
      }
    }
    try {
      const result = await runGitApplyStreaming(workspacePath, patches(), [], gitContext, signal);
      if (result.exitCode === 0) return true;
      log(
        `git apply batch failed files=${diffs.length} exitCode=${result.exitCode}${result.stderr ? ` stderr=${result.stderr}` : ''}`
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      log(`git apply batch failed files=${diffs.length}`);
    }
    return false;
  } catch (err) {
    if (signal?.aborted) throw err;
    log(`git apply batch failed files=${diffs.length}`);
    return false;
  }
}

type PatchApplyOutcome = { applied: true } | { applied: false; reason: RestoreSkipReason };

function applyDiffFallback(
  workspacePath: string,
  diff: SnapshotDiff,
  workload?: WorkloadIdentity
): PatchApplyOutcome {
  const relativeFile = resolveWorkspaceRelativePath(workspacePath, diff.file);
  if (!relativeFile) return { applied: false, reason: 'outside_workspace' };
  if (diff.status === 'deleted') {
    const pin = pinWorkspaceParent(workspacePath, relativeFile, {
      createMissingDirectories: false,
    });
    if (!pin.ok) {
      if (pin.reason === 'missing') return { applied: true };
      if (pin.reason === 'unavailable') return { applied: false, reason: 'unlink_failed' };
      return { applied: false, reason: 'outside_workspace' };
    }
    try {
      const stat = lstatPinnedChildAt(pin.parentFd, pin.leaf);
      if (!stat.ok) {
        if (stat.code === 'ENOENT') return { applied: true };
        if (stat.code === null) return { applied: false, reason: 'unlink_failed' };
        return { applied: false, reason: 'outside_workspace' };
      }
      if (stat.stat.isSymbolicLink()) return { applied: false, reason: 'outside_workspace' };
      const removed = unlinkPinnedEntryAt(pin.parentFd, pin.leaf);
      if (removed.ok) return { applied: true };
      if (removed.code === 'ENOENT') return { applied: true };
      return { applied: false, reason: 'unlink_failed' };
    } finally {
      closePinnedDescriptor(pin.parentFd);
    }
  }
  if (diff.after === undefined) {
    if (!workspaceTargetIsWithinRoot(workspacePath, relativeFile)) {
      return { applied: false, reason: 'outside_workspace' };
    }
    return { applied: false, reason: 'missing_content' };
  }
  const owner =
    workload !== undefined && process.getuid?.() === 0
      ? { uid: workload.uid, gid: workload.gid }
      : undefined;
  const pin = pinWorkspaceParent(workspacePath, relativeFile, {
    createMissingDirectories: true,
    ...(owner === undefined ? {} : { owner }),
  });
  if (!pin.ok) {
    if (pin.reason === 'outside_workspace') return { applied: false, reason: 'outside_workspace' };
    return { applied: false, reason: 'write_failed' };
  }
  try {
    const opened = openPinnedWriteFileAt(pin.parentFd, pin.leaf, 0o644);
    if (!opened.ok) {
      if (opened.code === 'ELOOP') return { applied: false, reason: 'outside_workspace' };
      return { applied: false, reason: 'write_failed' };
    }
    const fd = opened.fd;
    let removeOnFailure = opened.created;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return { applied: false, reason: 'write_failed' };
      if (opened.created) {
        if (owner !== undefined) fs.fchownSync(fd, owner.uid, owner.gid);
      } else {
        fs.ftruncateSync(fd, 0);
      }
      fs.writeFileSync(fd, diff.after);
      removeOnFailure = false;
      return { applied: true };
    } catch {
      return { applied: false, reason: 'write_failed' };
    } finally {
      closePinnedDescriptor(fd);
      if (removeOnFailure) unlinkPinnedEntryAt(pin.parentFd, pin.leaf);
    }
  } finally {
    closePinnedDescriptor(pin.parentFd);
  }
}

function applyFallbackAfterPatchFailure(
  workspacePath: string,
  diff: SnapshotDiff,
  workload?: WorkloadIdentity
): PatchApplyOutcome {
  if (diff.status !== 'deleted' && diff.after === undefined) {
    return { applied: false, reason: 'patch_apply_failed' };
  }
  const fallback = applyDiffFallback(workspacePath, diff, workload);
  if (fallback.applied) {
    log(
      diff.status === 'deleted'
        ? `unlinked deleted file after failed patch file=${diff.file}`
        : `wrote snapshot after-content file=${diff.file}`
    );
    return fallback;
  }
  if (fallback.reason === 'outside_workspace') {
    const action = diff.status === 'deleted' ? 'deleted-file unlink' : 'after-content write';
    log(`skipping ${action} outside workspace file=${path.resolve(workspacePath, diff.file)}`);
  } else if (fallback.reason === 'unlink_failed') {
    log(`failed to unlink deleted file=${diff.file}`);
  } else if (fallback.reason === 'write_failed') {
    log(`failed to write snapshot after-content file=${diff.file}`);
  }
  return fallback;
}

async function applyPatch(
  workspacePath: string,
  diff: SnapshotDiff,
  gitContext: RestoreGitContext,
  signal?: AbortSignal,
  preflight?: PatchPreflight
): Promise<PatchApplyOutcome> {
  let normalized: Extract<NormalizedPatch, { ok: true }>;
  let check: PatchPathCheck;
  if (preflight) {
    normalized = { ok: true, patch: preflight.patch, relativeFile: preflight.relativeFile };
    check = preflight.check;
  } else {
    const pending = normalizePatchForWorkspace(workspacePath, diff);
    if (!pending.ok) return { applied: false, reason: pending.reason };
    if (!workspaceTargetIsWithinRoot(workspacePath, pending.relativeFile)) {
      log(`skipping patch outside workspace file=${diff.file}`);
      return { applied: false, reason: 'outside_workspace' };
    }
    normalized = pending;
    check = await verifyPatchesTouchOnlyPaths(
      workspacePath,
      [{ patch: pending.patch, relativeFile: pending.relativeFile }],
      gitContext,
      signal
    );
  }
  if (!check.ok) {
    if (check.reason === 'outside_workspace') {
      log(`skipping patch touching unexpected paths file=${diff.file}`);
      return { applied: false, reason: 'outside_workspace' };
    }
    log(`git apply could not parse patch file=${diff.file}`);
    logPatchFailureMetadata(normalized.relativeFile, diff.patch ?? '', normalized.patch);
    logGitPatchDiagnostic(diff.file, 'numstat', check.exitCode, check.stderr);
    signal?.throwIfAborted();
    return applyFallbackAfterPatchFailure(workspacePath, diff, gitContext.workload);
  }
  const patch = normalized.patch;
  signal?.throwIfAborted();
  const threeWay = await runGitApply(workspacePath, patch, ['--3way'], gitContext, signal);
  signal?.throwIfAborted();
  if (threeWay.exitCode === 0) return { applied: true };
  log(
    `git apply --3way failed file=${diff.file} exitCode=${threeWay.exitCode}${threeWay.stderr ? ` stderr=${threeWay.stderr}` : ''}`
  );

  // A failed three-way apply can leave unmerged index entries. Reset the index
  // tree before trying fallbacks without writing refs (such as ORIG_HEAD) into
  // the wrapper-owned read-only shadow git directory, while preserving
  // restored working-tree files. An unborn branch has no tree to read.
  const resetEnv = await isolatedGitEnvForWorkspace(gitContext, workspacePath, signal);
  const headProbe = Bun.spawn(
    ['git', ...isolatedGitGlobalArgs(gitContext), 'rev-parse', '--verify', '--quiet', 'HEAD'],
    {
      cwd: workspacePath,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      signal,
      env: resetEnv,
      ...gitSpawnIdentity(gitContext),
    }
  );
  const headExitCode = await headProbe.exited;
  signal?.throwIfAborted();
  const reset = Bun.spawn(
    [
      'git',
      ...isolatedGitGlobalArgs(gitContext),
      'read-tree',
      headExitCode === 0 ? 'HEAD' : '--empty',
    ],
    {
      cwd: workspacePath,
      stdout: 'ignore',
      stderr: 'pipe',
      signal,
      env: resetEnv,
      ...gitSpawnIdentity(gitContext),
    }
  );
  const resetStderrPromise = new Response(reset.stderr).text();
  const resetExitCode = await reset.exited;
  const resetStderr = await resetStderrPromise;
  signal?.throwIfAborted();
  if (resetExitCode !== 0) {
    log(
      `failed to clear three-way apply state file=${diff.file} exitCode=${resetExitCode}${resetStderr.trim() ? ` stderr=${resetStderr.trim()}` : ''}`
    );
    return { applied: false, reason: 'index_reset_failed' };
  }

  logPatchFailureMetadata(normalized.relativeFile, diff.patch ?? '', patch);

  const plain = await runGitApply(workspacePath, patch, [], gitContext, signal);
  signal?.throwIfAborted();
  if (plain.exitCode === 0) {
    log(`git apply fallback succeeded file=${diff.file}`);
    return { applied: true };
  }
  log(
    `git apply fallback failed file=${diff.file} exitCode=${plain.exitCode}${plain.stderr ? ` stderr=${plain.stderr}` : ''}`
  );

  return applyFallbackAfterPatchFailure(workspacePath, diff, gitContext.workload);
}

type SnapshotDownloadOutcome =
  | { outcome: 'ok'; bytesWritten: number }
  | { outcome: 'aborted' }
  | { outcome: 'over-cap' };

async function downloadSnapshotToFile(
  tmpPath: string,
  body: ReadableStream<Uint8Array> | null,
  declaredContentLength: number | null,
  signal: AbortSignal,
  maxSnapshotBytes: number,
  restartIdle: () => void
): Promise<SnapshotDownloadOutcome> {
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;

  if (!body) {
    const empty = await fs.promises.open(tmpPath, flags, 0o600);
    await empty.close();
    return { outcome: 'ok', bytesWritten: 0 };
  }

  if (declaredContentLength !== null && declaredContentLength > maxSnapshotBytes) {
    log(
      `snapshot download failed reason=content_length bytes=${declaredContentLength} cap=${maxSnapshotBytes}`
    );
    void body.cancel().catch(() => {});
    return { outcome: 'over-cap' };
  }

  const handle = await fs.promises.open(tmpPath, flags, 0o600);
  const reader = body.getReader();
  let bytesWritten = 0;
  let activeAbort: (() => void) | undefined;
  const onAbort = (): void => {
    const cancel = activeAbort;
    activeAbort = undefined;
    cancel?.();
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const awaitWithAbort = <T>(operation: Promise<T>): Promise<T | 'aborted'> => {
    if (signal.aborted) {
      operation.catch(() => {});
      return Promise.resolve('aborted');
    }
    return new Promise<T | 'aborted'>((resolve, reject) => {
      let settled = false;
      const cancel = (): void => {
        if (settled) return;
        settled = true;
        if (activeAbort === cancel) activeAbort = undefined;
        resolve('aborted');
      };
      activeAbort = cancel;
      operation.then(
        value => {
          if (settled) return;
          settled = true;
          if (activeAbort === cancel) activeAbort = undefined;
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          if (activeAbort === cancel) activeAbort = undefined;
          reject(error);
        }
      );
    });
  };
  try {
    while (true) {
      const chunk = await awaitWithAbort(reader.read());
      // Abort is authoritative: a cancel can fulfil the pending read with
      // `{ done: true }` before the abort sentinel resolves, and accepting
      // that EOF would resume validation on a truncated body.
      if (chunk === 'aborted' || signal.aborted) {
        void reader.cancel().catch(() => {});
        return { outcome: 'aborted' };
      }
      if (chunk.done) break;
      if (!chunk.value || chunk.value.byteLength === 0) {
        await new Promise<void>(resolve => {
          setTimeout(resolve, 0);
        });
        if (signal.aborted) return { outcome: 'aborted' };
        continue;
      }

      const nextBytes = bytesWritten + chunk.value.byteLength;
      if (nextBytes > maxSnapshotBytes) {
        log(
          `snapshot download failed reason=streamed_bytes bytes=${nextBytes} cap=${maxSnapshotBytes}`
        );
        void reader.cancel().catch(() => {});
        return { outcome: 'over-cap' };
      }

      restartIdle();
      let pending = chunk.value;
      while (pending.byteLength > 0) {
        const written = await awaitWithAbort(
          handle.write(pending).then(result => result.bytesWritten)
        );
        if (written === 'aborted' || signal.aborted) return { outcome: 'aborted' };
        if (written === 0) throw new Error('snapshot write made no progress');
        pending = pending.subarray(written);
      }
      bytesWritten = nextBytes;
    }
    return { outcome: 'ok', bytesWritten };
  } finally {
    signal.removeEventListener('abort', onAbort);
    activeAbort = undefined;
    void reader.cancel().catch(() => {});
    await handle.close();
  }
}

export async function restoreSession(
  kiloSessionId: string,
  workspacePath: string,
  filePath?: string,
  options: RestoreSessionOptions = {}
): Promise<RestoreResult> {
  let tmpPath = filePath;
  let tempDir: string | undefined;
  if (!tmpPath) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-session-export-'));
    tmpPath = path.join(tempDir, 'snapshot.json');
  }
  const downloaded = !filePath;
  const importTimeoutMs = options.importTimeoutMs ?? KILO_IMPORT_TIMEOUT_MS;
  const env = options.env ?? process.env;
  const workload =
    options.workload !== undefined && separatesFromWrapper(options.workload)
      ? options.workload
      : undefined;
  const gitContext = createRestoreGitContext(env, workload);
  let combinedDiffs: SnapshotDiff[] | undefined;
  let snapshotSanitized = false;
  let phase: 'downloadMs' | 'importMs' | 'diffsMs' = 'downloadMs';
  let phaseStartedAt = performance.now();
  const recordPhase = () => {
    if (options.timings) options.timings[phase] = Math.round(performance.now() - phaseStartedAt);
  };
  const beginPhase = (next: typeof phase) => {
    recordPhase();
    phase = next;
    phaseStartedAt = performance.now();
  };

  try {
    log(
      `starting kiloSessionId=${kiloSessionId} workspace=${workspacePath} input=${downloaded ? 'downloaded' : 'provided'} tmpPath=${tmpPath} home=${env.HOME ?? '(unset)'}`
    );

    if (!filePath) {
      const ingestUrl = env.KILO_SESSION_INGEST_URL;
      let token: string | undefined;
      try {
        token = resolveKilocodeToken(env);
      } catch {
        return fail('failed to read KILOCODE_TOKEN_FILE', null, 'download');
      }

      if (!ingestUrl || !token) {
        const missing = [!ingestUrl && 'KILO_SESSION_INGEST_URL', !token && 'KILOCODE_TOKEN']
          .filter(Boolean)
          .join(', ');
        return fail(`missing env vars: ${missing}`, null, 'download');
      }

      log(`ingestUrl=${ingestUrl}`);

      log('downloading snapshot');
      const downloadTimeoutMs = options.downloadTimeoutMs ?? KILO_DOWNLOAD_TIMEOUT_MS;
      const idleTimeoutMs = options.idleTimeoutMs ?? KILO_DOWNLOAD_IDLE_TIMEOUT_MS;
      const maxSnapshotBytes = options.maxSnapshotBytes ?? MAX_SESSION_EXPORT_BYTES;
      const downloadTimeoutSignal = AbortSignal.timeout(downloadTimeoutMs);
      const idleController = new AbortController();
      const idle = Promise.withResolvers<'idle'>();
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const restartIdle = (): void => {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          idle.resolve('idle');
          idleController.abort();
        }, idleTimeoutMs);
      };
      const downloadSignal = AbortSignal.any(
        options.signal
          ? [options.signal, downloadTimeoutSignal, idleController.signal]
          : [downloadTimeoutSignal, idleController.signal]
      );
      const downloadAbort = Promise.withResolvers<'aborted'>();
      const onDownloadAbort = (): void => downloadAbort.resolve('aborted');
      if (downloadSignal.aborted) {
        downloadAbort.resolve('aborted');
      } else {
        downloadSignal.addEventListener('abort', onDownloadAbort, { once: true });
      }
      restartIdle();
      try {
        const url = `${ingestUrl}/api/session/${encodeURIComponent(kiloSessionId)}/export`;
        const res = await Promise.race([
          fetch(url, {
            headers: { Authorization: `Bearer ${token}` },
            signal: downloadSignal,
          }),
          idle.promise,
          downloadAbort.promise,
        ]);
        if (res === 'idle' || res === 'aborted') {
          return classifyDownloadFailure(
            options.signal,
            idleController.signal,
            downloadTimeoutSignal,
            idleTimeoutMs,
            downloadTimeoutMs
          );
        }
        downloadSignal.removeEventListener('abort', onDownloadAbort);
        restartIdle();

        if (!res.ok) {
          if (res.status === 404) {
            log('snapshot not found (404)');
            return fail('snapshot not found (404)', 404, 'download');
          }
          log(`download failed status=${res.status}`);
          return fail(`download failed status=${res.status}`, 502, 'download');
        }

        const contentLengthHeader = res.headers.get('content-length');
        const declaredContentLength =
          contentLengthHeader === null ? null : Number(contentLengthHeader);
        const download = await downloadSnapshotToFile(
          tmpPath,
          res.body,
          declaredContentLength !== null && Number.isFinite(declaredContentLength)
            ? declaredContentLength
            : null,
          downloadSignal,
          maxSnapshotBytes,
          restartIdle
        );
        if (download.outcome === 'over-cap') {
          return fail('snapshot exceeded byte cap', null, 'download');
        }
        if (download.outcome === 'aborted') {
          return classifyDownloadFailure(
            options.signal,
            idleController.signal,
            downloadTimeoutSignal,
            idleTimeoutMs,
            downloadTimeoutMs
          );
        }

        const bytesWritten = download.bytesWritten;
        log(`snapshot downloaded bytes=${bytesWritten}`);

        // Validate before handing off to `kilo import`: an upstream error
        // surface (e.g. a JSON `{"detail":"..."}` body served as 200) crashes
        // kilo with a cryptic `undefined is not an object (evaluating 'info2.id')`
        // and exit 1. The jq sanitization pass already parses the full snapshot,
        // so have it emit the top-level metadata instead of streaming the full
        // file through a second JavaScript JSON parser. Fall back to the
        // streaming validator only when jq cannot complete the pass.
        let metadataFailure: Extract<RestoreResult, { ok: false }> | undefined;
        const validateMetadata: JqMetadataValidator = async metadata => {
          const snapshotInfoValidation = await resolveDownloadedSnapshotMetadata(
            metadata,
            tmpPath,
            bytesWritten,
            options.signal
          );
          const failure = validateDownloadedSnapshotMetadata(
            snapshotInfoValidation,
            kiloSessionId,
            bytesWritten
          );
          if (failure) {
            metadataFailure = failure;
            return false;
          }
          return true;
        };
        if (options.restoreFiles === false) {
          const sanitized = await sanitizeSnapshotWithJq(
            tmpPath,
            options.signal,
            env,
            validateMetadata
          );
          if (sanitized.ok) {
            snapshotSanitized = true;
            log('snapshot sanitized');
          } else if (metadataFailure) {
            return metadataFailure;
          }
        } else {
          const combined = await sanitizeAndExtractDiffsWithJq(
            tmpPath,
            options.signal,
            env,
            validateMetadata
          );
          if (combined.ok) {
            combinedDiffs = combined.diffs;
            snapshotSanitized = true;
            log('snapshot sanitized');
          } else if (metadataFailure) {
            return metadataFailure;
          }
        }
        if (!snapshotSanitized) {
          const snapshotInfoValidation = await validateSnapshotInfoId(
            tmpPath,
            bytesWritten,
            options.signal
          );
          const failure = validateDownloadedSnapshotMetadata(
            snapshotInfoValidation,
            kiloSessionId,
            bytesWritten
          );
          if (failure) return failure;
        }
      } catch {
        return classifyDownloadFailure(
          options.signal,
          idleController.signal,
          downloadTimeoutSignal,
          idleTimeoutMs,
          downloadTimeoutMs
        );
      } finally {
        downloadSignal.removeEventListener('abort', onDownloadAbort);
        if (idleTimer !== undefined) clearTimeout(idleTimer);
      }
    } else {
      log(`using provided file=${filePath}`);
      try {
        const providedInfoValidation = await validateSnapshotInfoId(
          tmpPath,
          fs.statSync(tmpPath).size,
          options.signal
        );
        log(
          `provided snapshot metadata inspected status=${providedInfoValidation.validation} expectedKiloSessionId=${kiloSessionId} snapshotInfoId=${providedInfoValidation.infoId ?? '(missing)'} idMatchesExpected=${providedInfoValidation.infoId === kiloSessionId}`
        );
        if (providedInfoValidation.depthExceeded) {
          log(
            `provided snapshot JSON nesting exceeds maximum depth; refusing to import expectedKiloSessionId=${kiloSessionId}`
          );
          return fail('snapshot JSON nesting exceeds maximum depth', null, 'download');
        }
        if (
          providedInfoValidation.validation === 'valid' &&
          providedInfoValidation.infoId !== kiloSessionId
        ) {
          log(
            `provided snapshot belongs to a different session; refusing to import expectedKiloSessionId=${kiloSessionId} snapshotInfoId=${providedInfoValidation.infoId ?? '(missing)'}`
          );
          return fail('snapshot belongs to a different session', null, 'download');
        }
      } catch {
        options.signal?.throwIfAborted();
        log(`provided snapshot metadata inspection failed expectedKiloSessionId=${kiloSessionId}`);
      }
    }

    beginPhase('importMs');
    if (!snapshotSanitized) {
      if (options.restoreFiles === false) {
        await sanitizeSnapshot(tmpPath, options.signal, env);
      } else {
        const combined = await sanitizeAndExtractDiffsWithJq(tmpPath, options.signal, env);
        if (combined.ok) {
          combinedDiffs = combined.diffs;
          log('snapshot sanitized');
        } else {
          log('snapshot sanitization skipped');
        }
      }
    }

    const importStartedAt = Date.now();
    log(
      `running kilo import kiloSessionId=${kiloSessionId} input=${downloaded ? 'downloaded' : 'provided'} cwd=${workspacePath} home=${env.HOME ?? '(unset)'} tmpPath=${tmpPath}`
    );
    if (workload !== undefined && tempDir !== undefined) {
      await grantWorkloadReadAccess(workload, tmpPath, tempDir);
    }
    const importEnv: NodeJS.ProcessEnv =
      workload === undefined
        ? env
        : {
            ...env,
            HOME: env.HOME && env.HOME.length > 0 ? env.HOME : workload.home,
            USER: workload.user,
            LOGNAME: workload.user,
          };
    const completedImport = new AbortController();
    let completionTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingOutput = '';
    const importResult = await runProcess(selectedRuntimeCli(process.env), ['import', tmpPath], {
      cwd: workspacePath,
      env: importEnv,
      inheritEnv: false,
      ...(workload === undefined ? {} : { spawn: createWorkloadSpawn(workload) }),
      timeoutMs: importTimeoutMs,
      signal: options.signal
        ? AbortSignal.any([options.signal, completedImport.signal])
        : completedImport.signal,
      terminationGraceMs: options.importTerminationGraceMs,
      onOutput: (stream, output) => {
        if (stream !== 'stdout' || completionTimer !== undefined) return;
        pendingOutput += output;
        const lines = pendingOutput.split('\n');
        pendingOutput = (lines.pop() ?? '').slice(-512);
        if (!lines.some(line => line.replace(/\r$/, '') === `Imported session: ${kiloSessionId}`))
          return;
        // Kilo prints this after committing import; its instance disposal can leave the CLI alive.
        completionTimer = setTimeout(() => completedImport.abort(), 1_000);
      },
    }).finally(() => {
      if (completionTimer !== undefined) clearTimeout(completionTimer);
    });
    const importedBeforeCleanup =
      completedImport.signal.aborted &&
      !options.signal?.aborted &&
      importResult.terminationReason === 'abort';
    const importElapsedMs = Date.now() - importStartedAt;

    if (isTimeoutTermination(importResult)) {
      log(
        `kilo import finished outcome=timeout kiloSessionId=${kiloSessionId} input=${downloaded ? 'downloaded' : 'provided'} cwd=${workspacePath} home=${env.HOME ?? '(unset)'} elapsedMs=${importElapsedMs} timeoutMs=${importTimeoutMs}`
      );
      return fail(
        `kilo import timed out after ${importTimeoutMs}ms`,
        null,
        'import',
        'kilo_import_timeout',
        createSafeProcessDiagnostic(importResult)
      );
    }

    if (importResult.exitCode !== 0 && !importedBeforeCleanup) {
      log(
        `kilo import finished outcome=error exitCode=${importResult.exitCode} kiloSessionId=${kiloSessionId} input=${downloaded ? 'downloaded' : 'provided'} cwd=${workspacePath} home=${env.HOME ?? '(unset)'} elapsedMs=${importElapsedMs}`
      );
      return fail(
        `kilo import failed exitCode=${importResult.exitCode}`,
        null,
        'import',
        'kilo_import_failed',
        createSafeProcessDiagnostic(importResult)
      );
    }
    log(
      `kilo import finished outcome=${importedBeforeCleanup ? 'imported_cleanup' : 'ok'} exitCode=${importResult.exitCode} kiloSessionId=${kiloSessionId} input=${downloaded ? 'downloaded' : 'provided'} cwd=${workspacePath} home=${env.HOME ?? '(unset)'} elapsedMs=${importElapsedMs}`
    );

    if (options.restoreFiles === false) {
      log('file restoration delegated to saved worktree snapshot');
      return { ok: true, downloaded, imported: true, diffs: { applied: 0, skipped: 0, total: 0 } };
    }

    // Extract diffs in a subprocess so the full snapshot JSON is never loaded
    // into this process's heap — only the small diff array crosses the boundary.
    beginPhase('diffsMs');
    const uniqueDiffs =
      combinedDiffs !== undefined
        ? combinedDiffs
        : await extractDiffs(tmpPath, options.signal, env);
    if (uniqueDiffs === null) {
      return fail('failed to parse snapshot JSON', null, 'diffs');
    }
    const total = uniqueDiffs.length;

    if (total === 0) {
      log('no diffs to apply');
      return {
        ok: true,
        downloaded,
        imported: true,
        diffs: { applied: 0, skipped: 0, total: 0 },
      };
    }

    log(`found ${total} unique file diffs`);

    let applied = 0;
    let skipped = 0;
    const skippedDiffs: RestoreDiffSkip[] = [];
    // First-seen skip reason -> the first path that carried it. The record cap
    // below bounds the telemetry frame, but a reason that the first 100 skips do
    // not carry must still reach `buildRestoreIncompleteReport`; remembering one
    // path per reason (a small closed set) lets the post-pass restore it.
    const firstPathForReason = new Map<RestoreSkipReason, string>();
    const recordSkip = (file: string, reason: RestoreSkipReason): void => {
      if (!firstPathForReason.has(reason)) firstPathForReason.set(reason, file);
      if (skippedDiffs.length < MAX_RECORDED_SKIPPED_DIFFS) {
        skippedDiffs.push({ file, reason });
      }
    };

    const routing = routeRestoreDiffs(uniqueDiffs, workspacePath, options.roots);
    for (const diff of routing.outside) {
      log(`skipping diff outside every root file=${diff.file}`);
      recordSkip(diff.file, 'outside_workspace');
      skipped++;
    }
    if (routing.recoveredCount > 0) {
      log(`left ${routing.recoveredCount} diffs to the saved worktree recovery of their root`);
    }

    // Batch multiple unique-file patches per workspace root into one atomic
    // `git apply` before falling back to per-file recovery on failure.
    const batchGroups = new Map<string, Array<{ diff: SnapshotDiff; workspace: string }>>();
    for (const item of routing.routed) {
      if (!item.diff.patch) continue;
      const key = path.resolve(item.workspace);
      const group = batchGroups.get(key);
      if (group) {
        group.push(item);
      } else {
        batchGroups.set(key, [item]);
      }
    }
    const batchAppliedDiffs = new Set<SnapshotDiff>();
    const batchPreflight = new Map<SnapshotDiff, PatchPreflight>();
    for (const group of batchGroups.values()) {
      if (group.length <= 1) continue;
      const first = group[0];
      if (!first) continue;
      options.signal?.throwIfAborted();
      if (
        await applyPatchBatch(
          first.workspace,
          group.map(item => item.diff),
          gitContext,
          options.signal,
          batchPreflight
        )
      ) {
        for (const item of group) batchAppliedDiffs.add(item.diff);
      }
    }

    for (const { diff, workspace } of routing.routed) {
      options.signal?.throwIfAborted();
      if (diff.patch) {
        if (batchAppliedDiffs.has(diff)) {
          applied++;
          continue;
        }
        try {
          const outcome = await applyPatch(
            workspace,
            diff,
            gitContext,
            options.signal,
            batchPreflight.get(diff)
          );
          if (outcome.applied) {
            applied++;
          } else {
            recordSkip(diff.file, outcome.reason);
            skipped++;
          }
        } catch (err) {
          if (options.signal?.aborted) throw err;
          log(`failed to apply patch file=${diff.file}`);
          recordSkip(diff.file, 'patch_apply_failed');
          skipped++;
        }
        continue;
      }

      const outcome = applyDiffFallback(workspace, diff, workload);
      if (outcome.applied) {
        applied++;
        continue;
      }
      const fp = path.resolve(workspace, diff.file);
      if (outcome.reason === 'outside_workspace') {
        log(`skipping diff outside workspace file=${fp}`);
      } else if (outcome.reason === 'unlink_failed') {
        log(`failed to unlink diff file=${fp}`);
      } else if (outcome.reason === 'write_failed') {
        log(`failed to apply diff file=${fp}`);
      }
      recordSkip(diff.file, outcome.reason);
      skipped++;
    }

    const restoredTotal = total - routing.recoveredCount;
    log(`diffs applied=${applied} skipped=${skipped} total=${restoredTotal}`);
    if (skipped > 0) {
      // A skipped diff does not fail the restore: the worktree keeps whatever
      // applied, and the named reasons above are the report. Do NOT retry the
      // whole restore — a blind re-run is the defect this replaced. A targeted
      // retry acts on the recorded reasons and paths instead.
      log('restore incomplete; continuing with partially restored workspace');
    } else {
      log('completed successfully');
    }

    // Keep every distinct skip reason inside the record cap: reserve one record
    // for a reason the first 100 skips did not carry, so the report cannot
    // understate the reasons. A reserved record reuses that reason's first path.
    const retainedReasons = new Set(skippedDiffs.map(entry => entry.reason));
    const missingReasons = [...firstPathForReason.keys()].filter(
      reason => !retainedReasons.has(reason)
    );
    if (missingReasons.length > 0) {
      skippedDiffs.length = Math.max(0, MAX_RECORDED_SKIPPED_DIFFS - missingReasons.length);
      for (const reason of missingReasons) {
        skippedDiffs.push({ file: firstPathForReason.get(reason) ?? '', reason });
      }
    }

    const diffs: {
      applied: number;
      skipped: number;
      total: number;
      skippedDiffs?: RestoreDiffSkip[];
    } = { applied, skipped, total: restoredTotal };
    if (skipped > 0) {
      diffs.skippedDiffs = skippedDiffs;
    }
    return { ok: true, downloaded, imported: true, diffs };
  } finally {
    recordPhase();
    for (const shadowDir of gitContext.shadowDirs) {
      try {
        fs.rmSync(shadowDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } else {
      tryUnlink(tmpPath);
    }
  }
}

if (import.meta.main) {
  const rawArgs = process.argv.slice(2);
  let filePath: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === '--file') {
      filePath = rawArgs[++i];
    } else {
      positional.push(rawArgs[i]);
    }
  }

  const [kiloSessionId, workspacePath] = positional;
  if (!kiloSessionId || !workspacePath) {
    console.log(
      JSON.stringify({
        ok: false,
        error: 'Usage: kilo-restore-session [--file <path>] <kiloSessionId> <workspacePath>',
        code: null,
        step: 'download',
      })
    );
    process.exit(1);
  }
  void restoreSession(kiloSessionId, workspacePath, filePath).then(result => {
    console.log(JSON.stringify(result));
    process.exit(result.ok ? 0 : 1);
  });
}
