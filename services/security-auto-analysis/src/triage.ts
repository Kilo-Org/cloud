import { APICallError, generateText, jsonSchema, tool } from 'ai';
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
import { createGatewayModel, type GatewayApi, type GatewayCatalog } from './gateway-model.js';
import { extractJsonContent } from './json-content.js';
import { logger } from './logger.js';
import { traceHeaders, type TraceContext } from './trace.js';
import type { SecurityFindingRecord } from './db/queries.js';
import type { SecurityFindingTriage } from './types.js';

const TRIAGE_TIMEOUT_MS = 45_000;

const submitTriageTool = tool({
  description: SUBMIT_TRIAGE_TOOL.function.description,
  inputSchema: jsonSchema(SUBMIT_TRIAGE_TOOL.function.parameters),
});

export const MAX_TRIAGE_ERROR_LOG_CHARS = 200;
const MAX_TRIAGE_ERROR_PREVIEW_CHARS = 2048;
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

const GatewayErrorSchema = z.object({
  error_type: z.string().optional(),
  message: z.string().optional(),
});

function parseGatewayError(responseBody: string | undefined) {
  if (!responseBody) return undefined;
  try {
    return GatewayErrorSchema.safeParse(JSON.parse(responseBody)).data;
  } catch {
    return undefined;
  }
}

function handleApiCallError(
  error: APICallError,
  context: { finding_id: string; model: string; api: GatewayApi }
): SecurityFindingTriage {
  if (error.statusCode !== undefined && error.statusCode >= 200 && error.statusCode < 300) {
    logger.warn('Triage response did not match expected shape', context);
    return createFallbackTriage('Invalid response shape');
  }
  const gatewayError = parseGatewayError(error.responseBody);
  const details = {
    ...context,
    status: error.statusCode,
    error_type: gatewayError?.error_type,
    // Prefer the message over the body: a failed response can carry partial model output.
    error: redactAndBoundErrorText(
      (gatewayError?.message ?? (error.message || (error.responseBody ?? ''))).slice(
        0,
        MAX_TRIAGE_ERROR_PREVIEW_CHARS
      )
    ),
  };
  if (gatewayError?.error_type === 'api_kind_not_supported') {
    logger.error('Triage API not supported by the model', details);
    return createFallbackTriage(`the model does not support the ${context.api} API`);
  }
  logger.error('Triage request failed', details);
  return createFallbackTriage(`API error: ${error.statusCode ?? 'no response'}`);
}

export async function triageSecurityFinding(params: {
  finding: SecurityFindingRecord;
  authToken: string;
  model: string;
  backendBaseUrl: string;
  organizationId?: string;
  /** Stable payer identity so the gateway model request can reuse cached catalogs. */
  payerUserId?: string;
  trace?: TraceContext;
  /** Optional catalog snapshot already fetched by the caller for this launch. */
  prefetchedCatalog?: GatewayCatalog | null;
  /** Called with the model that actually serves triage after catalog fallback. */
  onModelResolved?: (model: string, catalog: GatewayCatalog | null) => void;
}): Promise<SecurityFindingTriage> {
  const headers = {
    'X-KiloCode-Version': TRIAGE_SERVICE_VERSION,
    'User-Agent': TRIAGE_SERVICE_USER_AGENT,
    ...(params.organizationId && { 'X-KiloCode-OrganizationId': params.organizationId }),
    ...traceHeaders(params.trace),
  };

  const { api, model, languageModel, maxOutputTokens, catalog } = await createGatewayModel(
    params.model,
    {
      backendBaseUrl: params.backendBaseUrl,
      authToken: params.authToken,
      headers,
      payerUserId: params.payerUserId,
    },
    params.prefetchedCatalog
  );
  params.onModelResolved?.(model, catalog);
  const context = { finding_id: params.finding.id, model, api };

  try {
    const { toolCalls, text } = await generateText({
      model: languageModel,
      instructions: TRIAGE_SYSTEM_PROMPT,
      prompt: buildTriagePrompt(params.finding),
      tools: { [TRIAGE_TOOL_NAME]: submitTriageTool },
      toolChoice: 'auto',
      maxOutputTokens,
      maxRetries: 0,
      // The Responses API stores requests by default; Chat Completions does not.
      providerOptions: { openai: { store: false } },
      // Without call-level headers, the AI SDK puts its own User-Agent first.
      headers,
      abortSignal: AbortSignal.timeout(TRIAGE_TIMEOUT_MS),
    });

    const toolCall = toolCalls.find(candidate => candidate.toolName === TRIAGE_TOOL_NAME);
    const structuredJson = toolCall ? JSON.stringify(toolCall.input) : extractJsonContent(text);
    if (!structuredJson) {
      logger.warn('Triage response had no structured result', context);
      return createFallbackTriage('Structured response missing');
    }

    const result = parseAndFinalizeTriageResult(params.finding, structuredJson);
    if (!result) {
      logger.warn('Triage response had an invalid structured result', context);
      return createFallbackTriage('Structured response invalid');
    }
    return result;
  } catch (error) {
    if (APICallError.isInstance(error)) return handleApiCallError(error, context);
    logger.error('Triage call threw', {
      ...context,
      error: redactAndBoundErrorText(error instanceof Error ? error.message : String(error)),
    });
    return createFallbackTriage(error instanceof Error ? error.message : 'Unknown triage error');
  }
}
