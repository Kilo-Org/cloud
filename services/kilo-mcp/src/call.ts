import { Validator, type OutputUnit, type SchemaDraft } from '@cfworker/json-schema';
import {
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  isGuardedMcpTarget,
  isMcpDelegatedReadPath,
  isMcpPostQuery,
  mcpInvokeRequiredOrganizationMatches,
  mcpInvokeTenantForCatalogTarget,
  mcpInvokeTenantMatches,
  MCP_DELEGATED_READ_PATHS,
  MCP_ORG_PENDING_INTERACTIONS_PATH,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import {
  ENVIRONMENT_SETUP_PROCEDURE_PREFIX,
  environmentSetupAgentOperations,
} from '../../../packages/worker-utils/src/environment-setup-authority';
import { ORGANIZATION_ID_HEADER } from './auth';
import { isGuardedRow, suggestSimilarPaths } from './search';
import {
  cloudAgentAuthorityInputSchema,
  cloudAgentAuthorityProcedureKind,
  validateCloudAgentAuthorityRequest,
  type CloudAgentAuthority,
} from '../../../packages/worker-utils/src/cloud-agent-authority';
import {
  JSON_RPC_ERROR_CODES,
  JsonRpcFailure,
  ProtocolAuthorityFailure,
  type Catalog,
  type CatalogRow,
  type ForwardedAuth,
  type ProtectedRequestsApi,
  type SearchResult,
} from './types';
import { traceHeaders, type TraceContext } from './trace';
import { exceedsDeclaredContentLength, readBoundedReaderBytes } from './bounded-body';
import { createToolSchemaCache } from './tool-schema-cache';
import {
  labelSavingsModes,
  SAVINGS_BREAKDOWN_PATH,
  summarizeSavingsBreakdown,
} from './savings-breakdown-result';

/** JSON-RPC error codes (see https://www.jsonrpc.org/specification). */
const INVALID_PARAMS = JSON_RPC_ERROR_CODES.INVALID_PARAMS;
const INTERNAL_ERROR = JSON_RPC_ERROR_CODES.INTERNAL_ERROR;

const PreDispatchUnavailableSchema = z.object({
  error: z.object({
    data: z.object({ bearerRefusal: z.object({ error: z.literal('temporarily_unavailable') }) }),
  }),
});

/**
 * The one refusal a scoped grant gets for a denied call: a bad authority
 * binding, an expired grant, a procedure or payload outside the grant, and a
 * procedure whose schema this worker cannot build all look the same to the
 * caller.
 */
const AUTHORITY_REFUSAL = 'Cloud Agent authority does not permit this request';

function assertScopedCall(
  auth: ForwardedAuth,
  path: string,
  input: unknown,
  kind?: CatalogRow['kind']
): void {
  if (auth.cloudAgentAuthority === undefined) return;
  try {
    if (
      auth.cloudAgentAuthority.ownerId !== auth.kiloUserId ||
      auth.cloudAgentAuthority.organizationId !== (auth.organizationId ?? null)
    ) {
      throw new Error('Invalid authority binding');
    }
    validateCloudAgentAuthorityRequest(auth.cloudAgentAuthority, path, input);
    if (kind !== undefined && cloudAgentAuthorityProcedureKind(path) !== kind) {
      throw new Error('Cloud Agent authority kind does not match the catalog');
    }
  } catch {
    throw new ProtocolAuthorityFailure(AUTHORITY_REFUSAL);
  }
}

/** Cap for a serialized tool result; over the cap the text is cut and marked. */
export const MAX_RESULT_BYTES = 16 * 1024;
export const TRUNCATION_MARKER = '[truncated]';
/**
 * Upstream catalog fetch deadline covering request + response body read.
 * Exceeds the 120s synchronous gateway budget used by procedures such as
 * reviewMemory.triggerAnalysis while still bounding hung upstream fetches.
 */
export const CATALOG_FETCH_TIMEOUT_MS = 150_000;
/** Hard cap on raw upstream catalog response bytes buffered before JSON.parse. */
export const MAX_CATALOG_RESPONSE_BYTES = 2 * 1024 * 1024;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

/** UTF-8 byte length without allocating an encoded buffer. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

type BoundedResponseRead =
  | { ok: true; body: unknown }
  | { ok: false; reason: 'too_large' }
  | { ok: false; reason: 'read_error'; error: unknown };

async function readBoundedResponseJson(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<BoundedResponseRead> {
  if (exceedsDeclaredContentLength(response.headers, maxBytes)) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, reason: 'too_large' };
  }
  const reader = response.body?.getReader?.() as
    | ReadableStreamDefaultReader<Uint8Array>
    | undefined;
  if (!reader) {
    if (typeof response.text === 'function') {
      try {
        const text = await response.text();
        if (UTF8_ENCODER.encode(text).byteLength > maxBytes) {
          return { ok: false, reason: 'too_large' };
        }
        try {
          return { ok: true, body: JSON.parse(text) };
        } catch {
          return { ok: true, body: null };
        }
      } catch (error) {
        return { ok: false, reason: 'read_error', error: signal?.aborted ? signal.reason : error };
      }
    }
    try {
      const parsed: unknown = await response.json();
      const serialized = JSON.stringify(parsed);
      if (serialized !== undefined && UTF8_ENCODER.encode(serialized).byteLength > maxBytes) {
        return { ok: false, reason: 'too_large' };
      }
      return { ok: true, body: parsed };
    } catch {
      return { ok: true, body: null };
    }
  }
  const read = await readBoundedReaderBytes(reader, maxBytes, signal);
  if (!read.ok) {
    return read.reason === 'too_large'
      ? { ok: false, reason: 'too_large' }
      : { ok: false, reason: 'read_error', error: read.error };
  }
  try {
    return { ok: true, body: JSON.parse(UTF8_DECODER.decode(read.bytes)) };
  } catch {
    return { ok: true, body: null };
  }
}

/**
 * Validators, cached per schema object (the schema is the cache key).
 *
 * Validation uses @cfworker/json-schema, never AJV: AJV compiles schemas with
 * `new Function`, which the Workers runtime forbids (Workerd disallows code
 * generation from strings). @cfworker/json-schema evaluates schemas without
 * code generation, so the worker can validate input on the network.
 */
const validatorCache = new WeakMap<object, Validator>();

/**
 * Scoped schemas resolved by `callCatalogEndpoint`, bounded and time-limited.
 * The cached schema object is reused as-is, so `validatorFor`'s WeakMap keyed
 * by schema identity hits while warm instead of recompiling a Validator.
 */
const scopedSchemaCache = createToolSchemaCache({
  maxEntries: 128,
  ttlMs: 5 * 60 * 1000,
});

/** Drop every cached scoped schema; used by tests and scope invalidation. */
export function clearScopedSchemaCache(): void {
  scopedSchemaCache.clear();
}

function scopedSchemaFor(authority: CloudAgentAuthority, path: string): Record<string, unknown> {
  const key = `${
    authority.organizationId === null ? 'personal' : `org:${authority.organizationId}`
  }\u0000${authority.environmentSetup ? 'environment-setup' : 'default'}\u0000${path}`;
  // A rejected procedure throws here and is never cached.
  return scopedSchemaCache.getOrBuild(key, () => cloudAgentAuthorityInputSchema(authority, path));
}

function draftFor(inputSchema: Record<string, unknown>): SchemaDraft {
  const declared = inputSchema['$schema'];
  if (typeof declared === 'string') {
    if (declared.includes('2020-12')) return '2020-12';
    if (declared.includes('2019-09')) return '2019-09';
    if (declared.includes('draft-07')) return '7';
    if (declared.includes('draft-04')) return '4';
  }
  return '2020-12';
}

function validatorFor(inputSchema: Record<string, unknown>): Validator {
  const cached = validatorCache.get(inputSchema);
  if (cached) return cached;
  const validator = new Validator(inputSchema, draftFor(inputSchema), false);
  validatorCache.set(inputSchema, validator);
  return validator;
}

function isNoInputSchema(inputSchema: Record<string, unknown>): boolean {
  return Object.keys(inputSchema).filter(key => key !== '$schema').length === 0;
}

const MAX_SCHEMA_LOCATIONS = 5;

function describeViolations(errors: OutputUnit[]): string[] {
  return errors.map(error => {
    const where = error.instanceLocation !== '#' ? error.instanceLocation : '(root)';
    return `${where} (${error.keyword}): ${error.error}`;
  });
}

/**
 * Check whether an RFC 6901 JSON Pointer resolves to a real node inside the
 * static bundled schema. `@cfworker/json-schema` emits synthetic child errors
 * for `additionalProperties: false` whose `keywordLocation` contains the
 * caller's rejected property name (e.g. `#/callerKey`); resolving against
 * `inputSchema` guarantees only static schema pointers ever leave this module.
 */
function pointerExistsInSchema(schema: Record<string, unknown>, pointer: string): boolean {
  if (pointer === '#') return true;
  if (!pointer.startsWith('#/')) return false;
  let current: unknown = schema;
  for (const rawSegment of pointer.slice(2).split('/')) {
    const key = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (current === null || typeof current !== 'object') return false;
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) return false;
      const index = Number(key);
      if (index >= current.length) return false;
      current = current[index];
    } else {
      if (!Object.prototype.hasOwnProperty.call(current, key)) return false;
      current = (current as Record<string, unknown>)[key];
    }
  }
  return true;
}

/**
 * Extract unique leaf static JSON Schema keyword locations (e.g.
 * `#/properties/query/type`) from validation failures. Every returned pointer
 * is verified to exist in `inputSchema`, and parent container pointers (such as
 * `#/properties`) are dropped when a more specific child pointer is present.
 */
function extractSchemaLocations(
  errors: OutputUnit[],
  inputSchema: Record<string, unknown>
): string[] {
  const valid: string[] = [];
  for (const error of errors) {
    // `@cfworker/json-schema` sets `keywordLocation = instanceLocation` on
    // `false` boolean subschemas (e.g. `additionalProperties: false`), which
    // would either leak a caller key or collide with an existing root keyword
    // such as `#/type`. The real parent keyword error stays in `errors`.
    if (error.keyword === 'false') continue;
    const location = error.keywordLocation;
    if (!location || valid.includes(location)) continue;
    if (!pointerExistsInSchema(inputSchema, location)) continue;
    valid.push(location);
  }
  const leaves = valid.filter(loc => !valid.some(other => other.startsWith(`${loc}/`)));
  return leaves.slice(0, MAX_SCHEMA_LOCATIONS);
}

/**
 * Decode a JSON-encoded `input` when the endpoint's schema does not accept it as
 * a string. `call` and `call_protected` publish `input` with a description and
 * no JSON Schema `type` (the catalog row decides the shape), so some MCP clients
 * send a structured value as a JSON string; the schema then rejects it with a
 * `type` violation.
 *
 * The schema still decides everything: a string it accepts is a legitimate
 * scalar (`debug.badInputError`) and is returned untouched. Only a string that
 * parses to an object or array is decoded — a parsed scalar would replace the
 * value the string itself is, and a parsed `null` reads as "no input". The
 * decoded value still goes through `assertInputMatchesSchema`, so an invalid
 * object is refused with its own violations instead of a bare `type` mismatch.
 */
export function decodeStringifiedInput(
  inputSchema: Record<string, unknown>,
  input: unknown
): unknown {
  if (typeof input !== 'string') return input;
  if (validatorFor(inputSchema).validate(input).valid) return input;
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return input;
  }
  if (typeof parsed !== 'object' || parsed === null) return input;
  return parsed;
}

type SerializedArray = {
  source: unknown[];
  items: string[];
  prefixBytes: number[];
  joinedBytes: number;
  serializedCount: number;
  complete: boolean;
  overflowed: boolean;
};

/**
 * Measure UTF-8 bytes with a reused bounded scratch buffer. Returns the exact
 * length when it is at most `limit`, otherwise `limit + 1`; work stops shortly
 * past the limit instead of scanning or allocating the whole string.
 */
function measureUtf8Capped(text: string, limit: number, scratch: Uint8Array): number {
  if (limit < 0) return limit + 1;
  if (text.length === 0) return 0;
  let chars = 0;
  let bytes = 0;
  while (chars < text.length) {
    const remaining = limit - bytes;
    if (remaining < 0) return limit + 1;
    const capacity = Math.min(scratch.length, remaining + 4);
    const target = capacity === scratch.length ? scratch : scratch.subarray(0, capacity);
    const chunk = chars === 0 ? text : text.slice(chars);
    const { read, written } = UTF8_ENCODER.encodeInto(chunk, target);
    chars += read;
    bytes += written;
    if (bytes > limit) return limit + 1;
    if (read === chunk.length) return bytes;
    if (read === 0) return limit + 1;
    if (capacity < remaining + 4) continue;
    return limit + 1;
  }
  return bytes;
}

/** Exact UTF-8 byte length using the same bounded scratch buffer. */
function measureUtf8Exact(text: string, scratch: Uint8Array): number {
  let chars = 0;
  let bytes = 0;
  while (chars < text.length) {
    const chunk = chars === 0 ? text : text.slice(chars);
    const { read, written } = UTF8_ENCODER.encodeInto(chunk, scratch);
    chars += read;
    bytes += written;
    if (read === 0) break;
  }
  return bytes;
}

function createSerializedArray(source: unknown[]): SerializedArray {
  return {
    source,
    items: [],
    prefixBytes: [0],
    joinedBytes: 0,
    serializedCount: 0,
    complete: source.length === 0,
    overflowed: false,
  };
}

/**
 * Serialize array items on demand, each at most once, stopping as soon as the
 * joined items alone exceed the cap. The overflowing item is kept in `items`
 * but marked in `prefixBytes`, so the largest fitting prefix is strictly
 * smaller than `items.length`.
 */
function extendSerializedArrayCapped(
  serialized: SerializedArray,
  limit: number,
  scratch: Uint8Array
): void {
  while (
    !serialized.complete &&
    !serialized.overflowed &&
    serialized.serializedCount < serialized.source.length
  ) {
    const index = serialized.serializedCount;
    const text = JSON.stringify(serialized.source[index]) ?? 'null';
    serialized.items.push(text);
    serialized.serializedCount += 1;
    const separator = index > 0 ? 1 : 0;
    const remaining = limit - serialized.joinedBytes - separator;
    const bytes = remaining < 0 ? remaining + 1 : measureUtf8Capped(text, remaining, scratch);
    if (bytes > remaining) {
      serialized.overflowed = true;
      serialized.joinedBytes = limit + 1;
      serialized.prefixBytes.push(serialized.joinedBytes);
      break;
    }
    serialized.joinedBytes += separator + bytes;
    serialized.prefixBytes.push(serialized.joinedBytes);
  }
  serialized.complete = serialized.serializedCount >= serialized.source.length;
}

/** Serialize every remaining item once and record exact prefix byte lengths. */
function extendSerializedArrayExact(serialized: SerializedArray, scratch: Uint8Array): void {
  while (serialized.serializedCount < serialized.source.length) {
    const index = serialized.serializedCount;
    const text = JSON.stringify(serialized.source[index]) ?? 'null';
    serialized.items.push(text);
    serialized.serializedCount += 1;
    const separator = index > 0 ? 1 : 0;
    serialized.joinedBytes += separator + measureUtf8Exact(text, scratch);
    serialized.prefixBytes.push(serialized.joinedBytes);
  }
  serialized.complete = true;
}

/** Serialize remaining items without re-serializing any earlier item. */
function materializeSerializedArray(serialized: SerializedArray): void {
  while (serialized.serializedCount < serialized.source.length) {
    const index = serialized.serializedCount;
    serialized.items.push(JSON.stringify(serialized.source[index]) ?? 'null');
    serialized.serializedCount += 1;
  }
  serialized.complete = true;
}

/**
 * Fit the largest prefix of already-serialized array items into the cap.
 * Candidate probes only measure the short envelope suffix; item text is never
 * re-stringified or re-encoded.
 */
function fitArrayPrefix(
  serialized: SerializedArray,
  maxBytes: number,
  wrap: (kept: number) => { prefix: string; suffix: string }
): { text: string; kept: number } | null {
  const empty = wrap(0);
  if (utf8ByteLength(empty.prefix) + utf8ByteLength(empty.suffix) > maxBytes) return null;

  const { items, prefixBytes } = serialized;
  let low = 0;
  // When serialization stopped on an overflowing item, that item cannot be
  // part of the fitting prefix and its prefix byte length is only a sentinel.
  let high = serialized.overflowed ? items.length - 1 : items.length;
  let best = 0;
  while (low <= high) {
    const kept = Math.floor((low + high) / 2);
    const { prefix, suffix } = wrap(kept);
    const bytes = utf8ByteLength(prefix) + prefixBytes[kept] + utf8ByteLength(suffix);
    if (bytes <= maxBytes) {
      best = kept;
      low = kept + 1;
    } else {
      high = kept - 1;
    }
  }
  const { prefix, suffix } = wrap(best);
  return { text: `${prefix}${items.slice(0, best).join(',')}${suffix}`, kept: best };
}

/** Cut at a code-point boundary and append the marker; encode only up to the cap. */
function truncateWithMarker(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const marker = `\n${TRUNCATION_MARKER}`;
  const budget = Math.max(0, maxBytes - utf8ByteLength(marker));
  const target = new Uint8Array(budget);
  const { written } = UTF8_ENCODER.encodeInto(text, target);
  // TextDecoder defaults to non-fatal UTF-8, then drop a trailing replacement
  // character left by a multi-byte sequence cut at the buffer boundary.
  const cut = UTF8_DECODER.decode(target.subarray(0, written)).replace(/\uFFFD+$/, '');
  return { text: `${cut}${marker}`, truncated: true };
}

/**
 * Serialize search hits so an over-cap payload is still valid JSON.
 *
 * Every hit carries its published input schema, so a 50-row result can pass the
 * tool-result cap. Cutting the serialized text at a byte boundary (what
 * `serializeWithCap` does for the call tool's opaque upstream data) leaves the
 * agent with unparseable JSON and no count of what was dropped. Drop hits from
 * the end instead — the ranking already puts the best matches first — and say
 * in the payload how many were dropped, so nothing is lost silently.
 *
 * Each hit is serialized once into a cache; the fitting probes measure only the
 * short envelope text and never re-stringify items or encode candidate
 * payloads. The maximal fitting prefix is found by binary search over cached
 * item byte lengths.
 */
export function cappedSearchResults(results: SearchResult[]): {
  text: string;
  truncated: boolean;
  payload: Record<string, unknown>;
} {
  const scratch = new Uint8Array(MAX_RESULT_BYTES + 4);
  const serialized = createSerializedArray(results);
  extendSerializedArrayCapped(serialized, MAX_RESULT_BYTES, scratch);
  const prefix = '{"results":[';
  const suffix = ']}';
  if (
    !serialized.overflowed &&
    utf8ByteLength(prefix) + serialized.joinedBytes + utf8ByteLength(suffix) <= MAX_RESULT_BYTES
  ) {
    const text = `${prefix}${serialized.items.join(',')}${suffix}`;
    return { text, truncated: false, payload: { results } };
  }
  const messageFor = (kept: number): string =>
    `Dropped ${results.length - kept} of ${results.length} results to stay within the ${MAX_RESULT_BYTES}-byte tool-result cap. Use a narrower query or a lower "limit" to see them.`;
  const fitted = fitArrayPrefix(serialized, MAX_RESULT_BYTES, kept => ({
    prefix,
    suffix: `],"truncated":true,"message":${JSON.stringify(messageFor(kept))}}`,
  }));
  if (fitted !== null) {
    const payload = {
      results: results.slice(0, fitted.kept),
      truncated: true,
      message: messageFor(fitted.kept),
    };
    return { text: fitted.text, truncated: true, payload };
  }
  // Unreachable in practice: an empty result list with the drop notice is far
  // under the cap.
  const emptyPayload = { results: [], truncated: true };
  return { text: JSON.stringify(emptyPayload), truncated: true, payload: emptyPayload };
}

const STALE_CURSOR_KEYS = new Set([
  'nextCursor',
  'next_cursor',
  'cursor',
  'nextPageToken',
  'next_page_token',
  'hasMore',
  'has_more',
]);

type SerializedRecordField = {
  key: string;
  keyJson: string;
  serialized?: string;
  array?: SerializedArray;
};

function hasCustomToJSON(value: object): boolean {
  return typeof (value as { toJSON?: unknown }).toJSON === 'function';
}

function fieldValueText(field: SerializedRecordField): string {
  return field.array ? `[${field.array.items.join(',')}]` : (field.serialized ?? 'null');
}

function buildRecordText(fields: SerializedRecordField[]): string {
  const parts = fields.map(field => `${field.keyJson}:${fieldValueText(field)}`);
  return `{${parts.join(',')}}`;
}

function serializeGenericWithCap(
  data: unknown,
  maxBytes: number,
  scratch: Uint8Array,
  summarize?: (data: unknown, maxBytes: number) => { text: string; truncated: boolean } | null
): { text: string; truncated: boolean } {
  const full = JSON.stringify(data) ?? 'null';
  if (measureUtf8Capped(full, maxBytes, scratch) <= maxBytes) {
    return { text: full, truncated: false };
  }
  const summary = summarize?.(data, maxBytes);
  if (summary) return summary;
  return truncateWithMarker(full, maxBytes);
}

function serializeRecordWithCap(
  data: Record<string, unknown>,
  maxBytes: number,
  scratch: Uint8Array,
  summarize?: (data: unknown, maxBytes: number) => { text: string; truncated: boolean } | null
): { text: string; truncated: boolean } {
  const entries = Object.entries(data);
  for (const [, value] of entries) {
    if (Array.isArray(value) && hasCustomToJSON(value)) {
      return serializeGenericWithCap(data, maxBytes, scratch, summarize);
    }
  }
  let nonEmptyArrays = 0;
  for (const [, value] of entries) {
    if (Array.isArray(value) && value.length > 0) nonEmptyArrays += 1;
  }
  const fields: SerializedRecordField[] = [];
  let totalBytes = 2;
  let count = 0;
  let bestKey: string | null = null;
  let bestArray: SerializedArray | null = null;
  let bestArrayBytes = 0;
  for (const [key, value] of entries) {
    const keyJson = JSON.stringify(key);
    let field: SerializedRecordField;
    let valueBytes: number;
    if (Array.isArray(value)) {
      const array = createSerializedArray(value);
      if (nonEmptyArrays > 1) {
        extendSerializedArrayExact(array, scratch);
      } else if (value.length > 0) {
        extendSerializedArrayCapped(array, maxBytes, scratch);
      }
      valueBytes = 2 + array.joinedBytes;
      field = { key, keyJson, array };
      if (value.length > 0 && valueBytes > bestArrayBytes) {
        bestKey = key;
        bestArray = array;
        bestArrayBytes = valueBytes;
      }
    } else {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) continue;
      valueBytes = measureUtf8Capped(serialized, maxBytes, scratch);
      field = { key, keyJson, serialized };
    }
    totalBytes += (count > 0 ? 1 : 0) + utf8ByteLength(keyJson) + 1 + valueBytes;
    fields.push(field);
    count += 1;
  }

  if (totalBytes <= maxBytes) {
    return { text: buildRecordText(fields), truncated: false };
  }
  const summary = summarize?.(data, maxBytes);
  if (summary) return summary;

  if (bestKey !== null && bestArray !== null) {
    const targetKey = bestKey;
    const targetArray = bestArray;
    // Drop continuation tokens/flags that would skip past the items removed
    // from this page, and namespace truncation metadata so upstream fields
    // such as `totalCount` or `truncated` are never overwritten.
    const baseParts: string[] = [];
    for (const field of fields) {
      if (field.key === targetKey || STALE_CURSOR_KEYS.has(field.key)) continue;
      baseParts.push(`${field.keyJson}:${fieldValueText(field)}`);
    }
    const basePrefix = baseParts.length > 0 ? `${baseParts.join(',')},` : '';
    const prefix = `{${basePrefix}${JSON.stringify(targetKey)}:[`;
    const fitted = fitArrayPrefix(targetArray, maxBytes, kept => {
      const totalCount = targetArray.source.length;
      const metadata = JSON.stringify({
        truncated: true,
        field: targetKey,
        totalCount,
        returnedCount: kept,
        message: `Truncated "${targetKey}" from ${totalCount} items to ${kept} to stay within the ${maxBytes}-byte tool-result cap. Pass a smaller limit or filter parameters if the endpoint supports them.`,
      });
      return { prefix, suffix: `],"_truncation":${metadata}}` };
    });
    if (fitted !== null) {
      return { text: fitted.text, truncated: true };
    }
  }
  if (bestArray !== null) materializeSerializedArray(bestArray);
  return truncateWithMarker(buildRecordText(fields), maxBytes);
}

/**
 * Serialize `data` for the tool result, capped at `maxBytes`.
 *
 * A caller may summarize an oversized result before generic truncation.
 * When an oversized payload is a top-level array or an object whose largest
 * field is an array, trailing whole items are dropped so the result stays valid,
 * parseable JSON with `truncated`, `totalCount`, and `returnedCount`. Other
 * oversized payloads (or caps too small for the envelope) fall back to a
 * code-point-safe byte cut with the `[truncated]` marker.
 */
export function serializeWithCap(
  data: unknown,
  maxBytes = MAX_RESULT_BYTES,
  summarize?: (data: unknown, maxBytes: number) => { text: string; truncated: boolean } | null
): {
  text: string;
  truncated: boolean;
} {
  // Callers such as the environment draft readout pass an infinite cap to
  // mean "never truncate". Serialize the full payload without sizing a typed
  // array from the cap; NaN and negative infinity fall through as a zero cap.
  if (!Number.isFinite(maxBytes)) {
    if (maxBytes > 0) return { text: JSON.stringify(data) ?? 'null', truncated: false };
    maxBytes = 0;
  }
  const scratch = new Uint8Array(Math.max(4, maxBytes + 4));
  if (Array.isArray(data) && !hasCustomToJSON(data)) {
    const serialized = createSerializedArray(data);
    if (data.length > 0) extendSerializedArrayCapped(serialized, maxBytes, scratch);
    if (!serialized.overflowed && 2 + serialized.joinedBytes <= maxBytes) {
      return { text: `[${serialized.items.join(',')}]`, truncated: false };
    }
    const summary = summarize?.(data, maxBytes);
    if (summary) return summary;
    if (data.length > 0) {
      const fitted = fitArrayPrefix(serialized, maxBytes, kept => {
        const message = `Truncated ${data.length} items to ${kept} to stay within the ${maxBytes}-byte tool-result cap. Pass filter or pagination parameters if the endpoint supports them.`;
        const suffixStart = `],"truncated":true,"totalCount":${data.length},"returnedCount":${kept},"message":`;
        return {
          prefix: '{"items":[',
          suffix: `${suffixStart}${JSON.stringify(message)}}`,
        };
      });
      if (fitted !== null) {
        return { text: fitted.text, truncated: true };
      }
    }
    materializeSerializedArray(serialized);
    return truncateWithMarker(`[${serialized.items.join(',')}]`, maxBytes);
  }
  if (typeof data === 'object' && data !== null && !Array.isArray(data) && !hasCustomToJSON(data)) {
    return serializeRecordWithCap(data as Record<string, unknown>, maxBytes, scratch, summarize);
  }
  return serializeGenericWithCap(data, maxBytes, scratch, summarize);
}

type TrpcErrorBody = {
  error?: {
    message?: unknown;
    code?: unknown;
    data?: { code?: unknown; httpStatus?: unknown; path?: unknown };
  };
};

/**
 * A tRPC success body: `{ result: { data } }`. A void procedure serializes to
 * `{ result: {} }` — `JSON.stringify` drops the `undefined` `data` field — so a
 * `result` object without `data` is a successful void result, not a missing
 * body. Missing the distinction would report an error after a write landed and
 * push an agent to re-apply it.
 *
 * Only the shapes tRPC actually emits count: an empty object (void) or an
 * object whose only key is `data`. An arbitrary 2xx body that happens to carry
 * a `result` object — `{"result":{"nonsense":true}}` — is not a success
 * envelope, and reading it as a successful void write would tell the agent a
 * mutation landed that may never have run.
 */
type TrpcSuccessBody = { result: { data?: unknown } };

function isTrpcSuccessBody(body: unknown): body is TrpcSuccessBody {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const result = (body as { result?: unknown }).result;
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return false;
  return Object.keys(result).every(key => key === 'data');
}

/**
 * Whether the response body is an app-level tRPC error: apps/web answered and
 * the failure's outcome is known. A tRPC error envelope always carries a
 * non-empty message (its error formatter fills one in). A body without one — an
 * HTML/text gateway page, or a platform JSON error like
 * `{"error":"FUNCTION_INVOCATION_TIMEOUT"}` — is a gateway/function failure,
 * not an app-level answer.
 */
function hasTrpcErrorMessage(body: TrpcErrorBody | null): boolean {
  const message = body?.error?.message;
  return typeof message === 'string' && message.length > 0;
}

function toTrpcFailure(status: number, body: TrpcErrorBody | null, path: string): JsonRpcFailure {
  const json = body?.error ?? {};
  const data = json.data ?? {};
  const message =
    typeof json.message === 'string' && json.message.length > 0
      ? json.message
      : `Upstream Kilo request for "${path}" failed with HTTP ${status}`;
  return new JsonRpcFailure(INTERNAL_ERROR, message, {
    path,
    trpcCode: typeof data.code === 'string' ? data.code : undefined,
    httpStatus: typeof data.httpStatus === 'number' ? data.httpStatus : status,
  });
}

/**
 * The failure for a mutation whose outcome is unknown: the request may have
 * reached apps/web (a rejected fetch, a gateway/function non-2xx with no tRPC
 * error body, an unreadable or non-tRPC 2xx body), so the write may have
 * applied. Never advertise a blind retry — a retry would duplicate the
 * mutation (e.g. two agent profiles from one request). Safe to surface — no
 * token in it.
 */
function ambiguousMutationFailure(path: string, options?: ErrorOptions): JsonRpcFailure {
  return new JsonRpcFailure(
    INTERNAL_ERROR,
    `Could not reach the Kilo API for "${path}". This mutation may or may not have been applied — check the current state before retrying.`,
    { path, ambiguous: true },
    options
  );
}

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,40}$/;
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/**
 * Extract only a bounded machine error code (for example `ECONNREFUSED` from
 * a fetch `cause.code`) for structured diagnostics. Never returns messages or
 * arbitrary thrown values, which may contain URLs, tokens, or payload text.
 */
function diagnosticErrorCode(error: unknown): string | undefined {
  const candidates = [error, (error as { cause?: unknown } | null)?.cause];
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) continue;
    const code = (candidate as { code?: unknown }).code;
    if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) return code;
  }
  return undefined;
}

function diagnosticErrorName(error: unknown): string {
  if (error instanceof Error && SAFE_ERROR_NAME.test(error.name)) return error.name;
  return 'NonError';
}

/**
 * Emit one closed-vocabulary diagnostic for a rejected upstream fetch. The raw
 * error message and request URL are never logged: both can contain credentials
 * or request data.
 */
function logUpstreamFetchFailure(input: {
  path: string;
  kind: CatalogRow['kind'];
  method: string;
  aborted: boolean;
  error: unknown;
  trace?: TraceContext;
}): void {
  const errorCode = diagnosticErrorCode(input.error);
  console.error(
    JSON.stringify({
      event: 'kilo_mcp.upstream_fetch.failed',
      path: input.path,
      kind: input.kind,
      method: input.method,
      aborted: input.aborted,
      errorName: diagnosticErrorName(input.error),
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(input.trace !== undefined ? { traceId: input.trace.traceId } : {}),
    })
  );
}

/**
 * Log a failed upstream fetch and throw the caller-visible classification: an
 * ambiguous failure for mutations, a retryable network error for queries.
 */
function throwUpstreamFetchFailure(input: {
  path: string;
  row: CatalogRow;
  method: string;
  aborted: boolean;
  error: unknown;
  trace?: TraceContext;
}): never {
  logUpstreamFetchFailure({
    path: input.path,
    kind: input.row.kind,
    method: input.method,
    aborted: input.aborted,
    error: input.error,
    trace: input.trace,
  });
  if (input.row.kind === 'mutation') {
    // The request may have reached apps/web before the connection failed, so
    // the write's outcome is unknown: say so instead of telling the agent to
    // retry blindly.
    throw ambiguousMutationFailure(input.path, { cause: input.error });
  }
  // Network-level failure: retryable, and safe to surface — no token in it.
  throw new JsonRpcFailure(
    INTERNAL_ERROR,
    `Could not reach the Kilo API for "${input.path}". Retry the call.`,
    { path: input.path, retryable: true },
    { cause: input.error }
  );
}

/**
 * The failure for a mutation whose app-level error cannot be pinned to a
 * pre-write rejection. tRPC raises a 5xx-class error (INTERNAL_SERVER_ERROR,
 * NOT_IMPLEMENTED) *after* the resolver returned — output validation, a
 * post-resolver middleware, a serialization failure — so the write can have
 * committed and still come back as an error envelope. The outcome is unknown:
 * say so instead of inviting a duplicate write. A 4xx-class tRPC error is a
 * rejection the app returns before the write (validation, authorization,
 * not-found, precondition), so it keeps the ordinary mapping. Safe to surface —
 * no token in it.
 */
function ambiguousMutationAppError(path: string, status: number): JsonRpcFailure {
  return new JsonRpcFailure(
    INTERNAL_ERROR,
    `The Kilo API failed on "${path}" (HTTP ${status}). This mutation may or may not have been applied — check the current state before retrying.`,
    { path, ambiguous: true, httpStatus: status }
  );
}

/**
 * Resolve a catalog row by exact key. `hasOwnProperty` keeps the catalog an
 * allowlist: a prototype name (`__proto__`) is never a row.
 */
function catalogRowFor(catalog: Catalog, path: string): CatalogRow | undefined {
  return Object.prototype.hasOwnProperty.call(catalog, path) ? catalog[path] : undefined;
}

/**
 * Build a compact static summary of expected top-level input fields from a
 * bundled JSON Schema so an agent can fix a wrong field name or missing
 * required key in a single step without re-running `search`. Reads ONLY static
 * schema metadata — never echoes caller keys or values.
 */
function collectSchemaProperties(
  schema: Record<string, unknown>,
  propertiesOut: Map<string, unknown>,
  requiredOut: Set<string>,
  depth = 0
): void {
  if (depth > 3) return;
  const properties = schema['properties'];
  if (typeof properties === 'object' && properties !== null && !Array.isArray(properties)) {
    for (const [key, prop] of Object.entries(properties as Record<string, unknown>)) {
      if (!propertiesOut.has(key)) propertiesOut.set(key, prop);
    }
  }
  if (Array.isArray(schema['required'])) {
    for (const key of schema['required']) {
      if (typeof key === 'string') requiredOut.add(key);
    }
  }
  // Collect fields from top-level schema compositions (e.g. organizations.* allOf schemas).
  for (const combiner of ['allOf', 'anyOf', 'oneOf'] as const) {
    const branches = schema[combiner];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (typeof branch === 'object' && branch !== null && !Array.isArray(branch)) {
        // Only mark required keys from allOf (anyOf/oneOf branches have alternative requirements).
        const targetRequired = combiner === 'allOf' ? requiredOut : new Set<string>();
        collectSchemaProperties(
          branch as Record<string, unknown>,
          propertiesOut,
          targetRequired,
          depth + 1
        );
      }
    }
  }
}

function summarizeExpectedInput(inputSchema: Record<string, unknown>): string | null {
  const collected = new Map<string, unknown>();
  const requiredSet = new Set<string>();
  collectSchemaProperties(inputSchema, collected, requiredSet);
  const entries = [...collected.entries()];
  if (entries.length === 0) return null;

  // Place required fields first so truncation never drops a required parameter.
  const ordered = [
    ...entries.filter(([key]) => requiredSet.has(key)),
    ...entries.filter(([key]) => !requiredSet.has(key)),
  ];

  const MAX_HINT_FIELDS = 10;
  const formatted = ordered.slice(0, MAX_HINT_FIELDS).map(([key, prop]) => {
    const reqMark = requiredSet.has(key) ? '*' : '';
    if (typeof prop !== 'object' || prop === null || Array.isArray(prop)) {
      return `${key}${reqMark}`;
    }
    const schemaProp = prop as Record<string, unknown>;
    const enumValues = schemaProp['enum'];
    if (Array.isArray(enumValues) && enumValues.length > 0 && enumValues.length <= 5) {
      const literals = enumValues.map(v => JSON.stringify(v)).join('|');
      return `${key}${reqMark} (${literals})`;
    }
    const typeVal = schemaProp['type'];
    if (typeof typeVal === 'string') {
      return `${key}${reqMark} (${typeVal})`;
    }
    return `${key}${reqMark}`;
  });

  const overflow =
    entries.length > MAX_HINT_FIELDS ? `, … +${entries.length - MAX_HINT_FIELDS} more` : '';
  const legend = requiredSet.size > 0 ? ' (* = required)' : '';
  return `Expected fields: ${formatted.join(', ')}${overflow}${legend}.`;
}

/** The unknown-path refusal shared by `call` and `call_protected`. */
function unknownPath(
  path: string,
  suggestions: Array<{ path: string; kind: CatalogRow['kind'] }> = []
): JsonRpcFailure {
  if (suggestions.length > 0) {
    const hint = suggestions.map(s => `"${s.path}" (${s.kind})`).join(', ');
    return new JsonRpcFailure(
      INVALID_PARAMS,
      `Unknown path "${path}". Closest catalog paths: ${hint}. Run the search tool to inspect their input schemas before calling.`,
      { path, suggestions }
    );
  }
  return new JsonRpcFailure(
    INVALID_PARAMS,
    `Unknown path "${path}". The call tool only accepts paths published in the Kilo catalog — run the search tool first and call one of the paths it returns.`,
    { path }
  );
}

/**
 * Fail-closed refusal for a protected call that cannot be recorded and later
 * claimed: the pending-request store is unbound, or the grant carries no
 * connection id. A guarded call is never run without a recorded, approved
 * request, and no store message reaches the caller.
 */
function protectedRequestsUnavailable(path: string): JsonRpcFailure {
  return new JsonRpcFailure(
    INTERNAL_ERROR,
    `Could not record this admin or debug request for "${path}". Retry the call; if it keeps failing, reconnect the Kilo MCP server.`,
    { path, retryable: true }
  );
}

/**
 * Validate `input` against the endpoint's published schema and answer whether it
 * is forwarded as the tRPC `input` value. `call`, `call_protected` and
 * `submit_otp`'s recorded-payload re-check all run these exact checks, so the
 * payload the user approves is exactly the payload the upstream receives.
 */
export function assertInputMatchesSchema(row: CatalogRow, path: string, input: unknown): boolean {
  const schemaIsEmpty = isNoInputSchema(row.inputSchema);
  const sendInput = input !== undefined && input !== null;
  if (schemaIsEmpty && sendInput) {
    throw new JsonRpcFailure(
      INVALID_PARAMS,
      `"${path}" takes no input; omit "input" for this endpoint.`,
      { path, schemaLocations: ['#/noInput'] }
    );
  }
  if (sendInput && !schemaIsEmpty) {
    const { valid, errors } = validatorFor(row.inputSchema).validate(input);
    if (!valid) {
      const violations = describeViolations(errors);
      const schemaLocations = extractSchemaLocations(errors, row.inputSchema);
      const expectedHint = summarizeExpectedInput(row.inputSchema);

      throw new JsonRpcFailure(
        INVALID_PARAMS,
        `Input does not match the published schema for "${path}": ${violations.join('; ')}${
          expectedHint ? `. ${expectedHint}` : ''
        }`,
        { path, violations, ...(schemaLocations.length > 0 ? { schemaLocations } : {}) }
      );
    }
  }
  if (!sendInput && !schemaIsEmpty) {
    const required = Array.isArray(row.inputSchema['required']) ? row.inputSchema['required'] : [];
    if (required.length > 0) {
      const expectedHint = summarizeExpectedInput(row.inputSchema);
      throw new JsonRpcFailure(
        INVALID_PARAMS,
        `Input does not match the published schema for "${path}": (root): input is required (missing ${required
          .map(key => String(key))
          .join(', ')})${expectedHint ? `. ${expectedHint}` : ''}`,
        { path, violations: ['(root): input is required'], schemaLocations: ['#/required'] }
      );
    }
  }

  return sendInput;
}

/**
 * The one upstream path `call` and `submit_otp` share: forward an
 * already-validated call to apps/web over its public tRPC transport, chosen by
 * the catalog row's `kind`:
 *
 * - `query`: usually `GET {WEB_BASE_URL}/api/trpc/{path}` with `?input=<JSON>`
 *   when input is sent, or `?input={}` when input is omitted for a procedure
 *   whose schema accepts an empty object. Request logs use POST to keep
 *   project IDs out of URLs. Query network failures are retryable regardless
 *   of transport.
 * - `mutation`: `POST` to the same URL with no `input` query parameter,
 *   `Content-Type: application/json`, and a JSON body (`{}` for a procedure
 *   that takes no input). tRPC accepts a mutation only on POST and its
 *   json content-type handler reads `req.json()`, so an empty body is a 400 —
 *   a body is always sent. A network failure leaves the outcome unknown, so it
 *   is reported as ambiguous, never as a blind retry. A gateway/function
 *   failure (a non-2xx with no tRPC error message, like app.kilo.ai's
 *   FUNCTION_INVOCATION_TIMEOUT 504) and a 2xx whose result cannot be read are
 *   the same unknown-outcome case: the POST reached the platform, so a
 *   mutation reports them as ambiguous too. An app-level tRPC error does not
 *   settle it either: tRPC raises a 5xx-class error after the resolver returned
 *   (output validation, post-resolver middleware), so a committed write can
 *   come back as an error envelope — a mutation reports a 5xx-class tRPC error
 *   as ambiguous as well. A 4xx-class tRPC error is raised before the write
 *   (validation, authorization, not-found, precondition) and keeps the ordinary
 *   mapping. Queries keep their plain upstream errors.
 *
 * apps/web resolves identity from the forwarded bearer and the organization
 * header — both come from the verified grant props (see
 * `forwardedAuthFromProps`): the bearer is the Kilo credential bound to the
 * grant, and the organization header is the grant's organization (never a
 * caller-supplied header). Either transport keeps the same `Accept`,
 * `Authorization`, and organization headers and the same `fetchImpl ?? fetch`
 * injection.
 *
 * The caller has already validated `input` against the published schema and,
 * for a guarded row, obtained the user's approval; every rejection decidable
 * locally is thrown before any upstream request. Scoped authority is checked
 * again at this final forwarding boundary.
 */
export async function forwardCatalogCall(options: {
  row: CatalogRow;
  input: unknown;
  auth: ForwardedAuth;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
  maxResultBytes?: number;
  maxResponseBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  trace?: TraceContext;
}): Promise<{ text: string; truncated: boolean }> {
  const upstream = await fetchCatalogCall(options);
  return serializeCatalogResult(options.row.path, options.input, upstream, options.maxResultBytes);
}

function serializeCatalogResult(
  path: string,
  input: unknown,
  upstream: unknown,
  maxBytes = MAX_RESULT_BYTES
) {
  if (path !== SAVINGS_BREAKDOWN_PATH) return serializeWithCap(upstream, maxBytes);

  const data = labelSavingsModes(input, upstream);
  return serializeWithCap(data, maxBytes, summarizeSavingsBreakdown);
}

export async function fetchCatalogCall(options: {
  row: CatalogRow;
  input: unknown;
  auth: ForwardedAuth;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
  maxResponseBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  trace?: TraceContext;
}): Promise<unknown> {
  const { row, input, auth } = options;
  assertScopedCall(auth, row.path, input, row.kind);
  return fetchCatalogCallAfterAuthority(options);
}

export type CatalogBatchCallItem = {
  row: CatalogRow;
  input: unknown;
};

export type CatalogBatchCallOutcome = { ok: true; data: unknown } | { ok: false; error: unknown };

/** Upper bounds for one tRPC HTTP batch and its shared upstream fan-out. */
export const CATALOG_BATCH_MAX_SIZE = 20;
export const CATALOG_BATCH_MAX_URL_BYTES = 6_000;
export const CATALOG_BATCH_MAX_CONCURRENCY = 4;

type IndexedCatalogBatchItem = {
  index: number;
  item: CatalogBatchCallItem;
};

function batchTransportIsPost(item: CatalogBatchCallItem): boolean {
  return item.row.kind === 'mutation' || isMcpPostQuery(item.row.path);
}

function batchItemInput(item: CatalogBatchCallItem): unknown {
  const { input, row } = item;
  if (input !== undefined && input !== null) return input;
  if (
    !isNoInputSchema(row.inputSchema) &&
    row.inputSchema['type'] === 'object' &&
    validatorFor(row.inputSchema).validate({}).valid
  ) {
    return {};
  }
  return undefined;
}

function buildBatchInputMap(
  indexed: ReadonlyArray<IndexedCatalogBatchItem>
): Record<string, unknown> {
  const inputMap: Record<string, unknown> = {};
  indexed.forEach((entry, index) => {
    const input = batchItemInput(entry.item);
    if (input !== undefined) inputMap[String(index)] = input;
  });
  return inputMap;
}

function buildBatchUrl(
  webBaseUrl: string,
  indexed: ReadonlyArray<IndexedCatalogBatchItem>,
  post: boolean
): URL {
  const paths = indexed.map(entry => entry.item.row.path).join(',');
  const url = new URL(`/api/trpc/${paths}`, webBaseUrl);
  url.searchParams.set('batch', '1');
  if (!post) {
    const inputMap = buildBatchInputMap(indexed);
    if (Object.keys(inputMap).length > 0) {
      url.searchParams.set('input', JSON.stringify(inputMap));
    }
  }
  return url;
}

function chunkCatalogBatchItems(
  options: { auth: ForwardedAuth; webBaseUrl: string },
  indexed: ReadonlyArray<IndexedCatalogBatchItem>
): IndexedCatalogBatchItem[][] {
  const chunks: IndexedCatalogBatchItem[][] = [];
  let current: IndexedCatalogBatchItem[] = [];
  const utsInvoke =
    options.auth.credential === 'uts' &&
    options.auth.catalogScope === KILO_MCP_CATALOG_INVOKE_SCOPE;
  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = [];
    }
  };
  for (const entry of indexed) {
    const first = current[0];
    if (first) {
      const post = batchTransportIsPost(first.item);
      const compatible =
        current.length < CATALOG_BATCH_MAX_SIZE &&
        batchTransportIsPost(entry.item) === post &&
        (!utsInvoke || first.item.row.path === entry.item.row.path);
      if (compatible) {
        const url = buildBatchUrl(options.webBaseUrl, [...current, entry], post);
        if (utf8ByteLength(url.toString()) > CATALOG_BATCH_MAX_URL_BYTES) {
          flush();
        }
      } else {
        flush();
      }
    }
    current.push(entry);
  }
  flush();
  return chunks;
}

function mapBatchItemOutcome(
  raw: unknown,
  responseStatus: number,
  responseOk: boolean,
  item: CatalogBatchCallItem
): CatalogBatchCallOutcome {
  if (isTrpcSuccessBody(raw)) {
    return {
      ok: true,
      data: Object.prototype.hasOwnProperty.call(raw.result, 'data') ? raw.result.data : null,
    };
  }
  const row = item.row;
  const errBody =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as TrpcErrorBody) : null;
  if (!hasTrpcErrorMessage(errBody)) {
    if (row.kind === 'mutation') {
      return { ok: false, error: ambiguousMutationFailure(row.path) };
    }
    if (responseOk) {
      return {
        ok: false,
        error: new JsonRpcFailure(
          INTERNAL_ERROR,
          `The Kilo API replied to "${row.path}" without a tRPC result body.`,
          { path: row.path }
        ),
      };
    }
    return { ok: false, error: toTrpcFailure(responseStatus, errBody, row.path) };
  }
  const data = errBody?.error?.data;
  const itemStatus = typeof data?.httpStatus === 'number' ? data.httpStatus : responseStatus;
  if (row.kind === 'mutation' && itemStatus >= 500) {
    return { ok: false, error: ambiguousMutationAppError(row.path, itemStatus) };
  }
  return { ok: false, error: toTrpcFailure(itemStatus, errBody, row.path) };
}

async function executeCatalogBatchChunk(
  options: {
    auth: ForwardedAuth;
    webBaseUrl: string;
    fetchImpl?: typeof fetch;
    maxResponseBytes?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    trace?: TraceContext;
  },
  indexed: ReadonlyArray<IndexedCatalogBatchItem>
): Promise<CatalogBatchCallOutcome[]> {
  if (indexed.length === 0) return [];
  const first = indexed[0];
  if (!first) return [];
  const firstRow = first.item.row;
  const firstPath = firstRow.path;
  const post = batchTransportIsPost(first.item);
  const url = buildBatchUrl(options.webBaseUrl, indexed, post);
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization:
      options.auth.credential === 'uts'
        ? await options.auth.kiloApiAuthorization(
            options.auth.catalogScope === KILO_MCP_CATALOG_INVOKE_SCOPE ? firstPath : undefined
          )
        : options.auth.authorization,
    ...traceHeaders(options.trace),
  };
  if (options.auth.organizationId) {
    headers[ORGANIZATION_ID_HEADER] = options.auth.organizationId;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? CATALOG_FETCH_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_CATALOG_RESPONSE_BYTES;
  const controller = new AbortController();
  const onCallerAbort = () => {
    controller.abort(options.signal?.reason);
  };
  if (options.signal?.aborted) {
    controller.abort(options.signal.reason);
  } else if (options.signal) {
    options.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new DOMException('Upstream catalog fetch timed out', 'TimeoutError'));
  }, timeoutMs);

  const init: RequestInit = post
    ? {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
        body: JSON.stringify(buildBatchInputMap(indexed)),
      }
    : {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      };

  let response: Response | undefined;
  let bodyRead: BoundedResponseRead | undefined;
  let splitNeeded = false;
  try {
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (error) {
      if (
        options.signal?.aborted &&
        (error === options.signal.reason || diagnosticErrorName(error) === 'AbortError')
      ) {
        throw error;
      }
      throwUpstreamFetchFailure({
        path: firstPath,
        row: firstRow,
        method: post ? 'POST' : 'GET',
        aborted:
          controller.signal.aborted === true ||
          options.signal?.aborted === true ||
          diagnosticErrorName(error) === 'AbortError' ||
          diagnosticErrorName(error) === 'TimeoutError',
        error,
        trace: options.trace,
      });
    }

    if (
      String(response.type) === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel().catch(() => {});
      if (firstRow.kind === 'mutation') {
        throw ambiguousMutationFailure(firstPath);
      }
      throw new JsonRpcFailure(
        INTERNAL_ERROR,
        `The Kilo API redirected "${firstPath}" (HTTP ${response.status}); redirects are not followed.`,
        { path: firstPath, httpStatus: response.status }
      );
    }

    if ((response.status === 414 || response.status === 413) && indexed.length > 1) {
      await response.body?.cancel().catch(() => {});
      splitNeeded = true;
    } else {
      bodyRead = await readBoundedResponseJson(response, maxResponseBytes, controller.signal);
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }

  if (splitNeeded) {
    const mid = Math.floor(indexed.length / 2);
    const left = await executeCatalogBatchChunk(options, indexed.slice(0, mid));
    const right = await executeCatalogBatchChunk(options, indexed.slice(mid));
    return [...left, ...right];
  }
  if (!response || !bodyRead) {
    throw new JsonRpcFailure(
      INTERNAL_ERROR,
      `The Kilo API returned no response for "${firstPath}".`,
      { path: firstPath }
    );
  }

  const resolvedResponse = response;
  const resolvedRead = bodyRead;
  if (!resolvedRead.ok) {
    if (resolvedRead.reason === 'read_error') {
      if (options.signal?.aborted) {
        throw resolvedRead.error;
      }
      throwUpstreamFetchFailure({
        path: firstPath,
        row: firstRow,
        method: post ? 'POST' : 'GET',
        aborted:
          controller.signal.aborted === true ||
          options.signal?.aborted === true ||
          diagnosticErrorName(resolvedRead.error) === 'AbortError' ||
          diagnosticErrorName(resolvedRead.error) === 'TimeoutError',
        error: resolvedRead.error,
        trace: options.trace,
      });
    }
    if (indexed.length > 1) {
      const mid = Math.floor(indexed.length / 2);
      const left = await executeCatalogBatchChunk(options, indexed.slice(0, mid));
      const right = await executeCatalogBatchChunk(options, indexed.slice(mid));
      return [...left, ...right];
    }
    return [
      {
        ok: false,
        error: new JsonRpcFailure(
          INTERNAL_ERROR,
          `The Kilo API response for "${firstPath}" exceeded the maximum allowed size.`,
          {
            path: firstPath,
            ...(resolvedResponse.ok ? {} : { httpStatus: resolvedResponse.status }),
          }
        ),
      },
    ];
  }

  const body: unknown = resolvedRead.body;
  if (
    options.auth.credential === 'uts' &&
    resolvedResponse.status === 503 &&
    PreDispatchUnavailableSchema.safeParse(body).success
  ) {
    const retryAfterSeconds = Number(resolvedResponse.headers.get('retry-after'));
    if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
      throw new JsonRpcFailure(
        INTERNAL_ERROR,
        `The Kilo API could not authorize "${firstPath}" before dispatch. Retry after ${retryAfterSeconds} seconds.`,
        { path: firstPath, httpStatus: 503, retryable: true, retryAfterSeconds }
      );
    }
  }

  if (Array.isArray(body)) {
    if (body.length !== indexed.length) {
      if (!resolvedResponse.ok) {
        throw toTrpcFailure(resolvedResponse.status, body as TrpcErrorBody, firstPath);
      }
      throw new JsonRpcFailure(
        INTERNAL_ERROR,
        `The Kilo API replied to "${firstPath}" without a tRPC batch result body.`,
        { path: firstPath }
      );
    }
    return indexed.map((entry, index) =>
      mapBatchItemOutcome(body[index], resolvedResponse.status, resolvedResponse.ok, entry.item)
    );
  }

  if (!resolvedResponse.ok) {
    if (firstRow.kind === 'mutation') {
      if (hasTrpcErrorMessage(body as TrpcErrorBody | null)) {
        if (resolvedResponse.status >= 500) {
          throw ambiguousMutationAppError(firstPath, resolvedResponse.status);
        }
        throw toTrpcFailure(resolvedResponse.status, body as TrpcErrorBody, firstPath);
      }
      throw ambiguousMutationFailure(firstPath);
    }
    throw toTrpcFailure(resolvedResponse.status, body as TrpcErrorBody, firstPath);
  }

  if (indexed.length === 1 && isTrpcSuccessBody(body)) {
    return [
      {
        ok: true,
        data: Object.prototype.hasOwnProperty.call(body.result, 'data') ? body.result.data : null,
      },
    ];
  }

  if (firstRow.kind === 'mutation') {
    throw ambiguousMutationFailure(firstPath);
  }
  throw new JsonRpcFailure(
    INTERNAL_ERROR,
    `The Kilo API replied to "${firstPath}" without a tRPC result body.`,
    { path: firstPath }
  );
}

/**
 * Forward several already-authorized-by-caller procedure calls through tRPC's
 * HTTP batch transport. Every item is checked against the caller's scoped
 * authority before any request is made; items are chunked by batch size, URL
 * size and concurrent requests. Each returned outcome aligns with `items`.
 */
export async function fetchCatalogCallsBatch(options: {
  items: ReadonlyArray<CatalogBatchCallItem>;
  auth: ForwardedAuth;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
  maxResponseBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  trace?: TraceContext;
}): Promise<CatalogBatchCallOutcome[]> {
  if (options.items.length === 0) return [];
  for (const item of options.items) {
    assertScopedCall(options.auth, item.row.path, item.input, item.row.kind);
    if (options.auth.credential === 'uts') {
      const refusal = utsAuthorityRefusal(item.row, item.input, options.auth);
      if (refusal !== null) {
        throw new JsonRpcFailure(JSON_RPC_ERROR_CODES.UNAUTHORIZED, refusal);
      }
    }
  }
  const indexed = options.items.map((item, index) => ({ index, item }));
  const chunks = chunkCatalogBatchItems(options, indexed);
  const outcomes = new Array<CatalogBatchCallOutcome>(options.items.length);
  let nextChunk = 0;
  const worker = async () => {
    while (nextChunk < chunks.length) {
      const chunk = chunks[nextChunk];
      nextChunk += 1;
      if (!chunk) continue;
      const chunkOutcomes = await executeCatalogBatchChunk(options, chunk);
      chunk.forEach((entry, index) => {
        const outcome = chunkOutcomes[index];
        if (outcome) outcomes[entry.index] = outcome;
      });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CATALOG_BATCH_MAX_CONCURRENCY, chunks.length) }, () => worker())
  );
  return outcomes;
}

function utsAuthorityRefusal(
  row: CatalogRow,
  input: unknown,
  auth: Extract<ForwardedAuth, { credential: 'uts' }>
): string | null {
  if (isGuardedRow(row)) {
    return 'This connection cannot call that procedure. It is restricted from delegated MCP access.';
  }
  const org = auth.organizationId ?? null;
  switch (auth.catalogScope) {
    case KILO_MCP_CATALOG_INVOKE_SCOPE: {
      if (isGuardedMcpTarget(row.path)) {
        return 'This connection cannot call that procedure. It is restricted from delegated MCP access.';
      }
      const tenant = mcpInvokeTenantForCatalogTarget(row.path, row.inputSchema);
      if (mcpInvokeTenantMatches(org, input, tenant)) return null;
      if (org !== null) {
        if (tenant.kind === 'personal') {
          return 'This connection cannot call that procedure. It is a personal-account endpoint, but this connection is scoped to an organization. Reconnect with your personal account to call it.';
        }
        if (tenant.kind === 'org_selector') {
          const hints = tenant.selectors.map(selector =>
            selector === 'organizationIds' ? `${selector}: ["${org}"]` : `${selector}: "${org}"`
          );
          const multiNote =
            hints.length > 1 ? ` (every supplied organization selector must match "${org}")` : '';
          return `This connection cannot call that procedure. This connection is scoped to organization "${org}"; pass ${hints.join(' or ')}${multiNote}.`;
        }
        return `This connection cannot call that procedure. The supplied organization selector does not match this connection's bound organization ("${org}").`;
      }
      return 'This connection cannot call that procedure. This connection is scoped to your personal account; omit organization selectors or reconnect scoped to the target organization.';
    }
    case KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE:
      if (row.path !== MCP_ORG_PENDING_INTERACTIONS_PATH || row.kind !== 'query') {
        return 'This connection cannot call that procedure. This token is scoped only to organization pending-interaction reads.';
      }
      if (org === null) {
        return 'This connection cannot call that procedure. An organization-scoped token is required.';
      }
      if (mcpInvokeRequiredOrganizationMatches(org, input)) return null;
      return `This connection cannot call that procedure. Pass organizationId set to "${org}".`;
    default:
      if (row.kind === 'query' && isMcpDelegatedReadPath(row.path)) {
        return input === undefined
          ? null
          : 'This connection cannot call that procedure. Omit input when calling this read-only model endpoint.';
      }
      return `This connection cannot call that procedure. This connection only holds catalog.read scope (limited to ${Object.keys(MCP_DELEGATED_READ_PATHS).join(' and ')}); reconnect with kilo-mcp:catalog.invoke scope to call other procedures.`;
  }
}

/**
 * The upstream forwarding path once scoped authority has already been checked
 * by the caller. Not exported: public entry points keep the fail-closed check.
 */
async function fetchCatalogCallAfterAuthority(options: {
  row: CatalogRow;
  input: unknown;
  auth: ForwardedAuth;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
  maxResponseBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  trace?: TraceContext;
}): Promise<unknown> {
  const { row, input, auth, webBaseUrl } = options;
  if (auth.credential === 'uts') {
    const refusal = utsAuthorityRefusal(row, input, auth);
    if (refusal !== null) {
      throw new JsonRpcFailure(JSON_RPC_ERROR_CODES.UNAUTHORIZED, refusal);
    }
  }
  const path = row.path;
  const sendInput = input !== undefined && input !== null;
  const postInput = row.kind === 'mutation' || isMcpPostQuery(path);
  const url = new URL(`/api/trpc/${row.path}`, webBaseUrl);
  if (!postInput) {
    if (sendInput) {
      url.searchParams.set('input', JSON.stringify(input));
    } else if (
      // Many tRPC queries declare `z.object({ ...optional })` without outer `.optional()`, so
      // omitting `?input=` passes `undefined` and fails with HTTP 400. Sending `?input={}` matches
      // tRPC clients and also satisfies `.optional()` object schemas.
      !isNoInputSchema(row.inputSchema) &&
      row.inputSchema['type'] === 'object' &&
      validatorFor(row.inputSchema).validate({}).valid
    ) {
      url.searchParams.set('input', JSON.stringify({}));
    }
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization:
      auth.credential === 'uts'
        ? await auth.kiloApiAuthorization(
            auth.catalogScope === KILO_MCP_CATALOG_INVOKE_SCOPE ? path : undefined
          )
        : auth.authorization,
    ...traceHeaders(options.trace),
  };
  if (auth.organizationId) {
    headers[ORGANIZATION_ID_HEADER] = auth.organizationId;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? CATALOG_FETCH_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_CATALOG_RESPONSE_BYTES;
  const controller = new AbortController();
  const onCallerAbort = () => {
    controller.abort(options.signal?.reason);
  };
  if (options.signal?.aborted) {
    controller.abort(options.signal.reason);
  } else if (options.signal) {
    options.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new DOMException('Upstream catalog fetch timed out', 'TimeoutError'));
  }, timeoutMs);

  // An empty POST body is a 400. Use an empty object for procedures without input.
  // Never follow redirects: the request carries the live Kilo bearer and organization header.
  const init: RequestInit = postInput
    ? {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
        body: JSON.stringify(sendInput ? input : {}),
      }
    : {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      };

  let response: Response;
  let bodyRead: BoundedResponseRead;
  try {
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (error) {
      if (
        options.signal?.aborted &&
        (error === options.signal.reason || diagnosticErrorName(error) === 'AbortError')
      ) {
        throw error;
      }
      throwUpstreamFetchFailure({
        path,
        row,
        method: postInput ? 'POST' : 'GET',
        aborted:
          controller.signal.aborted === true ||
          options.signal?.aborted === true ||
          diagnosticErrorName(error) === 'AbortError' ||
          diagnosticErrorName(error) === 'TimeoutError',
        error,
        trace: options.trace,
      });
    }

    if (
      String(response.type) === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel().catch(() => {});
      if (row.kind === 'mutation') {
        throw ambiguousMutationFailure(path);
      }
      throw new JsonRpcFailure(
        INTERNAL_ERROR,
        `The Kilo API redirected "${path}" (HTTP ${response.status}); redirects are not followed.`,
        { path, httpStatus: response.status }
      );
    }

    bodyRead = await readBoundedResponseJson(response, maxResponseBytes, controller.signal);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }

  if (!bodyRead.ok) {
    if (bodyRead.reason === 'read_error') {
      if (options.signal?.aborted) {
        throw bodyRead.error;
      }
      throwUpstreamFetchFailure({
        path,
        row,
        method: postInput ? 'POST' : 'GET',
        aborted:
          controller.signal.aborted === true ||
          options.signal?.aborted === true ||
          diagnosticErrorName(bodyRead.error) === 'AbortError' ||
          diagnosticErrorName(bodyRead.error) === 'TimeoutError',
        error: bodyRead.error,
        trace: options.trace,
      });
    }
    if (row.kind === 'mutation') {
      throw ambiguousMutationFailure(path);
    }
    throw new JsonRpcFailure(
      INTERNAL_ERROR,
      `The Kilo API response for "${path}" exceeded the maximum allowed size.`,
      { path, ...(response.ok ? {} : { httpStatus: response.status }) }
    );
  }

  const body: unknown = bodyRead.body;

  if (
    auth.credential === 'uts' &&
    response.status === 503 &&
    PreDispatchUnavailableSchema.safeParse(body).success
  ) {
    const retryAfterSeconds = Number(response.headers.get('retry-after'));
    if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
      throw new JsonRpcFailure(
        INTERNAL_ERROR,
        `The Kilo API could not authorize "${path}" before dispatch. Retry after ${retryAfterSeconds} seconds.`,
        { path, httpStatus: 503, retryable: true, retryAfterSeconds }
      );
    }
  }

  if (!response.ok) {
    // A mutation that fails at the gateway/function layer — app.kilo.ai's
    // FUNCTION_INVOCATION_TIMEOUT 504, a 502 edge error — comes back non-2xx
    // with no tRPC error message. The POST reached the platform, so the write
    // may have landed: report it as ambiguous, like a rejected fetch, instead
    // of an ordinary upstream error that invites a blind retry.
    //
    // An app-level tRPC error is not proof the write did not land either: tRPC
    // raises a 5xx-class error AFTER the resolver returned (output validation,
    // a post-resolver middleware), so a committed mutation can still come back
    // as an error envelope. A 4xx-class tRPC error is a rejection raised before
    // the write, so it keeps the ordinary mapping. Queries are never ambiguous.
    if (row.kind === 'mutation') {
      if (hasTrpcErrorMessage(body as TrpcErrorBody | null)) {
        // The app answered: a 5xx-class error can have landed the write, so it
        // is ambiguous; a 4xx-class error was raised before the write and keeps
        // the ordinary mapping below.
        if (response.status >= 500) throw ambiguousMutationAppError(path, response.status);
      } else {
        throw ambiguousMutationFailure(path);
      }
    }
    throw toTrpcFailure(response.status, body as TrpcErrorBody, path);
  }

  const result = isTrpcSuccessBody(body) ? body.result : null;
  if (!result) {
    // A 2xx whose body cannot be read, or is not a tRPC result, says the API
    // accepted the request but not that anything failed: for a mutation the
    // write may have landed, and reporting a failure would invite a duplicate.
    if (row.kind === 'mutation') {
      throw ambiguousMutationFailure(path);
    }
    throw new JsonRpcFailure(
      INTERNAL_ERROR,
      `The Kilo API replied to "${path}" without a tRPC result body.`,
      { path }
    );
  }
  // A void procedure has no `data` key: serialize `null` so the agent gets a
  // success result instead of a false error for a write that landed.
  return Object.prototype.hasOwnProperty.call(result, 'data') ? result.data : null;
}

/**
 * The `call` tool: validate `input` against the endpoint's published schema and
 * forward a non-guarded endpoint to apps/web over its public tRPC transport.
 *
 * A guarded row (admin or debug) is refused locally before any upstream
 * request: `call` never runs one. Without the opt-in the refusal names the
 * checkbox to tick; with it, the refusal points at the OTP-protected tools.
 * apps/web enforces the admin rule again via `adminProcedure`.
 *
 * A scoped authority grant decides the input shape itself (see
 * `cloudAgentAuthorityInputSchema`), so its schema is built before the value is
 * read: the authority and the schema then judge the decoded value, which is the
 * value forwarded.
 */
export async function callCatalogEndpoint(options: {
  catalog: Catalog;
  path: string;
  input: unknown;
  auth: ForwardedAuth;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
  maxResultBytes?: number;
  signal?: AbortSignal;
  trace?: TraceContext;
}): Promise<{ text: string; truncated: boolean }> {
  const { catalog, path, input, auth } = options;
  const row = catalogRowFor(catalog, path);

  // A scoped grant's schema covers procedures whose catalog row differs —
  // models.list takes no input there, and cloudEnvironments.list is narrower —
  // and it carries the organization constraint. Building it refuses a procedure
  // outside the grant, and that refusal is the canned authority answer: the
  // builder's own error never reaches the caller. Environment setup procedures
  // use the catalog row's schema instead, so only the grant membership is
  // checked here.
  let scopedSchema: Record<string, unknown> | undefined;
  if (auth.cloudAgentAuthority !== undefined) {
    if (path.startsWith(ENVIRONMENT_SETUP_PROCEDURE_PREFIX)) {
      const operation = path.slice(ENVIRONMENT_SETUP_PROCEDURE_PREFIX.length);
      if (
        !auth.cloudAgentAuthority.environmentSetup ||
        !Object.hasOwn(environmentSetupAgentOperations, operation)
      ) {
        throw new ProtocolAuthorityFailure(AUTHORITY_REFUSAL);
      }
    } else {
      try {
        scopedSchema = scopedSchemaFor(auth.cloudAgentAuthority, path);
      } catch {
        throw new ProtocolAuthorityFailure(AUTHORITY_REFUSAL);
      }
    }
  }

  let inputSchema: Record<string, unknown>;
  if (scopedSchema !== undefined) {
    inputSchema = scopedSchema;
  } else {
    if (!row) {
      const suggestions =
        auth.cloudAgentAuthority === undefined
          ? suggestSimilarPaths(catalog, path, { includeGuarded: false, limit: 3 })
          : [];
      throw unknownPath(path, suggestions);
    }
    inputSchema = row.inputSchema;
  }

  // Decode before any payload check: the authority and the schema must judge the
  // value that is forwarded, not the client's JSON encoding of it.
  const decodedInput = decodeStringifiedInput(inputSchema, input);
  assertScopedCall(auth, path, decodedInput, row?.kind);
  if (!row) {
    // A granted procedure missing from the catalog is drift; the authority
    // checks above still decided whether this caller may ask at all.
    throw unknownPath(path);
  }
  if (isGuardedRow(row)) {
    throw new JsonRpcFailure(
      INVALID_PARAMS,
      auth.adminEnabled === true
        ? `"${path}" is an admin or debug endpoint. Use the call_protected tool, then submit_otp with the code from your authenticator app, to run it.`
        : `"${path}" is an admin or debug endpoint. Reconnect the Kilo MCP server and tick "Enable admin and debug actions" at sign-in to allow admin and debug actions.`,
      { path }
    );
  }
  assertInputMatchesSchema(
    inputSchema === row.inputSchema ? row : { ...row, inputSchema },
    path,
    decodedInput
  );
  return serializeCatalogResult(
    row.path,
    decodedInput,
    await fetchCatalogCallAfterAuthority({
      row,
      input: decodedInput,
      auth,
      webBaseUrl: options.webBaseUrl,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.trace ? { trace: options.trace } : {}),
    }),
    options.maxResultBytes
  );
}

/**
 * The `call_protected` tool: record a reviewed admin or debug call and answer
 * the `otp_required` result. No upstream request is made here — the recorded
 * request is claimed by `submit_otp` after the user's authenticator code
 * verifies, and only then does `executeProtectedCall` run it.
 */
export type ProtectedCallPendingPayload = {
  status: 'otp_required';
  request_id: string;
  expires_at: string;
  message: string;
};

export async function requestProtectedCall(options: {
  catalog: Catalog;
  path: string;
  input: unknown;
  auth: ForwardedAuth;
  requests?: ProtectedRequestsApi;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
}): Promise<{ text: string; truncated: boolean; structuredContent: ProtectedCallPendingPayload }> {
  const { catalog, path, input, auth, requests } = options;
  assertScopedCall(auth, path, input);
  const row = catalogRowFor(catalog, path);
  if (!row) {
    const suggestions =
      auth.cloudAgentAuthority === undefined && auth.adminEnabled === true
        ? suggestSimilarPaths(catalog, path, {
            includeGuarded: true,
            guardedOnly: true,
            limit: 3,
          })
        : [];
    throw unknownPath(path, suggestions);
  }
  if (!isGuardedRow(row)) {
    throw new JsonRpcFailure(
      INVALID_PARAMS,
      `"${path}" is not an admin or debug endpoint. Use the call tool for it.`,
      { path }
    );
  }
  // Validate before recording anything: the payload the user approves is
  // exactly the payload the schema describes. A JSON-encoded structured input
  // is decoded first, so the recorded payload is the value, not its encoding.
  const recordedInput = decodeStringifiedInput(row.inputSchema, input);
  const sendInput = assertInputMatchesSchema(row, path, recordedInput);

  const sessionId = auth.sessionId;
  if (!requests || typeof sessionId !== 'string' || sessionId.length === 0) {
    // Fail-closed: without a store (or a connection id to bind the request to)
    // the call can never be approved, and skipping the request would let a
    // guarded call run unapproved.
    throw protectedRequestsUnavailable(path);
  }

  let created: Awaited<ReturnType<ProtectedRequestsApi['createProtectedRequest']>>;
  try {
    created = await requests.createProtectedRequest({
      sessionId,
      kiloUserId: auth.kiloUserId,
      clientId: auth.clientId,
      path,
      kind: row.debug === true ? 'debug' : 'admin',
      inputJson: sendInput ? JSON.stringify(recordedInput) : null,
      nowIso: new Date().toISOString(),
    });
  } catch {
    // A store that throws must not surface its own message (it may embed a
    // credential) and must never let the call run unapproved.
    throw protectedRequestsUnavailable(path);
  }
  const { id, expiresAt } = created;

  const payload: ProtectedCallPendingPayload = {
    status: 'otp_required',
    request_id: id,
    expires_at: expiresAt,
    message:
      'Approval required: ask the user to read the current code from their authenticator app, then call submit_otp with this request_id and that code. The request expires at ' +
      expiresAt +
      '.',
  };
  return {
    text: JSON.stringify(payload),
    truncated: false,
    structuredContent: payload,
  };
}

/**
 * The `submit_otp` execution step: run the payload a claimed request recorded.
 *
 * The recorded path must still be a guarded catalog row and the recorded
 * `inputJson` must still satisfy that row's published schema — a mismatch is a
 * local refusal, never a silent rewrite of what the user approved. Only then is
 * the single upstream request made.
 */
export async function executeProtectedCall(options: {
  catalog: Catalog;
  path: string;
  inputJson: string | null;
  auth: ForwardedAuth;
  webBaseUrl: string;
  fetchImpl?: typeof fetch;
  trace?: TraceContext;
}): Promise<{ text: string; truncated: boolean }> {
  const { catalog, path, inputJson } = options;
  if (options.auth.cloudAgentAuthority !== undefined) {
    throw new JsonRpcFailure(
      INVALID_PARAMS,
      'Cloud Agent authority cannot execute protected calls'
    );
  }
  const row = catalogRowFor(catalog, path);
  if (!row || !isGuardedRow(row)) {
    // The catalog changed under a pending request (the row was demoted or
    // removed); the recorded call can no longer run.
    throw new JsonRpcFailure(
      INVALID_PARAMS,
      `The recorded admin or debug call for "${path}" is no longer available. Start a new admin or debug call with call_protected.`,
      { path }
    );
  }

  let input: unknown;
  if (inputJson !== null) {
    try {
      input = JSON.parse(inputJson);
    } catch {
      throw new JsonRpcFailure(
        INVALID_PARAMS,
        `The recorded input for "${path}" is not valid JSON. Start a new admin or debug call with call_protected.`,
        { path }
      );
    }
  }
  assertInputMatchesSchema(row, path, input);

  return forwardCatalogCall({
    row,
    input,
    auth: options.auth,
    webBaseUrl: options.webBaseUrl,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.trace ? { trace: options.trace } : {}),
  });
}
