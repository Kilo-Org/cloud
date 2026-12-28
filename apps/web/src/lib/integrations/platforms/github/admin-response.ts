import type { ZodType } from 'zod';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';

/** One page of 100 pull requests with full bodies stays well below this. */
export const MAX_GITHUB_ADMIN_BODY_BYTES = 16 * 1024 * 1024;
const BODY_TIMEOUT_MS = 15_000;

const MAX_ERROR_BODY_BYTES = 512;
const ERROR_BODY_TIMEOUT_MS = 500;

/**
 * Safe, fixed reasons for a failed GitHub admin call. Only these values reach the
 * log: response text is classified here and the raw body is never logged.
 */
type GitHubErrorReason =
  | 'resource_not_accessible_by_integration'
  | 'user_agent_required'
  | 'ip_allow_list'
  | 'saml_enforcement'
  | 'rate_limit_exceeded'
  | 'secondary_rate_limit'
  | 'bad_credentials'
  | 'installation_suspended'
  | 'not_found'
  | 'unrecognized_error'
  | 'body_read_failed'
  | 'body_read_timeout';

const GITHUB_ERROR_REASON_MATCHERS: readonly (readonly [string, GitHubErrorReason])[] = [
  ['secondary rate limit', 'secondary_rate_limit'],
  ['api rate limit exceeded', 'rate_limit_exceeded'],
  ['resource not accessible by integration', 'resource_not_accessible_by_integration'],
  ['user-agent', 'user_agent_required'],
  ['ip allow list', 'ip_allow_list'],
  ['saml', 'saml_enforcement'],
  ['bad credentials', 'bad_credentials'],
  ['installation suspended', 'installation_suspended'],
  ['not found', 'not_found'],
];

const BODY_READ_TIMED_OUT = Symbol('body_read_timeout');
const GITHUB_REQUEST_ID_PATTERN = /^[0-9A-Fa-f]{1,16}(?::[0-9A-Fa-f]{1,16}){2,7}$/;

function readGitHubRequestId(response: Response): string | null {
  const requestId = response.headers.get('x-github-request-id');
  return requestId !== null && GITHUB_REQUEST_ID_PATTERN.test(requestId) ? requestId : null;
}

function classifyGitHubErrorReason(message: string | null): GitHubErrorReason {
  if (message === null) return 'unrecognized_error';
  const normalized = message.toLowerCase();
  for (const [needle, reason] of GITHUB_ERROR_REASON_MATCHERS) {
    if (normalized.includes(needle)) return reason;
  }
  return 'unrecognized_error';
}

function extractErrorMessage(bodyText: string): string | null {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && 'message' in parsed) {
      return typeof parsed.message === 'string' ? parsed.message : null;
    }
  } catch {
    // Plain text (or a truncated JSON body): classify the snippet.
  }
  return trimmed;
}

/**
 * Reads at most `MAX_ERROR_BODY_BYTES` of the diagnostic body within a fixed
 * deadline. A failed or stuck stream yields a reason instead of an error.
 */
async function readErrorBody(
  response: Response
): Promise<{ text: string } | { failure: 'body_read_failed' | 'body_read_timeout' }> {
  const body = response.body;
  if (!body) return { text: '' };

  const timedOut = Promise.withResolvers<typeof BODY_READ_TIMED_OUT>();
  const timer = setTimeout(() => timedOut.resolve(BODY_READ_TIMED_OUT), ERROR_BODY_TIMEOUT_MS);

  try {
    const reader = body.getReader();
    const reading = (async () => {
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (total < MAX_ERROR_BODY_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = MAX_ERROR_BODY_BYTES - total;
        const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      await reader.cancel().catch(() => undefined);
      const buffer = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        buffer.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder().decode(buffer);
    })();

    const result = await Promise.race([reading, timedOut.promise]);
    if (result === BODY_READ_TIMED_OUT) {
      reading.catch(() => undefined);
      void reader.cancel().catch(() => undefined);
      return { failure: 'body_read_timeout' };
    }
    return { text: result };
  } catch {
    return { failure: 'body_read_failed' };
  } finally {
    clearTimeout(timer);
  }
}

/** Logs a failed GitHub admin call without leaking auth headers, tokens, or response text. */
export async function logGitHubAdminFailure(response: Response, operation: string): Promise<void> {
  const body = await readErrorBody(response);
  const githubErrorReason: GitHubErrorReason =
    'failure' in body ? body.failure : classifyGitHubErrorReason(extractErrorMessage(body.text));
  console.warn('GitHub admin request failed', {
    status: response.status,
    operation,
    githubErrorReason,
    requestId: readGitHubRequestId(response),
  });
}

export async function readGitHubAdminJson<T>(
  response: Response,
  schema: ZodType<T>,
  operation: string
): Promise<T> {
  if (!response.ok) {
    await logGitHubAdminFailure(response, operation);
    throw new Error(`GitHub ${operation} failed: ${response.status}`);
  }

  if (Number(response.headers.get('content-length')) > MAX_GITHUB_ADMIN_BODY_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`GitHub ${operation} returned an oversized response`);
  }
  let body: unknown;
  if (response.body) {
    const read = await readBoundedBody(response.body, MAX_GITHUB_ADMIN_BODY_BYTES, {
      deadlineMs: BODY_TIMEOUT_MS,
    });
    if (!read.ok && read.reason === 'too_large') {
      throw new Error(`GitHub ${operation} returned an oversized response`);
    }
    if (read.ok) {
      try {
        body = JSON.parse(new TextDecoder().decode(read.bytes));
      } catch {
        // The schema refuses an undefined body below.
      }
    }
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error(`GitHub ${operation} returned an invalid response`);
  return parsed.data;
}
