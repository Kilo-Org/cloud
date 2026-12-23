import fsSync from 'node:fs';
import path from 'node:path';
import {
  type WrapperBootstrapAttachment,
  type WrapperPromptRequest,
  type WrapperPromptPart,
} from '../../src/shared/wrapper-bootstrap.js';
import { parseControlPlaneCredential } from '../../src/shared/control-plane-credential.js';
import {
  closePinnedDescriptor,
  ensureTrustedChildDirectory,
  openTrustedFileAt,
  pinTrustedHome,
  unlinkTrustedFileAt,
  type TrustedDirectoryPin,
} from './control-plane/sandbox-files.js';
import {
  git,
  logToFile,
  type ExecResult,
  type ProcessOptions,
  type ProcessOutputStream,
} from './utils.js';
import { redactSecrets } from './redact-output.js';

/**
 * Canonical attachment root shared with persisted message `file://` URLs
 * (`apps/mobile/src/components/agents/file-part-preview.ts`). Owned by the
 * wrapper UID (mode 0700) inside sticky `/tmp` so unprivileged workload
 * processes cannot plant or swap symlinks beneath it.
 */
export const ATTACHMENT_ROOT = '/tmp/attachments';

const UNTRUSTED_PATH_ERROR_CODES: Record<string, true> = {
  ELOOP: true,
  EACCES: true,
  EPERM: true,
  ENOTDIR: true,
  EISDIR: true,
  EINVAL: true,
  ENAMETOOLONG: true,
  ENOSYS: true,
};

const SHORT_GIT_COMMAND_TIMEOUT_MS = 120_000;
const PROGRESS_UPDATE_INTERVAL_MS = 5_000;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENT_DOWNLOAD_BYTES = MAX_ATTACHMENT_BYTES + 1;
const ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 120_000;
const ATTACHMENT_DOWNLOAD_DEADLINE_MS = 130_000;
const MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS = 3;
const ATTACHMENT_DOWNLOAD_CONCURRENCY = 4;
// Backoff before attempt N (attempt 1 is the initial try): attempt 2 waits
// 250ms and attempt 3 waits 750ms.
const ATTACHMENT_RETRY_BACKOFF_MS = [250, 750];

/**
 * True for MIME classes that the prompt must surface as a `file://` part. Any
 * other class (generic binary) is materialized to disk and exposed to the
 * agent as an explanatory text part with the absolute path, filename, MIME,
 * and size.
 */
function isPromptFileMime(mime: string): boolean {
  return mime.startsWith('text/') || mime.startsWith('image/') || mime === 'application/pdf';
}

type GitRunner = (args: string[], opts?: ProcessOptions) => Promise<ExecResult>;

const GIT_PROGRESS_PATTERN =
  /\b(Receiving objects|Resolving deltas|Updating files|Checking out files|Compressing objects):\s+(\d+)%/g;

/**
 * Parses `git --progress` output into throttled "Receiving objects: 45%" lines.
 * Shared by the control-plane preparation.
 */
export function createGitProgressReporter(
  report: (progressText: string) => void
): (stream: ProcessOutputStream, output: string) => void {
  let bufferedOutput = '';
  let lastReportedProgress = '';
  let lastReportedAt = 0;

  return (_stream, output) => {
    bufferedOutput = (bufferedOutput + output).slice(-1_024);
    const matches = [...bufferedOutput.matchAll(GIT_PROGRESS_PATTERN)];
    const latest = matches.at(-1);
    if (!latest) return;

    const progressText = `${latest[1]}: ${latest[2]}%`;
    if (progressText === lastReportedProgress) return;

    const now = Date.now();
    if (lastReportedAt !== 0 && now - lastReportedAt < PROGRESS_UPDATE_INTERVAL_MS) return;

    lastReportedProgress = progressText;
    lastReportedAt = now;
    report(progressText);
  };
}

// Wire-format prefix of a Bitbucket outbound session capability (see the
// git-token-service BitbucketSessionCapabilityCodec). Presence of a capability
// qualifies the session for blobless clone; the credential helper authenticates
// later lazy fetches.
const BITBUCKET_CAPABILITY_PREFIX = 'kbb1.';

export function isBloblessReviewCloneEligible(
  origin: string | undefined,
  platform: string | undefined,
  token: string | undefined
): boolean {
  if (origin !== 'code-review' && origin !== 'webhook' && origin !== 'scheduled') return false;
  if (platform === 'github' || platform === 'gitlab') return true;
  return (
    platform === 'bitbucket' &&
    token !== undefined &&
    (token.startsWith(BITBUCKET_CAPABILITY_PREFIX) ||
      parseControlPlaneCredential(token)?.purpose === 'bitbucket')
  );
}

export async function configureWorkspaceGitAuthor(
  workspacePath: string,
  runGit: GitRunner = git,
  author?: { name: string; email: string },
  signal?: AbortSignal
): Promise<void> {
  const authorNameResult = await runGit(
    ['config', 'user.name', author?.name ?? 'Kilo Code Cloud'],
    {
      cwd: workspacePath,
      timeoutMs: SHORT_GIT_COMMAND_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    }
  );
  const authorEmailResult = await runGit(
    ['config', 'user.email', author?.email ?? 'agent@kilocode.ai'],
    {
      cwd: workspacePath,
      timeoutMs: SHORT_GIT_COMMAND_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    }
  );
  if (authorNameResult.exitCode !== 0 || authorEmailResult.exitCode !== 0) {
    throw new Error('Failed to configure git author identity');
  }
}

function isUntrustedPathError(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && Object.hasOwn(UNTRUSTED_PATH_ERROR_CODES, code);
}

function grantAttachmentGroupAccess(
  fd: number,
  workloadGid: number | undefined,
  mode: number
): void {
  if (workloadGid === undefined || process.getuid?.() !== 0) return;
  fsSync.fchownSync(fd, 0, workloadGid);
  fsSync.fchmodSync(fd, mode);
}

function pinAttachmentParentDirectory(
  parentDir: string,
  attachmentRoot: string,
  workloadGid: number | undefined
): TrustedDirectoryPin {
  if (workloadGid === undefined || process.getuid?.() !== 0) {
    return pinTrustedHome(parentDir);
  }
  const resolvedRoot = path.resolve(attachmentRoot);
  const rootPin = pinTrustedHome(resolvedRoot);
  let currentFd = rootPin.fd;
  let currentPath = rootPin.path;
  try {
    grantAttachmentGroupAccess(currentFd, workloadGid, 0o750);
    const relative = path.relative(resolvedRoot, parentDir);
    if (relative !== '') {
      for (const segment of relative.split(path.sep).filter(part => part.length > 0)) {
        const nextFd = ensureTrustedChildDirectory(currentFd, segment, {
          lexicalParent: currentPath,
        });
        closePinnedDescriptor(currentFd);
        currentFd = nextFd;
        currentPath = path.join(currentPath, segment);
        grantAttachmentGroupAccess(currentFd, workloadGid, 0o750);
      }
    }
    const leafStat = fsSync.fstatSync(currentFd);
    return { fd: currentFd, path: currentPath, dev: leafStat.dev, ino: leafStat.ino };
  } catch (error) {
    closePinnedDescriptor(currentFd);
    throw error;
  }
}

/**
 * Ensures the attachment root exists and is owned exclusively by the wrapper
 * UID (mode 0700, or root:workloadGid 0750 when a separate workload GID reads
 * materialized prompt attachments) before any unprivileged workload runs.
 */
export function ensureAttachmentRoot(
  root: string = ATTACHMENT_ROOT,
  workloadGid?: number
): boolean {
  try {
    const pin = pinTrustedHome(root);
    try {
      grantAttachmentGroupAccess(pin.fd, workloadGid, 0o750);
    } finally {
      closePinnedDescriptor(pin.fd);
    }
    return true;
  } catch (error) {
    logToFile(
      `attachment root is unavailable: ${redactSecrets(error instanceof Error ? error.message : String(error))}`
    );
    return false;
  }
}

function parseMaterializeTarget(
  localPath: string,
  attachmentRoot: string = ATTACHMENT_ROOT
): { parentDir: string; filename: string } | null {
  if (
    localPath.length === 0 ||
    localPath.includes('\0') ||
    !path.isAbsolute(localPath) ||
    attachmentRoot.length === 0 ||
    attachmentRoot.includes('\0') ||
    !path.isAbsolute(attachmentRoot)
  ) {
    return null;
  }
  if (
    localPath.split(/[\\/]/).some(segment => segment === '..') ||
    attachmentRoot.split(/[\\/]/).some(segment => segment === '..')
  ) {
    return null;
  }
  const resolvedRoot = path.resolve(attachmentRoot);
  if (resolvedRoot === '/') {
    return null;
  }
  const filename = path.basename(localPath);
  if (
    filename.length === 0 ||
    filename === '.' ||
    filename === '..' ||
    filename.includes('/') ||
    filename.includes('\\')
  ) {
    return null;
  }
  const parentDir = path.resolve(path.dirname(localPath));
  if (parentDir === localPath || parentDir === '/') {
    return null;
  }
  if (parentDir !== resolvedRoot && !parentDir.startsWith(`${resolvedRoot}${path.sep}`)) {
    return null;
  }
  return { parentDir, filename };
}

function writeAllSync(fd: number, data: Uint8Array): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = fsSync.writeSync(fd, data, offset, data.byteLength - offset);
    if (written <= 0) {
      throw new Error('Attachment write made no progress');
    }
    offset += written;
  }
}

function safeUnlinkAt(parentFd: number, filename: string, parentPath: string): void {
  try {
    unlinkTrustedFileAt(parentFd, filename, { lexicalParent: parentPath });
  } catch (error) {
    const code =
      error instanceof Error && 'code' in error ? (error as NodeJS.ErrnoException).code : undefined;
    if (code !== 'ENOENT') {
      logToFile(
        `attachment: failed to remove partial file ${path.join(parentPath, filename)}: ${String(error)}`
      );
    }
  }
}

/**
 * Permanent per-attachment failure: the body exceeded the size cap. Unlike
 * transient network/stream errors it must never be retried.
 */
class AttachmentTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentTooLargeError';
  }
}

/**
 * Bounded streaming read. We never trust the server's `content-length` header
 * alone: the response body is pulled at most `MAX_ATTACHMENT_DOWNLOAD_BYTES`
 * bytes. If the producer keeps producing after the cap, the read is aborted,
 * the partial file is removed relative to the pinned parent directory, and a
 * typed overflow error is thrown.
 */
async function downloadBounded(
  parentPin: TrustedDirectoryPin,
  filename: string,
  response: Response,
  signal: AbortSignal,
  workloadGid?: number
): Promise<{ bytesWritten: number }> {
  signal.throwIfAborted();
  const body = response.body;
  if (!body) {
    throw new Error('Attachment download failed: empty body');
  }

  const reader = body.getReader();
  let fd: number;
  try {
    fd = openTrustedFileAt(parentPin.fd, filename, {
      mode: 'write',
      createMode: 0o600,
      lexicalParent: parentPin.path,
    });
  } catch (error) {
    reader.releaseLock();
    throw error;
  }
  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });
  let bytesWritten = 0;
  let overflowed = false;
  let shouldUnlink = false;
  try {
    signal.throwIfAborted();
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (!value) continue;
      const remaining = MAX_ATTACHMENT_DOWNLOAD_BYTES - bytesWritten;
      if (value.byteLength >= remaining) {
        const writable = MAX_ATTACHMENT_BYTES - bytesWritten;
        writeAllSync(fd, value.subarray(0, writable));
        bytesWritten += writable;
        overflowed = true;
        shouldUnlink = true;
        void reader.cancel().catch(() => {});
        break;
      }
      writeAllSync(fd, value);
      signal.throwIfAborted();
      bytesWritten += value.byteLength;
    }
    if (!shouldUnlink) {
      grantAttachmentGroupAccess(fd, workloadGid, 0o640);
    }
  } catch (error) {
    shouldUnlink = true;
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
    closePinnedDescriptor(fd);
    if (shouldUnlink) {
      safeUnlinkAt(parentPin.fd, filename, parentPin.path);
    }
  }

  if (overflowed) {
    throw new AttachmentTooLargeError(
      `Attachment too large: bytes exceeded the ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MiB cap`
    );
  }

  return { bytesWritten };
}

export type DownloadResult =
  | { kind: 'ok'; part: WrapperPromptPart; bytesWritten: number }
  | { kind: 'failed'; message: string; retryable: boolean };

type AttachmentReadStrategy = 'stream' | 'buffer';

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Buffered read used when retrying a failed attachment download. The retry
 * always re-fetches over a fresh connection: the failure being worked around
 * is Bun's Web Streams reader intermittently throwing
 * (`TypeError: undefined is not a function`) mid-read, so reusing the failed
 * response's stream is not an option. The whole replacement body is pulled
 * with `response.arrayBuffer()` instead of a `getReader()` loop.
 *
 * Memory stays bounded by checking the `content-length` gate before buffering:
 * only responses advertising within the cap take this path, and the materialized
 * bytes are re-checked afterwards for a lying header. `content-length` is a
 * server-supplied hint for our own R2 presigned URLs, not the size enforcement
 * itself (the post-read check is). Responses with a missing, invalid, or
 * over-cap header fall back to the bounded streaming read, which enforces the
 * cap incrementally without trusting the header.
 */
async function downloadBuffered(
  parentPin: TrustedDirectoryPin,
  filename: string,
  response: Response,
  signal: AbortSignal,
  workloadGid?: number
): Promise<{ bytesWritten: number }> {
  signal.throwIfAborted();
  const contentLengthHeader = response.headers.get('content-length');
  const contentLength = contentLengthHeader === null ? undefined : Number(contentLengthHeader);
  if (
    contentLength === undefined ||
    Number.isNaN(contentLength) ||
    contentLength > MAX_ATTACHMENT_BYTES
  ) {
    return downloadBounded(parentPin, filename, response, signal, workloadGid);
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  signal.throwIfAborted();
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new AttachmentTooLargeError(
      `Attachment too large: bytes exceeded the ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MiB cap`
    );
  }

  const fd = openTrustedFileAt(parentPin.fd, filename, {
    mode: 'write',
    createMode: 0o600,
    lexicalParent: parentPin.path,
  });
  let shouldUnlink = false;
  try {
    writeAllSync(fd, bytes);
    grantAttachmentGroupAccess(fd, workloadGid, 0o640);
  } catch (error) {
    shouldUnlink = true;
    throw error;
  } finally {
    closePinnedDescriptor(fd);
    if (shouldUnlink) {
      safeUnlinkAt(parentPin.fd, filename, parentPin.path);
    }
  }
  return { bytesWritten: bytes.byteLength };
}

/**
 * Download a single attachment. Per-file failure (non-2xx response,
 * read/timeout error, overflow, untrusted destination path) is converted to a
 * structured failure so the caller can retry transient errors or surface an
 * explanatory text part and let the rest of the prompt proceed; the
 * whole-message abort path is reserved for non-attachment failures.
 */
async function downloadAndMaterializeAttachment(
  attachment: WrapperBootstrapAttachment,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  strategy: AttachmentReadStrategy = 'stream',
  attachmentRoot: string = ATTACHMENT_ROOT,
  workloadGid?: number
): Promise<DownloadResult> {
  signal.throwIfAborted();
  const target = parseMaterializeTarget(attachment.localPath, attachmentRoot);
  if (target === null) {
    return { kind: 'failed', message: 'untrusted attachment path', retryable: false };
  }

  let parentPin: TrustedDirectoryPin;
  try {
    parentPin = pinAttachmentParentDirectory(target.parentDir, attachmentRoot, workloadGid);
  } catch (error) {
    if (isUntrustedPathError(error)) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      return { kind: 'failed', message, retryable: false };
    }
    throw error;
  }

  try {
    signal.throwIfAborted();

    let response: Response;
    try {
      response = await fetchImpl(attachment.signedUrl, { signal });
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      return { kind: 'failed', message, retryable: true };
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const retryable = response.status === 429 || response.status >= 500;
      return { kind: 'failed', message: `HTTP ${response.status}`, retryable };
    }

    let result: { bytesWritten: number };
    try {
      result =
        strategy === 'buffer'
          ? await downloadBuffered(parentPin, target.filename, response, signal, workloadGid)
          : await downloadBounded(parentPin, target.filename, response, signal, workloadGid);
    } catch (error) {
      void response.body?.cancel().catch(() => {});
      if (error instanceof AttachmentTooLargeError) {
        return { kind: 'failed', message: error.message, retryable: false };
      }
      if (isUntrustedPathError(error)) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        return { kind: 'failed', message, retryable: false };
      }
      throw error;
    }

    if (isPromptFileMime(attachment.mime)) {
      return {
        kind: 'ok',
        part: {
          type: 'file',
          mime: attachment.mime,
          url: `file://${attachment.localPath}`,
          filename: attachment.filename,
        },
        bytesWritten: result.bytesWritten,
      };
    }

    // Generic binary: surface as a text part with the absolute path so the
    // agent can use shell tools against the file instead of receiving a
    // `file://` part the Kilo SDK may not handle.
    return {
      kind: 'ok',
      part: {
        type: 'text',
        text: `binary attachment saved: filename=${attachment.filename} mime=${attachment.mime} size=${result.bytesWritten} path=${attachment.localPath}`,
      },
      bytesWritten: result.bytesWritten,
    };
  } finally {
    closePinnedDescriptor(parentPin.fd);
  }
}

/**
 * Download and materialize a single attachment, retrying transient failures.
 * The first attempt uses the bounded streaming read; later attempts re-fetch
 * and use the buffered read, which bypasses the flaky Web Streams reader.
 * One overall deadline bounds the whole attachment (retries included): each
 * attempt's timeout is clamped to the remaining budget, so an in-flight
 * attempt started just under the deadline cannot run a full extra timeout.
 * Filesystem failures during directory/file creation throw into the same
 * bounded retry loop as transient network failures. Returns the prompt part:
 * a `file://` part on success, or an explanatory text part when retries are
 * exhausted or the failure is permanent.
 */
async function materializeAttachment(
  attachment: WrapperBootstrapAttachment,
  fetchImpl: typeof fetch,
  externalSignal?: AbortSignal,
  attachmentRoot: string = ATTACHMENT_ROOT,
  workloadGid?: number
): Promise<WrapperPromptPart> {
  const deadline = Date.now() + ATTACHMENT_DOWNLOAD_DEADLINE_MS;
  let attemptsMade = 0;
  for (let attempt = 1; attempt <= MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS; attempt++) {
    if (Date.now() >= deadline) break;
    attemptsMade = attempt;
    const timeoutMs = Math.min(ATTACHMENT_DOWNLOAD_TIMEOUT_MS, Math.max(1, deadline - Date.now()));
    const abortController = new AbortController();
    const timeout = setTimeout(
      () => abortController.abort(new Error('attachment download timeout')),
      timeoutMs
    );
    const signal = externalSignal
      ? AbortSignal.any([abortController.signal, externalSignal])
      : abortController.signal;
    try {
      const result = await downloadAndMaterializeAttachment(
        attachment,
        fetchImpl,
        signal,
        attempt === 1 ? 'stream' : 'buffer',
        attachmentRoot,
        workloadGid
      );
      if (result.kind === 'ok') return result.part;
      if (!result.retryable) {
        return {
          type: 'text',
          text: `attachment ${attachment.filename} could not be retrieved (${result.message})`,
        };
      }
      logToFile(
        `attachment download attempt ${attempt}/${MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS} failed filename=${attachment.filename} reason=${result.message}`
      );
    } catch (error) {
      externalSignal?.throwIfAborted();
      if (error instanceof AttachmentTooLargeError) {
        return {
          type: 'text',
          text: `attachment ${attachment.filename} could not be retrieved (${error.message})`,
        };
      }
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      logToFile(
        `attachment download attempt ${attempt}/${MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS} failed filename=${attachment.filename} reason=${message}`
      );
    } finally {
      clearTimeout(timeout);
    }
    externalSignal?.throwIfAborted();
    if (attempt < MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS) {
      if (Date.now() >= deadline) break;
      await sleep(ATTACHMENT_RETRY_BACKOFF_MS[attempt - 1] ?? 0);
    }
  }
  return {
    type: 'text',
    text: `attachment ${attachment.filename} could not be retrieved (download failed after ${attemptsMade} ${attemptsMade === 1 ? 'attempt' : 'attempts'})`,
  };
}

export type MaterializeDeps = {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Test seam: overrides the canonical `/tmp/attachments` root for unit tests. */
  attachmentRoot?: string;
  /** Separate unprivileged workload GID granted read-only group access (0750/0640) under root. */
  workloadGid?: number;
};

export async function materializeMessageAttachments(
  message: WrapperPromptRequest['message'],
  deps: MaterializeDeps = {}
): Promise<WrapperPromptRequest['message']> {
  deps.signal?.throwIfAborted();
  if (!message.attachments?.length) return message;
  const fetchImpl = deps.fetch ?? fetch;
  const attachmentRoot = deps.attachmentRoot ?? ATTACHMENT_ROOT;

  const attachments = message.attachments;
  // Explicit type argument keeps the preallocated array strongly typed instead
  // of inferring `any[]` from the length-only `Array` constructor overload.
  const parts = new Array<WrapperPromptPart>(attachments.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      deps.signal?.throwIfAborted();
      const index = nextIndex++;
      if (index >= attachments.length) return;
      parts[index] = await materializeAttachment(
        attachments[index],
        fetchImpl,
        deps.signal,
        attachmentRoot,
        deps.workloadGid
      );
    }
  };
  const workerCount = Math.min(ATTACHMENT_DOWNLOAD_CONCURRENCY, attachments.length);
  const results = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
  deps.signal?.throwIfAborted();
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }

  return {
    ...message,
    parts: [
      ...(message.parts ??
        (message.prompt ? [{ type: 'text' as const, text: message.prompt }] : [])),
      ...parts,
    ],
    prompt: undefined,
    attachments: undefined,
  };
}

export async function materializePromptAttachments(
  prompt: WrapperPromptRequest,
  deps: MaterializeDeps = {}
): Promise<WrapperPromptRequest> {
  return { ...prompt, message: await materializeMessageAttachments(prompt.message, deps) };
}
