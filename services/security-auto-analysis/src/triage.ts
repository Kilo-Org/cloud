import { z } from 'zod';
import {
  TRIAGE_SERVICE_USER_AGENT,
  TRIAGE_SERVICE_VERSION,
  TRIAGE_SYSTEM_PROMPT,
  TRIAGE_TOOL_NAME,
  SUBMIT_TRIAGE_TOOL,
  buildTriagePrompt,
  createFallbackTriage,
  parseAndFinalizeTriageResult,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import { extractJsonContent } from './json-content.js';
import { logger } from './logger.js';
import type { SecurityFindingRecord } from './db/queries.js';
import type { SecurityFindingTriage } from './types.js';

const TriageResponseSchema = z.object({
  choices: z.array(
    z.object({
      message: z.object({
        content: z.string().nullable().optional(),
        tool_calls: z
          .array(
            z.object({
              type: z.literal('function'),
              function: z.object({
                name: z.string(),
                arguments: z.string(),
              }),
            })
          )
          .optional(),
      }),
    })
  ),
});

export const MAX_TRIAGE_ERROR_LOG_CHARS = 200;
const MAX_TRIAGE_ERROR_READ_BYTES = 2048;
const TRIAGE_ERROR_DECODER = new TextDecoder();
const STRUCTURED_SECRET_START_PATTERN =
  /(\\?["']?)([A-Za-z0-9._-]*(?:tokens?|secrets?|passw(?:or)?ds?|api[_-]?keys?|access[_-]?keys?|private[_-]?keys?|authorization|credentials?|cookies?|session[_-]?ids?)[A-Za-z0-9._-]*)\1\s*[:=]\s*([[{])/gi;

/**
 * Redact JSON/JS object or array values assigned to sensitive keys using a
 * quote-aware balanced brace/bracket scanner (consuming to end-of-input if truncated).
 */
function redactStructuredSecretValues(text: string): string {
  let out = '';
  let cursor = 0;
  for (;;) {
    STRUCTURED_SECRET_START_PATTERN.lastIndex = cursor;
    const match = STRUCTURED_SECRET_START_PATTERN.exec(text);
    if (!match) {
      out += text.slice(cursor);
      break;
    }
    const matchStart = match.index;
    const keyName = match[2] ?? '';
    const openIndex = STRUCTURED_SECRET_START_PATTERN.lastIndex - 1;
    out += text.slice(cursor, matchStart);
    out += `${keyName}=[REDACTED]`;

    let depth = 0;
    let quote: '"' | "'" | null = null;
    let escapedQuote = false;
    let i = openIndex;
    for (; i < text.length; i += 1) {
      const ch = text.charAt(i);
      if (quote !== null) {
        if (ch === '\\') {
          let runEnd = i;
          while (runEnd < text.length && text.charAt(runEnd) === '\\') {
            runEnd += 1;
          }
          const runLength = runEnd - i;
          if (runEnd < text.length && text.charAt(runEnd) === quote) {
            if (escapedQuote) {
              if (runLength % 4 === 1) {
                quote = null;
                escapedQuote = false;
              }
            } else if (runLength % 2 === 0) {
              quote = null;
            }
            i = runEnd;
          } else {
            i = runEnd - 1;
          }
          continue;
        }
        if (!escapedQuote && ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '\\' && (text[i + 1] === '"' || text[i + 1] === "'")) {
        quote = text[i + 1] as '"' | "'";
        escapedQuote = true;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        escapedQuote = false;
        continue;
      }
      if (ch === '{' || ch === '[') {
        depth += 1;
      } else if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
    }
    cursor = i;
  }
  return out;
}

/**
 * Redact credentials/tokens/query parameters and bound length so upstream error
 * payloads never leak secrets or bloat logs.
 */
export function redactAndBoundErrorText(
  raw: string,
  maxChars = MAX_TRIAGE_ERROR_LOG_CHARS
): string {
  const withoutPem = raw.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
    '[REDACTED_PRIVATE_KEY]'
  );
  const normalized = withoutPem
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const structuredRedacted = redactStructuredSecretValues(normalized);
  const redacted = structuredRedacted
    .replace(
      /\b((?:proxy[-_])?authorization)\s*:\s*(?:[A-Za-z][A-Za-z0-9._-]{0,31}\s+)?(?:[A-Za-z0-9._-]+=(?:"(?:\\.|[^"])*"?|'(?:\\.|[^'])*'?|[^\s"',}]+)(?:\s*,\s*[A-Za-z0-9._-]+=(?:"(?:\\.|[^"])*"?|'(?:\\.|[^'])*'?|[^\s"',}]+))*|[^\s"',;}]+)/gi,
      '$1=[REDACTED]'
    )
    .replace(
      /\b(Bearer|Basic|Digest|Token|OAuth|AWS4-HMAC-SHA256|Negotiate|SSWS)\s+(?:[A-Za-z0-9._-]+=(?:"(?:\\.|[^"])*"?|'(?:\\.|[^'])*'?|[^\s"',}]+)(?:\s*,\s*[A-Za-z0-9._-]+=(?:"(?:\\.|[^"])*"?|'(?:\\.|[^'])*'?|[^\s"',}]+))*|[A-Za-z0-9._~+/-]+=*)/gi,
      '$1 [REDACTED]'
    )
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[REDACTED]')
    .replace(
      /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|xox[a-z])[_-][A-Za-z0-9_-]{8,}/gi,
      '[REDACTED]'
    )
    .replace(
      /\b((?:set-)?cookies?)\s*:\s*[^\s"'=;,}]+=(?:"(?:\\.|[^"])*"?|'(?:\\.|[^'])*'?|[^\s"',;}]+)(?:\s*;\s*[^\s"'=;,}]+=(?:"(?:\\.|[^"])*"?|'(?:\\.|[^'])*'?|[^\s"',;}]+))*/gi,
      '$1=[REDACTED]'
    )
    .replace(
      /(\\?["']?)([A-Za-z0-9._-]*(?:tokens?|secrets?|passw(?:or)?ds?|api[_-]?keys?|access[_-]?keys?|private[_-]?keys?|authorization|credentials?|cookies?|session[_-]?ids?)[A-Za-z0-9._-]*)\1\s*[:=]\s*(?:\\"(?:\\\\(?:\\.|[^\\])|[^"\\])*(?:\\"|\\)?|"(?:\\.|[^"])*"?|'(?:\\.|[^'])*'?|(?:(?:Bearer|Basic|Digest|Token|OAuth|AWS4-HMAC-SHA256|Negotiate|SSWS)\s+)?[^\s"',;}\\)]+)/gi,
      '$2=[REDACTED]'
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]+)\?[^\s#]+/gi, '$1?[REDACTED]');
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, maxChars)}...`;
}

async function readBoundedErrorPreview(response: Response): Promise<string> {
  const reader = response.body?.getReader?.() as
    | ReadableStreamDefaultReader<Uint8Array>
    | undefined;
  if (!reader) {
    const text = await response.text().catch(() => '');
    return redactAndBoundErrorText(text.slice(0, MAX_TRIAGE_ERROR_READ_BYTES));
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (totalBytes < MAX_TRIAGE_ERROR_READ_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_TRIAGE_ERROR_READ_BYTES - totalBytes;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      totalBytes += slice.byteLength;
      if (value.byteLength > remaining) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return redactAndBoundErrorText(TRIAGE_ERROR_DECODER.decode(combined));
}

export async function triageSecurityFinding(params: {
  finding: SecurityFindingRecord;
  authToken: string;
  model: string;
  backendBaseUrl: string;
  organizationId?: string;
}): Promise<SecurityFindingTriage> {
  const requestBody = {
    model: params.model,
    messages: [
      { role: 'system', content: TRIAGE_SYSTEM_PROMPT },
      { role: 'user', content: buildTriagePrompt(params.finding) },
    ],
    tools: [SUBMIT_TRIAGE_TOOL],
    tool_choice: 'auto',
    stream: false,
  };

  const headers = new Headers({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${params.authToken}`,
    'X-KiloCode-Version': TRIAGE_SERVICE_VERSION,
    'User-Agent': TRIAGE_SERVICE_USER_AGENT,
  });

  if (params.organizationId) {
    headers.set('X-KiloCode-OrganizationId', params.organizationId);
  }

  try {
    const response = await fetch(`${params.backendBaseUrl}/api/openrouter/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(45_000),
    });

    if (!response.ok) {
      const errorPreview = await readBoundedErrorPreview(response);
      logger.error('Triage request failed', {
        finding_id: params.finding.id,
        status: response.status,
        error: errorPreview,
      });
      return createFallbackTriage(`API error: ${response.status}`);
    }

    const parsedResponse = TriageResponseSchema.safeParse(await response.json());
    if (!parsedResponse.success) {
      logger.warn('Triage response did not match expected shape', {
        finding_id: params.finding.id,
      });
      return createFallbackTriage('Invalid response shape');
    }

    const message = parsedResponse.data.choices[0]?.message;
    const toolCall = message?.tool_calls?.find(
      candidate => candidate.function.name === TRIAGE_TOOL_NAME
    );
    const structuredJson = toolCall?.function.arguments ?? extractJsonContent(message?.content);
    if (!structuredJson) {
      return createFallbackTriage('Structured response missing');
    }

    const result = parseAndFinalizeTriageResult(params.finding, structuredJson);
    if (!result) {
      return createFallbackTriage('Structured response invalid');
    }
    return result;
  } catch (error) {
    logger.error('Triage call threw', {
      finding_id: params.finding.id,
      error: redactAndBoundErrorText(error instanceof Error ? error.message : String(error)),
    });
    return createFallbackTriage(error instanceof Error ? error.message : 'Unknown triage error');
  }
}
