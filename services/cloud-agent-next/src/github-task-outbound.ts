import {
  GITHUB_LFS_CONTENT_TYPE,
  getGitHubTaskLfsRoute,
  githubLfsBatchSchema,
  githubLfsLockVerificationSchema,
} from '@kilocode/worker-utils/github-task-lfs';
import { MAX_GITHUB_TASK_JSON_BYTES } from '@kilocode/worker-utils/scm-capability-contract';

const BODY_READ_MS = 10_000;
const forwardedHeaders = [
  'accept',
  'accept-encoding',
  'content-encoding',
  'content-type',
  'user-agent',
  'git-protocol',
  'x-github-api-version',
  'if-none-match',
  'if-modified-since',
];

export function isGitHubTaskDestination(url: URL): boolean {
  const hostname = url.hostname.replace(/\.$/, '');
  return (
    hostname === 'github-cloud.s3.amazonaws.com' ||
    ['github.com', 'githubusercontent.com'].some(
      domain => hostname === domain || hostname.endsWith(`.${domain}`)
    )
  );
}

/** Why a request cannot carry managed GitHub task authority. */
export type GitHubTaskRejectionReason =
  /** A header would make the broker and GitHub read different requests. */
  | 'method_override'
  /** A query parameter would carry a credential outside the policy. */
  | 'credential_query'
  /** The policy must read the body, and it cannot read a compressed one. */
  | 'content_encoding'
  | 'body_too_large'
  | 'body_timeout'
  | 'body_invalid'
  | 'body_unsupported';

/**
 * A prepared task request, or the reason the request must not be forwarded.
 * `request` carries the guest credential stripped; `policyBody` is the JSON the
 * policy inspects and the forwarded body.
 */
export type PreparedGitHubTaskRequest =
  | { ok: true; request: Request; policyBody?: Uint8Array }
  | { ok: false; reason: GitHubTaskRejectionReason };

class GitHubTaskBodyError extends Error {
  constructor(readonly reason: GitHubTaskRejectionReason) {
    super(reason);
    this.name = 'GitHubTaskBodyError';
  }
}

async function readChunk(
  reader: ReadableStreamDefaultReader<unknown>
): Promise<{ done: true } | { done: false; value: Uint8Array }> {
  const chunk = await reader.read();
  if (chunk.done) return { done: true };
  if (!(chunk.value instanceof Uint8Array)) throw new Error('Invalid request stream chunk');
  return { done: false, value: chunk.value };
}

/** Strip guest credentials and canonicalize bodies that the broker must inspect. */
export async function prepareGitHubTaskRequest(
  request: Request
): Promise<PreparedGitHubTaskRequest> {
  if (request.headers.has('x-http-method-override') || request.headers.has('x-method-override'))
    return { ok: false, reason: 'method_override' };
  const url = new URL(request.url);
  for (const name of url.searchParams.keys()) {
    if (['access_token', 'token', 'client_secret', '_method'].includes(name.toLowerCase()))
      return { ok: false, reason: 'credential_query' };
  }
  // Git compresses a pack request when it lists many refs. The two github.com pack
  // routes keep the header and the opaque bytes; every other route's body is read
  // by the policy, so a compressed body there is rejected.
  const packRoute =
    url.hostname === 'github.com' && /\/git-(?:upload|receive)-pack$/.test(url.pathname);
  if (!packRoute && request.headers.has('content-encoding'))
    return { ok: false, reason: 'content_encoding' };
  const headers = new Headers();
  for (const name of forwardedHeaders) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const cleanRequest = (body?: BodyInit) =>
    new Request(request, { headers, ...(body ? { body, duplex: 'half' } : {}) });
  if (packRoute) return { ok: true, request: cleanRequest() };
  if (!request.body) return { ok: true, request: cleanRequest() };
  const lfs = getGitHubTaskLfsRoute(url);
  if (lfs?.kind === 'upload') return { ok: true, request: cleanRequest() };
  const reader: ReadableStreamDefaultReader<unknown> = request.body.getReader();
  const deadline = Date.now() + BODY_READ_MS;
  const read = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        readChunk(reader),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new GitHubTaskBodyError('body_timeout')),
            Math.max(0, deadline - Date.now())
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    if (url.hostname !== 'api.github.com' && lfs?.kind !== 'batch' && lfs?.kind !== 'locks-verify')
      throw new GitHubTaskBodyError('body_unsupported');
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const chunk = await read();
      if (chunk.done) break;
      length += chunk.value.length;
      if (length > MAX_GITHUB_TASK_JSON_BYTES) throw new GitHubTaskBodyError('body_too_large');
      chunks.push(chunk.value);
    }
    reader.releaseLock();
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    // Forward the same JSON representation that the policy inspects. Duplicate keys cannot
    // produce different values in the broker and GitHub's parser.
    const parsed: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    );
    if (
      (lfs?.kind === 'batch' || lfs?.kind === 'locks-verify') &&
      (request.method !== 'POST' ||
        request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !==
          GITHUB_LFS_CONTENT_TYPE ||
        !(lfs.kind === 'batch' ? githubLfsBatchSchema : githubLfsLockVerificationSchema).safeParse(
          parsed
        ).success)
    )
      throw new GitHubTaskBodyError('body_unsupported');
    const policyBody = new TextEncoder().encode(JSON.stringify(parsed));
    return { ok: true, request: cleanRequest(policyBody), policyBody };
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      /* The denial remains authoritative. */
    }
    try {
      reader.releaseLock();
    } catch {
      /* Already released after a complete read. */
    }
    if (error instanceof GitHubTaskBodyError) return { ok: false, reason: error.reason };
    return { ok: false, reason: 'body_invalid' };
  }
}
