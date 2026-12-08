import type { ZodType } from 'zod';

const MAX_ERROR_BODY_BYTES = 512;
const MAX_ERROR_MESSAGE_CHARS = 200;

function stripControlChars(value: string): string {
  let cleaned = '';
  for (const char of value) {
    const codePoint = char.codePointAt(0) ?? 0;
    cleaned += codePoint < 0x20 || codePoint === 0x7f ? ' ' : char;
  }
  return cleaned.trim();
}

async function readBoundedBody(response: Response): Promise<string> {
  const body = response.body;
  if (!body) return '';

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = MAX_ERROR_BODY_BYTES - total;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(buffer);
}

function extractErrorMessage(bodyText: string): string | null {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) return null;

  let raw = trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && 'message' in parsed) {
      const message = parsed.message;
      if (typeof message !== 'string') return null;
      raw = message;
    }
  } catch {
    // Plain text (or a truncated JSON body): fall back to the snippet.
  }

  const cleaned = stripControlChars(raw).slice(0, MAX_ERROR_MESSAGE_CHARS);
  return cleaned.length > 0 ? cleaned : null;
}

/** Logs a failed GitHub admin call without leaking auth headers or tokens. */
export async function logGitHubAdminFailure(response: Response, operation: string): Promise<void> {
  const githubMessage = extractErrorMessage(await readBoundedBody(response));
  console.warn('GitHub admin request failed', {
    status: response.status,
    operation,
    githubMessage,
    requestId: response.headers.get('x-github-request-id'),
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

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`GitHub ${operation} returned an invalid response`);
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error(`GitHub ${operation} returned an invalid response`);
  return parsed.data;
}
