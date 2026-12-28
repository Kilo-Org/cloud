/**
 * Zod schemas for every payload the kilo-mcp worker parses from an untrusted
 * caller: the JSON-RPC transport envelope and the MCP tool arguments.
 *
 * Trusted data is deliberately NOT re-validated here: apps/web tRPC responses
 * and the committed `catalog.json` are trusted artifacts. The catalog tool
 * `input` stays validated by `@cfworker/json-schema` against the published
 * JSON Schema (`src/call.ts`); zod covers the transport/envelope and the tool
 * arguments.
 */
import { z } from 'zod';
import { parseTotpCode } from './otp/totp';
import { MAX_SEARCH_LIMIT, MAX_SEARCH_QUERY_LENGTH } from './search';

/**
 * Whether `value` is longer than `maxLength` Unicode code points. JSON Schema's
 * `maxLength` counts code points, while `String.length` counts UTF-16 code
 * units, so the published schema and this check agree for non-BMP input. The
 * walk stops one code point past the bound instead of materializing the whole
 * string as an array.
 */
function exceedsCodePoints(value: string, maxLength: number): boolean {
  let count = 0;
  for (const _codePoint of value) {
    count += 1;
    if (count > maxLength) return true;
  }
  return false;
}

/**
 * A caller-supplied string that must carry at least one non-whitespace
 * character, optionally bounded in Unicode code points (the unit the published
 * JSON Schema `maxLength` uses).
 */
const nonWhitespaceString = (field: string, maxLength?: number): z.ZodType<string> => {
  const base =
    maxLength === undefined
      ? z.string()
      : z
          .string()
          .refine(
            value => !exceedsCodePoints(value, maxLength),
            `${field} must be at most ${maxLength} characters`
          );
  return base.refine(value => value.trim().length > 0, `${field} must be a non-empty string`);
};

/**
 * The JSON-RPC 2.0 request envelope. Arrays (batch requests) and `null` are
 * rejected by construction. `id` may be absent, `null`, a string, or a number;
 * `params` stays unknown because its shape depends on `method`.
 */
export const jsonRpcEnvelopeSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.union([z.string(), z.number().int()]).optional(),
    method: nonWhitespaceString('method'),
    params: z.unknown().optional(),
  })
  .passthrough();

/** The `initialize` request params this worker reads (protocol version + client name). */
export const initializeParamsSchema = z
  .object({
    protocolVersion: z.string().optional(),
    capabilities: z.record(z.string(), z.unknown()).optional(),
    clientInfo: z
      .object({
        name: z.string().optional(),
        version: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/** The `tools/call` params: a non-empty tool name and an optional argument object. */
export const toolsCallParamsSchema = z
  .object({
    name: nonWhitespaceString('name'),
    arguments: z.record(z.string(), z.unknown()).optional(),
    requestState: z.string().optional(),
    inputResponses: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

/**
 * The `search` tool arguments: a non-empty query, bounded in length, and an
 * optional bounded limit.
 */
export const searchArgsSchema = z
  .object({
    query: nonWhitespaceString('query', MAX_SEARCH_QUERY_LENGTH),
    limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
  })
  .passthrough();

/**
 * A catalog endpoint's input value. The published `inputSchema` decides the
 * shape — most procedures take an object, but some legitimately take a scalar
 * (`debug.badInputError` takes a string), so a record-only argument would leave
 * those rows permanently uncallable. `null` is rejected because the call path
 * treats it as "no input" and would silently drop it.
 */
const catalogInputValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.unknown()),
  z.record(z.string(), z.unknown()),
]);

/** The `call` tool arguments: a non-empty catalog path and an optional input value. */
export const callArgsSchema = z
  .object({
    path: nonWhitespaceString('path'),
    input: catalogInputValue.optional(),
  })
  .passthrough();

/**
 * The `submit_otp` tool arguments: the id `call_protected` returned and the code
 * from the admin's authenticator app. Strict on purpose — a submit that carries
 * `path` or `input` is an invalid-params refusal, so the reviewed payload
 * provably cannot change between the two calls.
 */
export const submitOtpArgsSchema = z
  .object({
    request_id: nonWhitespaceString('request_id'),
    otp: z.string().transform((value, ctx) => {
      const normalized = parseTotpCode(value);
      if (normalized === null) {
        ctx.issues.push({
          code: 'custom',
          message: 'otp must be a 6-digit code',
          input: undefined,
        });
        return z.NEVER;
      }
      return normalized;
    }),
  })
  .strict();

/** Maximum length in Unicode code points for `send_feedback.feedback_text`. */
export const MAX_FEEDBACK_TEXT_LENGTH = 4000;

/** Maximum length in Unicode code points for `send_feedback.tool`. */
export const MAX_FEEDBACK_TOOL_LENGTH = 128;

/** Maximum length in Unicode code points for `send_feedback.path`. */
export const MAX_FEEDBACK_PATH_LENGTH = 256;

/** Closed set of feedback categories published by the `send_feedback` tool. */
export const FEEDBACK_CATEGORIES = [
  'bug',
  'missing_endpoint',
  'schema_issue',
  'confusing_error',
  'feature_request',
  'other',
] as const;

/**
 * The `send_feedback` tool arguments: a required non-empty feedback message
 * plus optional structured context (category, tool, catalog path). Unknown
 * extra properties are accepted for MCP client compatibility and ignored before
 * forwarding to `feedback.submit`.
 */
export const sendFeedbackArgsSchema = z
  .object({
    feedback_text: nonWhitespaceString('feedback_text', MAX_FEEDBACK_TEXT_LENGTH),
    category: z.enum(FEEDBACK_CATEGORIES).optional(),
    tool: nonWhitespaceString('tool', MAX_FEEDBACK_TOOL_LENGTH).optional(),
    path: nonWhitespaceString('path', MAX_FEEDBACK_PATH_LENGTH).optional(),
  })
  .passthrough();

export type JsonRpcEnvelope = z.infer<typeof jsonRpcEnvelopeSchema>;
export type InitializeParams = z.infer<typeof initializeParamsSchema>;
export type ToolsCallParams = z.infer<typeof toolsCallParamsSchema>;
export type SearchArgs = z.infer<typeof searchArgsSchema>;
export type CallArgs = z.infer<typeof callArgsSchema>;
export type SubmitOtpArgs = z.infer<typeof submitOtpArgsSchema>;
export type SendFeedbackArgs = z.infer<typeof sendFeedbackArgsSchema>;
