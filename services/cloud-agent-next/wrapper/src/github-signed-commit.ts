import fs from 'node:fs/promises';
import { z } from 'zod';
import { FULL_COMMIT_HASH, immutableGit } from './commit-objects.js';
import {
  hardenedWorkloadGitOptions,
  type WorkloadIdentity,
} from './control-plane/workload-identity.js';
import { gitCredentialRecordPath } from './control/git-credentials.js';
import { MAX_SIGNED_COMMIT_GRAPHQL_BYTES } from './github-signed-commit-limits.js';
import { git, type ExecResult, type GitOptions } from './utils.js';

/**
 * Publishes an auto-commit as a GitHub-signed commit.
 *
 * `contents:write` App installation tokens cannot sign commits they build with
 * Git, and Kilo-Org repositories require a signature on every commit that
 * reaches a pull request. GitHub signs commits it creates itself, so the local
 * commit is replayed through the `createCommitOnBranch` mutation instead of
 * `git push`. The local commit stays authoritative for hooks, file modes and
 * the message; the branch is moved onto the signed commit afterwards.
 *
 * A repository outside Kilo-Org never calls this path: it keeps the local
 * commit and the Git push exactly as before. Inside Kilo-Org the API path is
 * the only way to publish, because an unsigned commit could not merge. When the
 * change cannot be expressed there (a submodule or mode change, a change set
 * too large for one request, a rejected request) the auto-commit reports a push
 * failure and keeps the local commit instead of pushing it unsigned.
 */

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const GITHUB_API_TIMEOUT_MS = 20_000;
const GITHUB_LOCAL_TIMEOUT_MS = 30_000;
const GITHUB_NETWORK_TIMEOUT_MS = 60_000;
// One request carries every added file as base64 through the SCM broker's 6 MiB
// GraphQL inspection cap. 4 MiB raw files base64-encode to ~5.33 MiB, leaving
// headroom for up to 1,000 file paths, the 64 KiB commit message, and JSON framing.
export const MAX_SIGNED_COMMIT_FILES = 1_000;
export const MAX_SIGNED_COMMIT_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_SIGNED_COMMIT_TOTAL_BYTES = 4 * 1024 * 1024;
export { MAX_SIGNED_COMMIT_GRAPHQL_BYTES };
const MAX_SIGNED_COMMIT_MESSAGE_BYTES = 64 * 1024;
const MAX_DIFF_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_DETAIL_CHARS = 300;

const COMMIT_MUTATION = `mutation KiloCreateCommitOnBranch($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit { oid }
  }
}`;

const GraphQlErrorSchema = z.object({
  message: z.string(),
  type: z.string().nullish(),
});

const CommitMutationSchema = z.object({
  data: z
    .object({
      createCommitOnBranch: z.object({ commit: z.object({ oid: z.string() }) }).nullish(),
    })
    .nullish(),
  errors: z.array(GraphQlErrorSchema).nullish(),
});

const RefResponseSchema = z.object({
  message: z.string().optional(),
});

const CommitVerificationSchema = z.object({
  commit: z.object({
    verification: z
      .object({
        verified: z.boolean(),
      })
      .nullish(),
  }),
});

export type GitHubRepository = { owner: string; repo: string };

export type GitHubSignedCommitOptions = {
  workspacePath: string;
  /** The resolved clone URL of the repository to publish to. Defaults to the configured origin remote. */
  remoteUrl?: string;
  branch: string;
  /** The validated upstream remote-tracking ref, e.g. `origin/feature`; undefined means none. */
  upstream: string | undefined;
  env?: NodeJS.ProcessEnv;
  workload?: WorkloadIdentity;
  signal?: AbortSignal;
  log: (message: string) => void;
  fetchImpl?: typeof fetch;
};

export type GitHubSignedCommitOutcome =
  | {
      kind: 'committed';
      commitOid: string;
      commitMessage: string;
      localSync: 'synced' | 'deferred';
    }
  | { kind: 'not_required' }
  | { kind: 'unavailable'; reason: string }
  | {
      kind: 'failed';
      reason: string;
      unknown: boolean;
      remoteBranchChanged?: boolean;
    };

function unavailable(reason: string): GitHubSignedCommitOutcome {
  return { kind: 'unavailable', reason };
}

function failed(
  reason: string,
  options: { unknown?: boolean; remoteBranchChanged?: boolean } = {}
): GitHubSignedCommitOutcome {
  return {
    kind: 'failed',
    reason,
    unknown: options.unknown ?? false,
    ...(options.remoteBranchChanged === true ? { remoteBranchChanged: true } : {}),
  };
}

/** Only `github.com` is signed through this path; another host keeps the Git push. */
export function parseGitHubRepository(remoteUrl: string): GitHubRepository | null {
  const value = remoteUrl.trim();
  if (value.length === 0) return null;
  let path: string | undefined;
  if (value.includes('://')) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' && url.protocol !== 'http:' && url.protocol !== 'ssh:')
        return null;
      if (url.hostname !== 'github.com') return null;
      path = url.pathname;
    } catch {
      return null;
    }
  } else {
    const scp = /^(?:[^@/\s]+@)?github\.com:(.+)$/.exec(value);
    if (scp === null) return null;
    path = scp[1];
  }
  const segments = path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .split('/');
  if (segments.length !== 2) return null;
  const [owner, repo] = segments;
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { owner, repo };
}

type CredentialRecord = {
  protocol: string | undefined;
  host: string | undefined;
  path: string | undefined;
  username: string | undefined;
  password: string | undefined;
  malformed: boolean;
  fields: number;
};

function parseCredentialRecords(content: string): CredentialRecord[] {
  const records: CredentialRecord[] = [];
  let current: CredentialRecord = {
    protocol: undefined,
    host: undefined,
    path: undefined,
    username: undefined,
    password: undefined,
    malformed: false,
    fields: 0,
  };
  const finish = (): void => {
    if (current.fields > 0) records.push(current);
    current = {
      protocol: undefined,
      host: undefined,
      path: undefined,
      username: undefined,
      password: undefined,
      malformed: false,
      fields: 0,
    };
  };
  for (const line of content.split('\n')) {
    if (line === '') {
      finish();
      continue;
    }
    current.fields += 1;
    const separator = line.indexOf('=');
    if (separator <= 0) {
      current.malformed = true;
      continue;
    }
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    switch (key) {
      case 'protocol':
        current.protocol = value;
        break;
      case 'host':
        current.host = value;
        break;
      case 'path':
        current.path = value;
        break;
      case 'username':
        current.username = value;
        break;
      case 'password':
        current.password = value;
        break;
      default:
        current.malformed = true;
    }
  }
  finish();
  return records;
}

function usableRecord(record: CredentialRecord): string | undefined {
  if (record.malformed || record.protocol !== 'https') return undefined;
  if (record.fields !== 4 && record.fields !== 5) return undefined;
  if (record.username === undefined || record.username === '') return undefined;
  return record.password !== undefined && record.password !== '' ? record.password : undefined;
}

function normalizeRecordPath(value: string): string {
  return value.endsWith('.git') ? value.slice(0, -4) : value;
}

/**
 * The credential the image's Git helper would answer with for this repository:
 * a path-qualified record with its own alias in a multi-repository workspace,
 * or the single host record of a legacy workspace. A host that has records but
 * none for this repository fails closed, exactly as the helper does.
 */
export function githubTokenFromCredentialRecords(
  content: string,
  repository: GitHubRepository
): string | undefined {
  const records = parseCredentialRecords(content).filter(record => record.host === 'github.com');
  if (records.length === 0) return undefined;
  const wanted = normalizeRecordPath(`${repository.owner}/${repository.repo}`);
  const pathMatches = records.filter(
    record =>
      record.path !== undefined &&
      usableRecord(record) !== undefined &&
      normalizeRecordPath(record.path) === wanted
  );
  if (pathMatches.length === 1) return usableRecord(pathMatches[0]);
  if (pathMatches.length > 1) return undefined;
  if (records.length === 1 && records[0].path === undefined) return usableRecord(records[0]);
  return undefined;
}

async function resolveToken(
  repository: GitHubRepository,
  env: NodeJS.ProcessEnv | undefined
): Promise<string | undefined> {
  const home = env?.SESSION_HOME ?? env?.HOME;
  if (home !== undefined && home !== '') {
    try {
      const content = await fs.readFile(gitCredentialRecordPath(home), 'utf8');
      const token = githubTokenFromCredentialRecords(content, repository);
      if (token !== undefined) return token;
      if (parseCredentialRecords(content).some(record => record.host === 'github.com'))
        return undefined;
    } catch {
      // No record file: the helper falls back to the environment token.
    }
  }
  const fromEnv = env?.GH_TOKEN?.trim() ?? env?.GITHUB_TOKEN?.trim() ?? '';
  return fromEnv === '' ? undefined : fromEnv;
}

type ApiResult = { status: number; body: unknown } | { error: string; unknown: boolean };

/** 4xx is a definitive client rejection; 2xx and 5xx leave the remote outcome uncertain. */
function isUncertainStatus(status: number): boolean {
  return status < 400 || status >= 500;
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' && reason !== '' ? reason : 'request aborted');
}

/**
 * Reads a response body without losing stream, timeout, or caller-abort errors.
 * Cancelling the reader releases a stalled body as soon as either signal fires,
 * and the abort listener is always detached before returning.
 */
async function readResponseText(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw abortError(signal);
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const cancel = (reason: unknown): Promise<void> => reader.cancel(reason).catch(() => {});
  const onAbort = (): void => {
    void cancel(signal.reason);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw abortError(signal);
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    if (signal.aborted) throw abortError(signal);
    return text;
  } catch (error) {
    void cancel(error);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

async function requestGitHub(input: {
  path: string;
  token: string;
  body?: unknown;
  method?: 'GET' | 'POST';
  signal?: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<ApiResult> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('GitHub API request timed out')),
    GITHUB_API_TIMEOUT_MS
  );
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;
  try {
    const response = await input.fetchImpl(`${GITHUB_API_BASE}${input.path}`, {
      method: input.method ?? 'POST',
      headers: {
        Authorization: `Bearer ${input.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        ...(input.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        'User-Agent': 'kilocode-cloud-agent',
      },
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      signal,
    });
    let text: string;
    try {
      text = await readResponseText(response, signal);
    } catch (error) {
      // A received 4xx status is a definitive rejection even when its body cannot be read.
      if (!isUncertainStatus(response.status)) return { status: response.status, body: undefined };
      throw error;
    }
    if (text.trim() === '') {
      if (isSuccessStatus(response.status))
        return {
          error: `GitHub API returned an empty response (HTTP ${response.status})`,
          unknown: true,
        };
      return { status: response.status, body: undefined };
    }
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      if (isSuccessStatus(response.status))
        return {
          error: `GitHub API returned an invalid JSON response (HTTP ${response.status})`,
          unknown: true,
        };
      return { status: response.status, body: undefined };
    }
  } catch (error) {
    if (input.signal?.aborted === true) return { error: 'cancelled', unknown: true };
    if (controller.signal.aborted) return { error: 'GitHub API request timed out', unknown: true };
    const message = error instanceof Error ? error.message : 'request failed';
    return { error: message.slice(0, MAX_ERROR_DETAIL_CHARS), unknown: true };
  } finally {
    clearTimeout(timer);
  }
}

type FileChange = {
  oldMode: string;
  newMode: string;
  newSha: string;
  status: string;
  path: string;
};

/** `git diff-tree -z --raw` emits `:<old> <new> <oldsha> <newsha> <status>\0<path>\0`. */
export function parseRawTreeDiff(bytes: Uint8Array): FileChange[] | null {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const tokens: string[] = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0) continue;
    try {
      tokens.push(decoder.decode(bytes.subarray(start, index)));
    } catch {
      return null;
    }
    start = index + 1;
  }
  if (start !== bytes.length) return null;
  const changes: FileChange[] = [];
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const header = tokens[index];
    const path = tokens[index + 1];
    if (!header.startsWith(':')) return null;
    const fields = header.slice(1).split(' ');
    if (fields.length !== 5) return null;
    const [oldMode, newMode, , newSha, status] = fields;
    if (!['A', 'M', 'T', 'D'].includes(status)) return null;
    if (path.length === 0) return null;
    changes.push({ oldMode, newMode, newSha, status, path });
  }
  return changes;
}

export type FileAddition = { path: string; contents: string };
export type FileDeletion = { path: string };

type CollectedChanges =
  | { kind: 'ok'; additions: FileAddition[]; deletions: FileDeletion[] }
  | { kind: 'unavailable'; reason: string };

type BatchHeader = { oid: string; type: string; size: number };

function parseBatchHeader(bytes: Uint8Array): BatchHeader | null {
  const fields = Buffer.from(bytes).toString('utf8').split(' ');
  if (fields.length !== 3) return null;
  const [oid, type, rawSize] = fields;
  if (!FULL_COMMIT_HASH.test(oid)) return null;
  if (!/^\d+$/.test(rawSize)) return null;
  const size = Number(rawSize);
  if (!Number.isSafeInteger(size)) return null;
  return { oid, type, size };
}

function uniqueValidShas(shas: readonly string[]): string[] {
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const sha of shas) {
    if (!FULL_COMMIT_HASH.test(sha) || seen.has(sha)) continue;
    seen.add(sha);
    valid.push(sha);
  }
  return valid;
}

export type BatchedGitBlobReader = {
  readSizes: (shas: readonly string[]) => Promise<Map<string, number | undefined>>;
  readBlobs: (shas: readonly string[]) => Promise<Map<string, Buffer | undefined>>;
};

/**
 * Reads blob sizes and raw blob contents with at most one `git cat-file
 * --batch-check` and one `git cat-file --batch` subprocess, fed deduplicated
 * full object IDs on stdin. Binary payloads are parsed from raw stdout bytes.
 */
export function createBatchedGitBlobReader(
  local: (
    args: string[],
    extra?: Pick<GitOptions, 'maxOutputBytes' | 'stdin'>
  ) => Promise<ExecResult>
): BatchedGitBlobReader {
  const knownSizes = new Map<string, number>();

  const seedUndefined = <V>(
    shas: readonly string[],
    out: Map<string, V | undefined>
  ): Map<string, V | undefined> => {
    for (const sha of shas) out.set(sha, undefined);
    return out;
  };

  return {
    async readSizes(shas) {
      const sizes = seedUndefined(shas, new Map<string, number | undefined>());
      const valid = uniqueValidShas(shas);
      if (valid.length === 0) return sizes;
      const result = await local(
        ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
        {
          stdin: `${valid.join('\n')}\n`,
          maxOutputBytes: Math.max(1024, valid.length * 256 + 64),
        }
      );
      const bytes = result.stdoutBytes;
      if (
        result.exitCode !== 0 ||
        result.terminationReason !== undefined ||
        result.stdoutTruncated === true ||
        !bytes ||
        bytes.length === 0 ||
        bytes[bytes.length - 1] !== 0x0a
      )
        return sizes;
      const lines = bytes.toString('utf8').split('\n');
      lines.pop();
      if (lines.length !== valid.length) return sizes;
      const parsed: { sha: string; size: number | undefined }[] = [];
      for (let index = 0; index < valid.length; index += 1) {
        const header = parseBatchHeader(Buffer.from(lines[index], 'utf8'));
        if (header === null || header.oid !== valid[index]) return sizes;
        parsed.push({
          sha: valid[index],
          size: header.type === 'blob' ? header.size : undefined,
        });
      }
      for (const entry of parsed) {
        sizes.set(entry.sha, entry.size);
        if (entry.size !== undefined) knownSizes.set(entry.sha, entry.size);
      }
      return sizes;
    },

    async readBlobs(shas) {
      const blobs = seedUndefined(shas, new Map<string, Buffer | undefined>());
      const valid = uniqueValidShas(shas);
      if (valid.length === 0) return blobs;
      let totalKnown = 0;
      let allKnown = true;
      for (const sha of valid) {
        const size = knownSizes.get(sha);
        if (size === undefined) {
          allKnown = false;
          break;
        }
        totalKnown += size;
      }
      const result = await local(['cat-file', '--batch'], {
        stdin: `${valid.join('\n')}\n`,
        maxOutputBytes:
          (allKnown ? totalKnown : MAX_SIGNED_COMMIT_TOTAL_BYTES) + valid.length * 128 + 64,
      });
      const bytes = result.stdoutBytes;
      if (
        result.exitCode !== 0 ||
        result.terminationReason !== undefined ||
        result.stdoutTruncated === true ||
        !bytes
      )
        return blobs;
      const parsed = new Map<string, Buffer>();
      let offset = 0;
      for (const sha of valid) {
        const newline: number = bytes.indexOf(0x0a, offset);
        if (newline < 0) return blobs;
        const header = parseBatchHeader(bytes.subarray(offset, newline));
        if (header === null || header.oid !== sha || header.type !== 'blob') return blobs;
        const cached = knownSizes.get(sha);
        if (cached !== undefined && cached !== header.size) return blobs;
        const contentStart: number = newline + 1;
        const contentEnd = contentStart + header.size;
        if (contentEnd >= bytes.length || bytes[contentEnd] !== 0x0a) return blobs;
        parsed.set(sha, bytes.subarray(contentStart, contentEnd));
        offset = contentEnd + 1;
      }
      if (offset !== bytes.length) return blobs;
      for (const [sha, blob] of parsed) blobs.set(sha, blob);
      return blobs;
    },
  };
}

export async function collectFileChanges(input: {
  changes: readonly FileChange[];
  readSize?: (sha: string) => Promise<number | undefined>;
  readBlob?: (sha: string, size: number) => Promise<Buffer | undefined>;
  readSizes?: (shas: readonly string[]) => Promise<Map<string, number | undefined>>;
  readBlobs?: (shas: readonly string[]) => Promise<Map<string, Buffer | undefined>>;
}): Promise<CollectedChanges> {
  if (input.changes.length > MAX_SIGNED_COMMIT_FILES)
    return {
      kind: 'unavailable',
      reason: 'the change set is too large for one signed commit request',
    };

  const deletions: FileDeletion[] = [];
  const pending: FileChange[] = [];
  for (const change of input.changes) {
    if (change.status === 'D') {
      deletions.push({ path: change.path });
      continue;
    }
    if (change.newMode === '160000')
      return {
        kind: 'unavailable',
        reason: 'a submodule change cannot be committed through the API',
      };
    if (change.newMode === '120000')
      return {
        kind: 'unavailable',
        reason: 'a symlink change cannot be committed through the API',
      };
    if (change.newMode !== '100644' && change.newMode !== '100755')
      return {
        kind: 'unavailable',
        reason: `file mode ${change.newMode} cannot be committed through the API`,
      };
    if (change.oldMode === '000000' && change.newMode !== '100644')
      return {
        kind: 'unavailable',
        reason: 'a new executable or symlink cannot be committed through the API',
      };
    if (change.oldMode !== '000000' && change.oldMode !== change.newMode)
      return {
        kind: 'unavailable',
        reason: 'a file mode change cannot be committed through the API',
      };
    pending.push(change);
  }
  if (pending.length === 0) return { kind: 'ok', additions: [], deletions };

  const uniqueShas: string[] = [];
  const seen = new Set<string>();
  for (const change of pending) {
    if (seen.has(change.newSha)) continue;
    seen.add(change.newSha);
    uniqueShas.push(change.newSha);
  }

  let sizes: Map<string, number | undefined>;
  if (input.readSizes !== undefined) {
    sizes = await input.readSizes(uniqueShas);
  } else if (input.readSize !== undefined) {
    sizes = new Map<string, number | undefined>();
    for (const sha of uniqueShas) sizes.set(sha, await input.readSize(sha));
  } else {
    return { kind: 'unavailable', reason: 'a changed file could not be read' };
  }

  let totalBytes = 0;
  for (const change of pending) {
    const size = sizes.get(change.newSha);
    if (size === undefined || !Number.isSafeInteger(size) || size < 0)
      return { kind: 'unavailable', reason: 'a changed file could not be read' };
    if (size > MAX_SIGNED_COMMIT_FILE_BYTES)
      return {
        kind: 'unavailable',
        reason: 'a changed file is too large for one signed commit request',
      };
    totalBytes += size;
    if (totalBytes > MAX_SIGNED_COMMIT_TOTAL_BYTES)
      return {
        kind: 'unavailable',
        reason: 'the change set is too large for one signed commit request',
      };
  }

  let blobs: Map<string, Buffer | undefined>;
  if (input.readBlobs !== undefined) {
    blobs = await input.readBlobs(uniqueShas);
  } else if (input.readBlob !== undefined) {
    blobs = new Map<string, Buffer | undefined>();
    for (const sha of uniqueShas) {
      const size = sizes.get(sha);
      if (size === undefined) continue;
      blobs.set(sha, await input.readBlob(sha, size));
    }
  } else {
    return { kind: 'unavailable', reason: 'a changed file could not be read' };
  }

  const additions: FileAddition[] = [];
  for (const change of pending) {
    const size = sizes.get(change.newSha);
    const blob = blobs.get(change.newSha);
    if (size === undefined || blob === undefined || blob.length !== size)
      return { kind: 'unavailable', reason: 'a changed file could not be read' };
    additions.push({ path: change.path, contents: blob.toString('base64') });
  }
  return { kind: 'ok', additions, deletions };
}

type ParsedMessage = { headline: string; body: string | undefined };

function parseCommitMessage(bytes: Uint8Array): ParsedMessage | null {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\r\n').join('\n');
  const lines = text.split('\n');
  let index = 0;
  while (index < lines.length && lines[index].trim() === '') index += 1;
  const headline = lines[index]?.trim() ?? '';
  if (headline === '') return null;
  const body = lines
    .slice(index + 1)
    .join('\n')
    .trim();
  return { headline, body: body === '' ? undefined : body };
}

function mutationError(
  result: z.infer<typeof CommitMutationSchema>,
  status: number
): {
  reason: string;
  stale: boolean;
} {
  const errors = result.errors ?? [];
  if (errors.length > 0) {
    const reason = errors
      .map(error => error.message)
      .join('; ')
      .slice(0, MAX_ERROR_DETAIL_CHARS);
    const stale = errors.some(error =>
      /STALE_DATA|expectedHeadOid|not the current head/i.test(
        `${error.type ?? ''} ${error.message}`
      )
    );
    return { reason: reason === '' ? `GitHub API returned HTTP ${status}` : reason, stale };
  }
  return { reason: `GitHub API returned an unexpected response (HTTP ${status})`, stale: false };
}

export async function publishSignedCommit(
  options: GitHubSignedCommitOptions
): Promise<GitHubSignedCommitOutcome> {
  const { workspacePath, branch, upstream, env, signal, log } = options;
  const {
    workload,
    configArgs: gitConfigArgs,
    spawn: workloadSpawn,
    env: hardenedEnv,
  } = hardenedWorkloadGitOptions(
    env === undefined
      ? undefined
      : { ...env, GIT_CONFIG: undefined, GIT_CONFIG_PARAMETERS: undefined },
    options.workload
  );
  hardenedEnv.GIT_CONFIG = undefined;
  hardenedEnv.GIT_CONFIG_PARAMETERS = undefined;
  const trackingUpstream = upstream !== undefined;
  const fetchImpl = options.fetchImpl ?? fetch;
  const run = (args: string[], timeoutMs: number): Promise<ExecResult> =>
    git(args, {
      cwd: workspacePath,
      configArgs: gitConfigArgs,
      ...(workloadSpawn === undefined ? {} : { spawn: workloadSpawn }),
      env: hardenedEnv,
      inheritEnv: false,
      timeoutMs,
      signal,
    });
  const local = (
    args: string[],
    extra: Pick<GitOptions, 'maxOutputBytes' | 'stdin'> = {}
  ): Promise<ExecResult> =>
    immutableGit(workspacePath, args, {
      timeoutMs: GITHUB_LOCAL_TIMEOUT_MS,
      signal,
      ...(workload === undefined ? {} : { workload }),
      ...extra,
    });
  const localOid = async (ref: string): Promise<string | undefined> => {
    const result = await local(['rev-parse', '--verify', ref]);
    const value = result.exitCode === 0 ? result.stdout.trim() : '';
    return FULL_COMMIT_HASH.test(value) ? value : undefined;
  };
  const treeOf = async (commit: string): Promise<string | undefined> =>
    localOid(`${commit}^{tree}`);
  let kiloOrg = false;

  try {
    let remoteUrl = options.remoteUrl;
    if (remoteUrl === undefined) {
      const origin = await run(['remote', 'get-url', 'origin'], GITHUB_LOCAL_TIMEOUT_MS);
      if (origin.exitCode !== 0 || origin.terminationReason !== undefined)
        return { kind: 'not_required' };
      remoteUrl = origin.stdout.trim();
    }
    const repository = parseGitHubRepository(remoteUrl);
    // Signed commits are required only in Kilo-Org; every other repository keeps
    // the local commit and the Git push without touching the API.
    if (repository === null || repository.owner.toLowerCase() !== 'kilo-org')
      return { kind: 'not_required' };
    kiloOrg = true;
    if (upstream !== undefined && !upstream.startsWith('origin/'))
      return unavailable('the branch tracks a remote other than origin');
    const token = await resolveToken(repository, env);
    if (token === undefined)
      return unavailable('no GitHub credential is available for the repository');

    const localHead = await localOid('HEAD^{commit}');
    if (localHead === undefined) return unavailable('the local commit could not be read');
    const parent = await localOid('HEAD^^{commit}');
    if (parent === undefined) return unavailable('the commit has no parent to append to');

    const lsRemote = await run(
      ['ls-remote', '--heads', remoteUrl, `refs/heads/${branch}`],
      GITHUB_NETWORK_TIMEOUT_MS
    );
    if (lsRemote.exitCode !== 0 || lsRemote.terminationReason !== undefined)
      return failed('git ls-remote failed', { unknown: true });
    const remoteTip = parseRemoteHead(lsRemote.stdout, branch);

    let expectedHeadOid = parent;
    let baseCommit = parent;
    const createBranch = remoteTip === undefined;
    if (createBranch) {
      // A new branch has no remote tip to append to. Use the newest local
      // commit the remote does not have yet and keep its parent as the base, so
      // local commits are replayed as one signed commit on a commit GitHub
      // already stores.
      const unpushed = await local(['rev-list', '--first-parent', localHead, '--not', '--remotes']);
      const commits =
        unpushed.exitCode === 0
          ? unpushed.stdout
              .split('\n')
              .map(line => line.trim())
              .filter(line => FULL_COMMIT_HASH.test(line))
          : [];
      const oldest = commits.at(-1);
      const base = oldest === undefined ? undefined : await localOid(`${oldest}^^{commit}`);
      if (base === undefined) {
        return unavailable(
          'the commit to publish is not on the remote, so the branch cannot be created through the API'
        );
      }
      expectedHeadOid = base;
      baseCommit = base;
    } else if (remoteTip !== undefined) {
      expectedHeadOid = remoteTip;
      baseCommit = remoteTip;
      if (remoteTip !== parent) {
        const fetched = await run(
          ['fetch', '--no-tags', remoteUrl, `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
          GITHUB_NETWORK_TIMEOUT_MS
        );
        if (fetched.exitCode !== 0 || fetched.terminationReason !== undefined)
          return failed('git fetch failed', { unknown: true });
        const fetchedTip = await localOid(`refs/remotes/origin/${branch}^{commit}`);
        if (fetchedTip !== undefined) {
          expectedHeadOid = fetchedTip;
          baseCommit = fetchedTip;
        }
        let alreadyPublished = baseCommit === localHead;
        if (!alreadyPublished) {
          const localTree = await treeOf(localHead);
          const remoteTree = await treeOf(baseCommit);
          alreadyPublished = localTree !== undefined && localTree === remoteTree;
        }
        if (alreadyPublished) {
          const localSync = await syncLocal({
            run,
            log,
            remoteUrl,
            branch,
            trackingUpstream,
            commitOid: baseCommit,
            localHead,
            skipFetch: true,
          });
          return { kind: 'committed', commitOid: baseCommit, commitMessage: '', localSync };
        }
        const ancestor = await local(['merge-base', '--is-ancestor', baseCommit, localHead]);
        if (ancestor.exitCode !== 0)
          return failed('the remote branch has commits that are not in the local branch', {
            remoteBranchChanged: true,
          });
      }
    }

    const diff = await local(
      ['diff-tree', '-r', '-z', '--no-renames', '--raw', '--no-commit-id', baseCommit, localHead],
      { maxOutputBytes: MAX_DIFF_BYTES }
    );
    if (
      diff.exitCode !== 0 ||
      diff.terminationReason !== undefined ||
      !diff.stdoutBytes ||
      diff.stdoutTruncated === true
    )
      return unavailable('the changed paths could not be read');
    const changes = parseRawTreeDiff(diff.stdoutBytes);
    if (changes === null) return unavailable('the changed paths could not be read');

    const blobReader = createBatchedGitBlobReader(local);
    const collected = await collectFileChanges({
      changes,
      readSizes: shas => blobReader.readSizes(shas),
      readBlobs: shas => blobReader.readBlobs(shas),
    });
    if (collected.kind === 'unavailable') return unavailable(collected.reason);

    const messageResult = await local(['cat-file', 'commit', localHead], {
      maxOutputBytes: MAX_SIGNED_COMMIT_MESSAGE_BYTES + 64 * 1024,
    });
    if (messageResult.exitCode !== 0 || !messageResult.stdoutBytes)
      return unavailable('the commit message could not be read');
    if (messageResult.stdoutTruncated === true)
      return unavailable('the commit message is too large for a signed commit');
    const separator = messageResult.stdoutBytes.indexOf('\n\n');
    if (separator < 0) return unavailable('the commit message could not be read');
    const message = parseCommitMessage(messageResult.stdoutBytes.subarray(separator + 2));
    if (message === null) return unavailable('the commit message is empty');
    const buildMutationPayload = (headOid: string) => ({
      query: COMMIT_MUTATION,
      variables: {
        input: {
          branch: {
            repositoryNameWithOwner: `${repository.owner}/${repository.repo}`,
            branchName: branch,
          },
          expectedHeadOid: headOid,
          message: {
            headline: message.headline,
            ...(message.body === undefined ? {} : { body: message.body }),
          },
          fileChanges: {
            additions: collected.additions,
            deletions: collected.deletions,
          },
        },
      },
    });
    if (
      Buffer.byteLength(JSON.stringify(buildMutationPayload(expectedHeadOid)), 'utf8') >
      MAX_SIGNED_COMMIT_GRAPHQL_BYTES
    ) {
      return unavailable('the signed commit request exceeds the 6 MiB API payload limit');
    }

    const sameMessage = (left: ParsedMessage | null, right: ParsedMessage): boolean =>
      left !== null && left.headline === right.headline && left.body === right.body;
    const isCancelled = (): boolean => signal?.aborted === true;

    const verifyPublishedCommit = async (oid: string): Promise<boolean> => {
      if (isCancelled()) return false;
      const localTree = await treeOf(localHead);
      if (localTree === undefined) return false;
      const publishedTree = await treeOf(oid);
      if (publishedTree !== localTree) return false;
      const raw = await local(['cat-file', 'commit', oid], {
        maxOutputBytes: MAX_SIGNED_COMMIT_MESSAGE_BYTES + 64 * 1024,
      });
      if (
        raw.exitCode !== 0 ||
        raw.terminationReason !== undefined ||
        raw.stdoutTruncated === true ||
        !raw.stdoutBytes
      )
        return false;
      const bytes = raw.stdoutBytes;
      const separator = bytes.indexOf('\n\n');
      if (separator < 0) return false;
      const publishedMessage = parseCommitMessage(bytes.subarray(separator + 2));
      if (!sameMessage(publishedMessage, message)) return false;
      const headers = Buffer.from(bytes.subarray(0, separator)).toString('utf8').split('\n');
      const parents = headers
        .filter(line => line.startsWith('parent '))
        .map(line => line.slice('parent '.length).trim());
      if (parents.length > 1) return false;
      if (parents.length === 1) {
        if (!FULL_COMMIT_HASH.test(parents[0]) || parents[0] !== expectedHeadOid) return false;
      } else {
        const publishedParent = await localOid(`${oid}^^{commit}`);
        if (publishedParent !== expectedHeadOid) return false;
      }
      const fullHeaders =
        headers.some(line => line.startsWith('author ')) &&
        headers.some(line => line.startsWith('committer '));
      const hasSignature = headers.some(
        line => line.startsWith('gpgsig ') || line.startsWith('gpgsig-sha256 ')
      );
      if (!fullHeaders || !hasSignature) return false;
      if (isCancelled()) return false;
      // Verify through GitHub, not a local `git verify-commit`: repository-local
      // GPG configuration can both execute programs and forge a trusted result.
      const verification = await requestGitHub({
        path: `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/commits/${encodeURIComponent(oid)}`,
        token,
        method: 'GET',
        ...(signal === undefined ? {} : { signal }),
        fetchImpl,
      });
      if ('error' in verification) return false;
      if (!isSuccessStatus(verification.status)) return false;
      const parsedVerification = CommitVerificationSchema.safeParse(verification.body);
      return (
        parsedVerification.success && parsedVerification.data.commit.verification?.verified === true
      );
    };

    const reconcileMutation = async (
      baseFailure: GitHubSignedCommitOutcome
    ): Promise<GitHubSignedCommitOutcome> => {
      if (baseFailure.kind !== 'failed' || !baseFailure.unknown) return baseFailure;
      if (isCancelled()) return baseFailure;
      try {
        const remoteProbe = await run(
          ['ls-remote', '--heads', remoteUrl, `refs/heads/${branch}`],
          GITHUB_NETWORK_TIMEOUT_MS
        );
        if (
          remoteProbe.exitCode !== 0 ||
          remoteProbe.terminationReason !== undefined ||
          isCancelled()
        )
          return baseFailure;
        const remoteHead = parseRemoteHead(remoteProbe.stdout, branch);
        if (remoteHead === undefined || remoteHead === expectedHeadOid) return baseFailure;
        const fetched = await run(
          ['fetch', '--no-tags', remoteUrl, remoteHead],
          GITHUB_NETWORK_TIMEOUT_MS
        );
        if (fetched.exitCode !== 0 || fetched.terminationReason !== undefined || isCancelled())
          return baseFailure;
        if (!(await verifyPublishedCommit(remoteHead))) return baseFailure;
        const localSync = await syncLocal({
          run,
          log,
          remoteUrl,
          branch,
          trackingUpstream,
          commitOid: remoteHead,
          localHead,
        });
        log(`auto-commit: reconciled published signed commit ${remoteHead}`);
        return {
          kind: 'committed',
          commitOid: remoteHead,
          commitMessage:
            message.body === undefined
              ? message.headline
              : `${message.headline}\n\n${message.body}`,
          localSync,
        };
      } catch {
        return baseFailure;
      }
    };

    if (createBranch) {
      const created = await requestGitHub({
        path: `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/git/refs`,
        token,
        body: { ref: `refs/heads/${branch}`, sha: baseCommit },
        ...(signal === undefined ? {} : { signal }),
        fetchImpl,
      });
      if ('error' in created) return failed(created.error, { unknown: created.unknown });
      if (created.status === 201) {
        expectedHeadOid = baseCommit;
      } else {
        const refError = RefResponseSchema.safeParse(created.body);
        const detail =
          refError.success && refError.data.message !== undefined
            ? refError.data.message.slice(0, MAX_ERROR_DETAIL_CHARS)
            : '';
        if (created.status === 422 && /already exists/i.test(detail))
          return failed('the remote branch changed while publishing', {
            remoteBranchChanged: true,
          });
        if (created.status === 422)
          return unavailable(
            'the local history is not on the remote, so the branch cannot be created through the API'
          );
        return failed(`GitHub could not create the branch: ${detail || `HTTP ${created.status}`}`, {
          unknown: isUncertainStatus(created.status),
        });
      }
    }

    const mutation = await requestGitHub({
      path: '/graphql',
      token,
      body: buildMutationPayload(expectedHeadOid),
      ...(signal === undefined ? {} : { signal }),
      fetchImpl,
    });
    if ('error' in mutation) {
      const baseFailure = failed(mutation.error, { unknown: mutation.unknown });
      return mutation.unknown ? reconcileMutation(baseFailure) : baseFailure;
    }
    const parsed = CommitMutationSchema.safeParse(mutation.body);
    if (!parsed.success) {
      const uncertain = isUncertainStatus(mutation.status);
      const baseFailure = failed(
        `GitHub API returned an unexpected response (HTTP ${mutation.status})`,
        { unknown: uncertain }
      );
      return uncertain ? reconcileMutation(baseFailure) : baseFailure;
    }
    const failure = mutationError(parsed.data, mutation.status);
    const oid = parsed.data.data?.createCommitOnBranch?.commit.oid;
    if (mutation.status < 200 || mutation.status >= 300) {
      const uncertain = isUncertainStatus(mutation.status);
      const baseFailure = failed(failure.reason, {
        unknown: uncertain,
        remoteBranchChanged: !uncertain && failure.stale,
      });
      return uncertain ? reconcileMutation(baseFailure) : baseFailure;
    }
    if ((parsed.data.errors ?? []).length > 0)
      return failed(failure.reason, { remoteBranchChanged: failure.stale });
    if (oid === undefined) {
      return reconcileMutation(
        failed(`GitHub API returned an unexpected response (HTTP ${mutation.status})`, {
          unknown: true,
        })
      );
    }
    if (!FULL_COMMIT_HASH.test(oid)) {
      return reconcileMutation(
        failed('GitHub returned an invalid commit object', { unknown: true })
      );
    }

    log(`auto-commit: GitHub created signed commit ${oid}`);
    const localSync = await syncLocal({
      run,
      log,
      remoteUrl,
      branch,
      trackingUpstream,
      commitOid: oid,
      localHead,
    });
    return {
      kind: 'committed',
      commitOid: oid,
      commitMessage:
        message.body === undefined ? message.headline : `${message.headline}\n\n${message.body}`,
      localSync,
    };
  } catch (error) {
    if (!kiloOrg) return { kind: 'not_required' };
    const message = error instanceof Error ? error.message : String(error);
    return {
      kind: 'failed',
      reason: message.slice(0, MAX_ERROR_DETAIL_CHARS),
      unknown: true,
    };
  }
}

function parseRemoteHead(stdout: string, branch: string): string | undefined {
  const wanted = `refs/heads/${branch}`;
  for (const line of stdout.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (ref !== wanted) continue;
    return FULL_COMMIT_HASH.test(sha ?? '') ? sha : undefined;
  }
  return undefined;
}

async function syncLocal(input: {
  run: (args: string[], timeoutMs: number) => Promise<ExecResult>;
  log: (message: string) => void;
  remoteUrl: string;
  branch: string;
  trackingUpstream: boolean;
  commitOid: string;
  localHead: string;
  skipFetch?: boolean;
}): Promise<'synced' | 'deferred'> {
  if (input.skipFetch !== true) {
    const fetched = await input.run(
      [
        'fetch',
        '--no-tags',
        input.remoteUrl,
        `+refs/heads/${input.branch}:refs/remotes/origin/${input.branch}`,
      ],
      GITHUB_NETWORK_TIMEOUT_MS
    );
    if (fetched.exitCode !== 0 || fetched.terminationReason !== undefined) {
      input.log('auto-commit: the published signed commit was not fetched locally');
      return 'deferred';
    }
  }
  const updated = await input.run(
    [
      'update-ref',
      '-m',
      'kilo-autocommit: published signed commit',
      `refs/heads/${input.branch}`,
      input.commitOid,
      input.localHead,
    ],
    GITHUB_LOCAL_TIMEOUT_MS
  );
  if (updated.exitCode !== 0) {
    input.log('auto-commit: the local branch could not be moved onto the signed commit');
    return 'deferred';
  }
  const tracking = await input.run(
    ['update-ref', `refs/remotes/origin/${input.branch}`, input.commitOid],
    GITHUB_LOCAL_TIMEOUT_MS
  );
  if (tracking.exitCode !== 0 || tracking.terminationReason !== undefined) {
    input.log('auto-commit: the remote-tracking branch could not be synchronized');
    return 'deferred';
  }
  if (!input.trackingUpstream) {
    await input.run(
      ['branch', `--set-upstream-to=origin/${input.branch}`],
      GITHUB_LOCAL_TIMEOUT_MS
    );
  }
  return 'synced';
}
