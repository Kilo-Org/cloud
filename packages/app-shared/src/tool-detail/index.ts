import type { ToolExecutionStatus } from '@kilocode/session-ingest-contracts';
import { cloudAgentFileLabel } from '../cloud-agent-file-label';
import type { ToolPart } from '../opencode';

export * from '../web-search-proxy';

export type ToolDetailField = { key: string; value: string };

export type ToolDetailSummary = {
  name: string;
  summary?: string;
  /**
   * Whether `name` is a friendly known-tool label rather than a raw tool id or
   * an `mcp` `server/tool` identifier. `resolveName` produces only identifiers
   * today, so this is always false; a consumer treats a true value as English
   * app prose that must go to the gateway for translation.
   */
  nameIsLabel: boolean;
};

export type ToolDetail = {
  status: ToolExecutionStatus;
  name: string;
  summary?: string;
  arguments?: Record<string, unknown>;
  fields: ToolDetailField[];
  output?: { text: string; isJson: boolean };
  error?: string;
};

const labelKeys = ['description', 'query', 'url', 'filePath', 'path', 'pattern', 'name'];

const DEFAULT_VALUE_MAX_LENGTH = 4000;
const MAX_JSON_OUTPUT_LENGTH = 20000;
const TOOL_DETAIL_CACHE_TTL_MS = 60_000;
const TOOL_DETAIL_CACHE_MAX_ENTRIES = 64;
const TOOL_DETAIL_OUTPUT_CACHE_MAX_ENTRIES = 64;
// Completed tool outputs can span multiple megabytes, so only compact states
// are retained; large payloads are recomputed cheaply on render instead of
// being pinned in memory until their TTL or eviction.
const TOOL_DETAIL_CACHE_MAX_PAYLOAD_LENGTH = 10_000;
const TOOL_DETAIL_CACHE_MAX_PAYLOAD_DEPTH = 32;

type ToolDetailOutput = { text: string; isJson: boolean };

type ToolDetailCacheEntry = {
  tool: string;
  maxLength: number;
  status: ToolPart['state']['status'];
  input: Record<string, unknown>;
  output?: string | undefined;
  error?: string | undefined;
  expiresAt: number;
  detail: ToolDetail;
};

type ToolDetailOutputCacheEntry = {
  result: ToolDetailOutput;
  expiresAt: number;
};

type ExpiringCacheEntry = { expiresAt: number };

type PayloadBudget = { remaining: number };

// States are keyed by an opaque id held in a WeakMap so the cache never keeps
// a whole `ToolPart['state']` alive through its map keys.
const toolDetailCache = new Map<number, ToolDetailCacheEntry>();
const toolDetailStateIds = new WeakMap<ToolPart['state'], number>();
let nextToolDetailStateId = 1;
const toolDetailOutputCache = new Map<string, ToolDetailOutputCacheEntry>();

/**
 * Drops every memoized tool-detail and formatted-output entry. Repeated
 * renders reuse entries until the TTL or size bound evicts them; callers that
 * need a clean slate (tests, or an explicit cache reset) use this instead.
 */
export function clearToolDetailCache(): void {
  toolDetailCache.clear();
  toolDetailOutputCache.clear();
}

function setBoundedCache<K, V extends ExpiringCacheEntry>(
  cache: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
  now: number
): void {
  // Prune entries whose TTL elapsed even if they are never looked up again, so
  // expired states do not stay pinned until the LRU bound turns over.
  for (const [existingKey, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(existingKey);
  }
  // Deleting first moves a refreshed key to the newest end of Map order, so
  // the oldest untouched entry is always the one evicted.
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

function subtractPayloadSize(
  value: unknown,
  budget: PayloadBudget,
  seen: Set<object>,
  depth: number
): void {
  if (budget.remaining < 0) return;
  if (typeof value === 'string') {
    budget.remaining -= value.length;
    return;
  }
  if (value === null || typeof value !== 'object') {
    budget.remaining -= 1;
    return;
  }
  if (depth > TOOL_DETAIL_CACHE_MAX_PAYLOAD_DEPTH) {
    budget.remaining = -1;
    return;
  }
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    // Charge for the element count up front so a huge array is rejected in
    // O(1) without reading or walking its elements.
    budget.remaining -= value.length * 4 + 1;
    if (budget.remaining < 0) return;
    for (let index = 0; index < value.length; index += 1) {
      subtractPayloadSize(value[index], budget, seen, depth + 1);
      if (budget.remaining < 0) return;
    }
    return;
  }
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    budget.remaining -= key.length + 2;
    if (budget.remaining < 0) return;
    subtractPayloadSize((value as Record<string, unknown>)[key], budget, seen, depth + 1);
    if (budget.remaining < 0) return;
  }
}

function exceedsCachePayloadBudget(
  input: Record<string, unknown>,
  output: string | undefined,
  error: string | undefined
): boolean {
  const budget: PayloadBudget = {
    remaining: TOOL_DETAIL_CACHE_MAX_PAYLOAD_LENGTH - (output?.length ?? 0) - (error?.length ?? 0),
  };
  if (budget.remaining < 0) return true;
  subtractPayloadSize(input, budget, new Set<object>(), 0);
  return budget.remaining < 0;
}
/**
 * The row projection truncates the summary to 60 characters, so the whitespace
 * collapse only ever needs a short prefix of each candidate. Bounding it before
 * the collapse keeps the per-render row path O(1) in argument size instead of
 * regex-scanning a multi-hundred-KB string scalar on every render.
 */
const SUMMARY_SOURCE_MAX_LENGTH = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Trims and bounds one summary candidate before the whitespace collapse. */
function capSummarySource(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > SUMMARY_SOURCE_MAX_LENGTH
    ? trimmed.slice(0, SUMMARY_SOURCE_MAX_LENGTH)
    : trimmed;
}

function resolveName(
  tool: string,
  input: Record<string, unknown>
): {
  name: string;
  isLabel: boolean;
} {
  if (tool === 'mcp') {
    const serverName = typeof input['server_name'] === 'string' ? input['server_name'] : undefined;
    const toolName = typeof input['tool_name'] === 'string' ? input['tool_name'] : undefined;
    if (serverName?.trim() && toolName?.trim()) {
      return { name: `${serverName}/${toolName}`, isLabel: false };
    }
  }

  return { name: tool, isLabel: false };
}

function resolveArguments(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  if (tool === 'mcp' && isRecord(input['arguments'])) {
    return input['arguments'];
  }
  return input;
}

function questionSummary(input: Record<string, unknown>): string | undefined {
  const questions = input['questions'];
  let question: string | undefined;
  if (Array.isArray(questions) && isRecord(questions[0])) {
    const firstQuestion = questions[0]['question'];
    if (typeof firstQuestion === 'string' && firstQuestion.trim().length > 0) {
      question = firstQuestion;
    }
  }
  if (
    question === undefined &&
    typeof input['question'] === 'string' &&
    input['question'].trim().length > 0
  ) {
    question = input['question'];
  }
  return question === undefined ? undefined : capSummarySource(question);
}

function getArgumentSummary(args: Record<string, unknown>): string | undefined {
  const label = labelKeys
    .map(key => args[key])
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const scalar = Object.entries(args).find(
    ([key, value]) =>
      !labelKeys.includes(key) &&
      ((typeof value === 'string' && value.trim().length > 0) ||
        (typeof value === 'number' && Number.isFinite(value)) ||
        typeof value === 'boolean')
  );
  const parts: string[] = [];
  if (label !== undefined) parts.push(capSummarySource(label));
  if (scalar !== undefined) {
    const [key, value] = scalar;
    parts.push(`${key}=${typeof value === 'string' ? capSummarySource(value) : String(value)}`);
  }
  const summary = parts.filter(part => part.length > 0).join(' · ');
  return summary === '' ? undefined : collapseWhitespace(summary);
}

/**
 * The object `getArgumentSummary` reads. An `mcp` part carries its payload in
 * `arguments`; `server_name`/`tool_name` are the envelope that names the call.
 * When `arguments` is missing or not a record, the raw input is the sheet's
 * fallback, but its envelope must not become the row summary: an incomplete
 * envelope would otherwise label the row `server_name=github` in place of the
 * tool name `mcp`.
 */
function summaryArguments(
  tool: string,
  input: Record<string, unknown>,
  args: Record<string, unknown>
): Record<string, unknown> {
  if (tool === 'mcp' && !isRecord(input['arguments'])) return {};
  return args;
}

/**
 * The name and collapsed summary `buildToolDetail` derives, shared by the full
 * detail and the cheap summary projection.
 */
function resolveNameAndSummary(
  tool: string,
  input: Record<string, unknown>,
  args: Record<string, unknown>
): ToolDetailSummary {
  const summary =
    tool === 'question'
      ? questionSummary(input)
      : getArgumentSummary(summaryArguments(tool, input, args));
  const resolved = resolveName(tool, input);
  const result: ToolDetailSummary = { name: resolved.name, nameIsLabel: resolved.isLabel };
  if (summary !== undefined) result.summary = collapseWhitespace(summary);
  return result;
}

/**
 * The name and summary alone. The transcript row renders only this pair, so it
 * must not pay for `buildToolDetail`'s field projection or the completed-output
 * JSON parse, regex scan, and pretty-print on every render and streaming tick.
 */
export function buildToolDetailSummary(part: Pick<ToolPart, 'tool' | 'state'>): ToolDetailSummary {
  const { tool, state } = part;
  return resolveNameAndSummary(tool, state.input, resolveArguments(tool, state.input));
}

function formatQuestionOption(option: unknown): string | undefined {
  if (!isRecord(option) || typeof option['label'] !== 'string') return undefined;
  const description = typeof option['description'] === 'string' ? option['description'] : '';
  return description.trim().length > 0 ? `${option['label']} — ${description}` : option['label'];
}

function formatQuestionOptions(options: unknown): string | undefined {
  if (!Array.isArray(options)) return undefined;
  const parts = options
    .map(formatQuestionOption)
    .filter((part): part is string => part !== undefined && part.length > 0);
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function buildQuestionFields(input: Record<string, unknown>): ToolDetailField[] {
  const fields: ToolDetailField[] = [];
  const questions = input['questions'];
  if (Array.isArray(questions)) {
    // The sheet renders one flat label/value list, so with two or more
    // questions an unprefixed `options` row reads as if it belonged to every
    // question. Number each question's rows so header/question/options stay
    // grouped; a single question keeps the plain, unnumbered keys.
    const numbered = questions.length > 1;
    for (let index = 0; index < questions.length; index += 1) {
      const entry: unknown = questions[index];
      if (!isRecord(entry)) continue;
      const ordinal = numbered ? ` ${index + 1}` : '';
      if (typeof entry['header'] === 'string' && entry['header'].trim().length > 0) {
        fields.push({ key: `header${ordinal}`, value: entry['header'] });
      }
      if (typeof entry['question'] === 'string' && entry['question'].trim().length > 0) {
        fields.push({ key: `question${ordinal}`, value: entry['question'] });
      }
      const options = formatQuestionOptions(entry['options']);
      if (options !== undefined) {
        fields.push({ key: `options${ordinal}`, value: options });
      }
    }
    return fields;
  }
  if (typeof input['question'] === 'string' && input['question'].trim().length > 0) {
    fields.push({ key: 'question', value: input['question'] });
  }
  const options = formatQuestionOptions(input['options']);
  if (options !== undefined) {
    fields.push({ key: 'options', value: options });
  }
  return fields;
}

const OMIT_JSON_VALUE = Symbol('omit-json-value');

class BoundedJsonWriter {
  private readonly chunks: string[] = [];
  private readonly maxLength: number;
  private length = 0;
  aborted = false;

  constructor(maxLength: number) {
    this.maxLength = maxLength;
  }

  push(text: string): void {
    if (this.aborted || text.length === 0) return;
    this.chunks.push(text);
    this.length += text.length;
    if (this.length > this.maxLength) this.aborted = true;
  }

  /** Pushes a slice of a possibly huge source string without copying past the cap. */
  pushSlice(source: string, start: number, end: number): void {
    if (this.aborted || end <= start) return;
    const budget = this.maxLength - this.length + 1;
    if (budget <= 0) {
      this.aborted = true;
      return;
    }
    const sliceEnd = Math.min(end, start + budget);
    this.chunks.push(source.slice(start, sliceEnd));
    this.length += sliceEnd - start;
    if (this.length > this.maxLength) this.aborted = true;
  }

  /** How many more characters can be written before the cap is exceeded. */
  remaining(): number {
    return this.maxLength - this.length;
  }

  finish(): string {
    const output = this.chunks.join('');
    return output.length <= this.maxLength ? output : `${output.slice(0, this.maxLength)}…`;
  }
}

function pushIndent(writer: BoundedJsonWriter, level: number): void {
  for (let index = 0; index < level; index += 1) {
    writer.push('  ');
    if (writer.aborted) return;
  }
}

/**
 * Writes one JSON string quoting the same way JSON.stringify does, including
 * control characters and lone surrogates, and stops as soon as the cap is
 * exceeded so a multi-MB scalar is not scanned or copied in full.
 */
function pushJsonString(writer: BoundedJsonWriter, input: string): void {
  writer.push('"');
  if (writer.aborted) return;
  let segmentStart = 0;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    let escape: string | undefined;
    switch (code) {
      case 0x22:
        escape = '\\"';
        break;
      case 0x5c:
        escape = '\\\\';
        break;
      case 0x08:
        escape = '\\b';
        break;
      case 0x09:
        escape = '\\t';
        break;
      case 0x0a:
        escape = '\\n';
        break;
      case 0x0c:
        escape = '\\f';
        break;
      case 0x0d:
        escape = '\\r';
        break;
      default:
        if (code < 0x20) {
          escape = `\\u${code.toString(16).padStart(4, '0')}`;
        } else if (code >= 0xd800 && code <= 0xdbff) {
          const next = index + 1 < input.length ? input.charCodeAt(index + 1) : -1;
          if (next >= 0xdc00 && next <= 0xdfff) {
            index += 1;
            if (index + 1 - segmentStart > writer.remaining()) {
              writer.pushSlice(input, segmentStart, index + 1);
              return;
            }
            continue;
          }
          escape = `\\u${code.toString(16)}`;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          escape = `\\u${code.toString(16)}`;
        }
    }
    if (escape === undefined) {
      if (index + 1 - segmentStart > writer.remaining()) {
        writer.pushSlice(input, segmentStart, index + 1);
        return;
      }
      continue;
    }
    if (index > segmentStart) {
      writer.pushSlice(input, segmentStart, index);
      if (writer.aborted) return;
    }
    writer.push(escape);
    if (writer.aborted) return;
    segmentStart = index + 1;
  }
  if (input.length > segmentStart) {
    writer.pushSlice(input, segmentStart, input.length);
    if (writer.aborted) return;
  }
  writer.push('"');
}

function unboxJsonValue(value: object): unknown {
  if (value instanceof Number) return Number(value);
  if (value instanceof String) return String(value);
  if (value instanceof Boolean) return value.valueOf();
  return value;
}

/**
 * Applies the same toJSON/unboxing/serializability rules JSON.stringify uses
 * before deciding whether a property or array element is emitted.
 */
function resolveJsonValue(value: unknown, key: string): unknown {
  let current = value;
  if (
    current !== null &&
    (typeof current === 'object' || typeof current === 'function' || typeof current === 'bigint')
  ) {
    const toJSON =
      typeof current === 'bigint'
        ? (BigInt.prototype as unknown as { toJSON?: unknown }).toJSON
        : (current as unknown as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      current = (toJSON as unknown as (this: unknown, key: string) => unknown).call(current, key);
    }
  }
  if (current !== null && typeof current === 'object') {
    const unboxed = unboxJsonValue(current);
    if (unboxed !== current) current = unboxed;
  }
  if (current === undefined || typeof current === 'function' || typeof current === 'symbol') {
    return OMIT_JSON_VALUE;
  }
  return current;
}

function writeArray(
  array: unknown[],
  level: number,
  writer: BoundedJsonWriter,
  seen: Set<object>
): void {
  const length = array.length;
  writer.push('[');
  if (writer.aborted) return;
  if (length === 0) {
    writer.push(']');
    return;
  }
  const nextLevel = level + 1;
  for (let index = 0; index < length; index += 1) {
    if (index > 0) writer.push(',');
    writer.push('\n');
    pushIndent(writer, nextLevel);
    if (writer.aborted) return;
    const resolved = resolveJsonValue(array[index], String(index));
    if (resolved === OMIT_JSON_VALUE) {
      writer.push('null');
    } else {
      writeJsonValue(resolved, nextLevel, writer, seen);
    }
    if (writer.aborted) return;
  }
  writer.push('\n');
  pushIndent(writer, level);
  writer.push(']');
}

function writeObject(
  record: Record<string, unknown>,
  level: number,
  writer: BoundedJsonWriter,
  seen: Set<object>
): void {
  writer.push('{');
  if (writer.aborted) return;
  const nextLevel = level + 1;
  let wroteProperty = false;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const resolved = resolveJsonValue(record[key], key);
    if (resolved === OMIT_JSON_VALUE) continue;
    if (wroteProperty) writer.push(',');
    writer.push('\n');
    pushIndent(writer, nextLevel);
    if (writer.aborted) return;
    pushJsonString(writer, key);
    writer.push(': ');
    if (writer.aborted) return;
    writeJsonValue(resolved, nextLevel, writer, seen);
    if (writer.aborted) return;
    wroteProperty = true;
  }
  if (writer.aborted) return;
  if (!wroteProperty) {
    writer.push('}');
    return;
  }
  writer.push('\n');
  pushIndent(writer, level);
  writer.push('}');
}

function writeJsonValue(
  value: unknown,
  level: number,
  writer: BoundedJsonWriter,
  seen: Set<object>
): void {
  if (writer.aborted) return;
  if (typeof value === 'string') {
    pushJsonString(writer, value);
    return;
  }
  if (typeof value === 'number') {
    writer.push(Number.isFinite(value) ? String(value) : 'null');
    return;
  }
  if (typeof value === 'boolean') {
    writer.push(value ? 'true' : 'false');
    return;
  }
  if (typeof value === 'bigint') {
    throw new TypeError('Do not know how to serialize a BigInt');
  }
  if (typeof value !== 'object') return;
  if (value === null) {
    writer.push('null');
    return;
  }
  const object = value;
  if (seen.has(object)) throw new TypeError('Converting circular structure to JSON');
  seen.add(object);
  try {
    if (Array.isArray(object)) {
      writeArray(object, level, writer, seen);
    } else {
      writeObject(object as Record<string, unknown>, level, writer, seen);
    }
  } finally {
    seen.delete(object);
  }
}

/**
 * The same 2-space-indented JSON `JSON.stringify(value, null, 2)` produces,
 * capped at `maxLength` with a trailing ellipsis, but traversal, string
 * escaping, and allocation stop once the cap is exceeded.
 */
function stringifyBounded(value: object, maxLength: number): string {
  const writer = new BoundedJsonWriter(maxLength);
  const resolved = resolveJsonValue(value, '');
  if (resolved === OMIT_JSON_VALUE) return '';
  writeJsonValue(resolved, 0, writer, new Set());
  return writer.finish();
}

function formatFieldValue(value: unknown, maxLength: number): string {
  if (value !== null && typeof value === 'object') {
    return stringifyBounded(value, maxLength);
  }
  return capValue(String(value), maxLength);
}

function capValue(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}…`;
}

function buildArgumentFields(args: Record<string, unknown>, maxLength: number): ToolDetailField[] {
  const keys = Object.keys(args);
  const orderedKeys = [
    ...labelKeys.filter(key => keys.includes(key)),
    ...keys.filter(key => !labelKeys.includes(key)),
  ];
  return orderedKeys.map(key => ({
    key,
    value: formatFieldValue(args[key], maxLength),
  }));
}

/**
 * Web's numeric round-trip guard: a JSON number literal that `JSON.stringify`
 * cannot reproduce exactly (a large integer, `1.0`, `-0`, an overflowing
 * exponent) must not be pretty-printed, because the round-trip would rewrite
 * it. String tokens are matched first so digits inside strings are ignored.
 */
const numberLiteralPattern = /"(?:\\.|[^"\\])*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

function hasImpreciseNumberLiteral(text: string): boolean {
  for (const token of text.matchAll(numberLiteralPattern)) {
    const numberLiteral = token[1];
    if (numberLiteral !== undefined && JSON.stringify(Number(numberLiteral)) !== numberLiteral) {
      return true;
    }
  }
  return false;
}

export function formatToolDetailOutput(text: string): { text: string; isJson: boolean } {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { text, isJson: false };
  // An oversized payload can never fit the pretty-print cap, so discard it
  // before parsing: `buildToolDetail` runs on every render of the open sheet,
  // and parsing, regex-scanning and re-stringifying a multi-MB result only to
  // throw the work away is the worst case for the most common large output.
  if (trimmed.length > MAX_JSON_OUTPUT_LENGTH) return { text, isJson: false };
  // Cache only keys that are themselves within the cap, so padded oversized
  // inputs are not retained as map keys just because their trimmed form fits.
  const cacheable = text.length <= MAX_JSON_OUTPUT_LENGTH;
  const now = Date.now();
  if (cacheable) {
    const cached = toolDetailOutputCache.get(text);
    if (cached !== undefined) {
      if (cached.expiresAt > now) {
        setBoundedCache(
          toolDetailOutputCache,
          text,
          cached,
          TOOL_DETAIL_OUTPUT_CACHE_MAX_ENTRIES,
          now
        );
        return cached.result;
      }
      toolDetailOutputCache.delete(text);
    }
  }
  let result: ToolDetailOutput;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== 'object') {
      result = { text, isJson: false };
    } else if (hasImpreciseNumberLiteral(trimmed)) {
      result = { text, isJson: false };
    } else {
      const pretty = JSON.stringify(parsed, null, 2);
      result =
        pretty === undefined || pretty.length > MAX_JSON_OUTPUT_LENGTH
          ? { text, isJson: false }
          : { text: pretty, isJson: true };
    }
  } catch {
    result = { text, isJson: false };
  }
  if (cacheable) {
    setBoundedCache(
      toolDetailOutputCache,
      text,
      { result, expiresAt: now + TOOL_DETAIL_CACHE_TTL_MS },
      TOOL_DETAIL_OUTPUT_CACHE_MAX_ENTRIES,
      now
    );
  }
  return result;
}

export function buildToolDetail(
  part: Pick<ToolPart, 'tool' | 'state'>,
  options?: { valueMaxLength?: number }
): ToolDetail {
  const { tool, state } = part;
  const input = state.input;
  const maxLength = options?.valueMaxLength ?? DEFAULT_VALUE_MAX_LENGTH;
  const output = state.status === 'completed' ? state.output : undefined;
  const error = state.status === 'error' ? state.error : undefined;
  const now = Date.now();
  const existingStateId = toolDetailStateIds.get(state);
  const cached = existingStateId === undefined ? undefined : toolDetailCache.get(existingStateId);
  if (existingStateId !== undefined && cached !== undefined) {
    if (
      cached.expiresAt > now &&
      cached.tool === tool &&
      cached.maxLength === maxLength &&
      cached.status === state.status &&
      cached.input === input &&
      cached.output === output &&
      cached.error === error
    ) {
      setBoundedCache(toolDetailCache, existingStateId, cached, TOOL_DETAIL_CACHE_MAX_ENTRIES, now);
      return cached.detail;
    }
    toolDetailCache.delete(existingStateId);
  }

  const args = resolveArguments(tool, input);
  const projectedFields =
    tool === 'question'
      ? buildQuestionFields(input).map(field => ({
          key: field.key,
          value: capValue(field.value, maxLength),
        }))
      : buildArgumentFields(args, maxLength);
  // A parameterless MCP call (`arguments: {}`) or a `question` with an empty
  // `questions` array projects to no fields at all. The raw input still names
  // the call, so fall back to it rather than opening a titled but blank sheet.
  // A blank raw value (`question: ''`) is not content either: a row with an
  // empty value reads as a blank sheet, so the fallback keeps only the rows
  // that project a value.
  const fallbackFields =
    projectedFields.length === 0
      ? buildArgumentFields(input, maxLength).filter(field => field.value.trim().length > 0)
      : [];
  const fields = fallbackFields.length > 0 ? fallbackFields : projectedFields;

  const { name, summary } = resolveNameAndSummary(tool, input, args);
  const detail: ToolDetail = {
    status: state.status,
    name,
    arguments: args,
    fields,
  };
  if (summary !== undefined) detail.summary = summary;
  if (state.status === 'completed' && state.output.trim().length > 0) {
    detail.output = formatToolDetailOutput(state.output);
  }
  if (state.status === 'error') {
    detail.error = capValue(state.error, DEFAULT_VALUE_MAX_LENGTH);
  }
  if (!exceedsCachePayloadBudget(input, output, error)) {
    let stateId = existingStateId;
    if (stateId === undefined) {
      stateId = nextToolDetailStateId;
      nextToolDetailStateId += 1;
      toolDetailStateIds.set(state, stateId);
    }
    setBoundedCache(
      toolDetailCache,
      stateId,
      {
        tool,
        maxLength,
        status: state.status,
        input,
        output,
        error,
        expiresAt: now + TOOL_DETAIL_CACHE_TTL_MS,
        detail,
      },
      TOOL_DETAIL_CACHE_MAX_ENTRIES,
      now
    );
  }
  return detail;
}

export type ToolDiagnostic = {
  severity: 1;
  message: string;
  range?: { start: { line: number; character: number } };
};

export type ToolDiagnosticOptions = {
  /** Overrides grapheme truncation, e.g. to route through a platform segmenter polyfill. */
  truncateMessage?: (message: string, maxLength: number) => string;
};

const MAX_TOOL_DIAGNOSTICS = 3;
const MAX_TOOL_DIAGNOSTIC_MESSAGE_LENGTH = 400;
const GRAPHEME_PROBE_STEP = 256;
const MAX_GRAPHEME_CLUSTER_UNITS = 64;

let graphemeSegmenter: { ctor: typeof Intl.Segmenter; instance: Intl.Segmenter } | undefined;

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (typeof Intl !== 'object' || Intl === null || typeof Intl.Segmenter !== 'function') {
    graphemeSegmenter = undefined;
    return null;
  }
  const Segmenter = Intl.Segmenter;
  if (graphemeSegmenter?.ctor === Segmenter) return graphemeSegmenter.instance;
  const instance = new Segmenter(undefined, { granularity: 'grapheme' });
  graphemeSegmenter = { ctor: Segmenter, instance };
  return instance;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The first `count` user-perceived characters of `value`, and whether more
 * characters follow, without segmenting an arbitrarily long message.
 */
function firstGraphemes(value: string, count: number): { text: string; more: boolean } {
  const segmenter = getGraphemeSegmenter();
  if (segmenter === null) {
    let text = '';
    let seen = 0;
    for (const character of value) {
      if (seen === count) return { text, more: true };
      text += character;
      seen += 1;
    }
    return { text, more: false };
  }
  const limit = Math.min(
    value.length,
    Math.max(GRAPHEME_PROBE_STEP, count * MAX_GRAPHEME_CLUSTER_UNITS)
  );
  let probe = Math.min(limit, Math.max(GRAPHEME_PROBE_STEP, count * 2));
  for (;;) {
    const truncated = probe < value.length;
    let text = '';
    let seen = 0;
    let index = 0;
    for (const { segment } of segmenter.segment(value.slice(0, probe))) {
      const next = index + segment.length;
      if (truncated && next === probe) {
        break;
      }
      index = next;
      if (seen === count) return { text, more: true };
      text += segment;
      seen += 1;
    }
    if (!truncated) return { text, more: false };
    if (probe === limit) return { text, more: true };
    probe = Math.min(limit, probe * 4);
  }
}

function truncateDiagnosticMessage(message: string, maxLength: number): string {
  if (message.length <= maxLength) {
    return message;
  }
  const head = firstGraphemes(message, maxLength);
  return head.more ? `${head.text}\u2026` : message;
}

function readRangeStart(value: unknown): { line: number; character: number } | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const line = value['line'];
  const character = value['character'];
  if (typeof line !== 'number' || typeof character !== 'number') {
    return undefined;
  }
  if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) {
    return undefined;
  }
  return { line, character };
}

function readRange(value: unknown): ToolDiagnostic['range'] {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const start = readRangeStart(value['start']);
  return start ? { start } : undefined;
}

function readDiagnosticEntry(
  entry: unknown,
  truncateMessage: (message: string, maxLength: number) => string
): ToolDiagnostic | undefined {
  if (!isPlainRecord(entry) || entry['severity'] !== 1) {
    return undefined;
  }
  const rawMessage = entry['message'];
  if (typeof rawMessage !== 'string') {
    return undefined;
  }
  const message = rawMessage.trim();
  if (message.length === 0) {
    return undefined;
  }
  const diagnostic: ToolDiagnostic = {
    severity: 1,
    message: truncateMessage(message, MAX_TOOL_DIAGNOSTIC_MESSAGE_LENGTH),
  };
  const range = readRange(entry['range']);
  if (range) {
    diagnostic.range = range;
  }
  return diagnostic;
}

/**
 * Pure projection of the file diagnostics attached to Edit and Write tool
 * metadata. Accepts only plain records, looks the path up by own property
 * exact-first then slash-normalized, keeps up to three severity-1 errors, and
 * truncates long messages on a grapheme boundary.
 */
export function readToolDiagnostics(
  value: unknown,
  filePath: string | undefined,
  options?: ToolDiagnosticOptions
): ToolDiagnostic[] {
  if (!isPlainRecord(value) || !filePath) {
    return [];
  }
  const normalizedPath = filePath.replaceAll('\\', '/');
  const direct = Object.hasOwn(value, filePath) ? value[filePath] : undefined;
  const fallback = Object.hasOwn(value, normalizedPath) ? value[normalizedPath] : undefined;
  const entries = direct ?? fallback;
  if (!Array.isArray(entries)) {
    return [];
  }

  const truncateMessage = options?.truncateMessage ?? truncateDiagnosticMessage;
  const diagnostics: ToolDiagnostic[] = [];
  for (const entry of entries) {
    if (diagnostics.length >= MAX_TOOL_DIAGNOSTICS) {
      break;
    }
    const diagnostic = readDiagnosticEntry(entry, truncateMessage);
    if (diagnostic) {
      diagnostics.push(diagnostic);
    }
  }
  return diagnostics;
}

function readFilediffFile(metadata: { filediff?: unknown } | undefined): string | undefined {
  const filediff = metadata?.filediff;
  if (!isPlainRecord(filediff)) {
    return undefined;
  }
  const file = filediff['file'];
  return typeof file === 'string' && file.trim().length > 0 ? file : undefined;
}

function isUsableFilePath(path: unknown): path is string {
  return typeof path === 'string' && path.trim().length > 0 && cloudAgentFileLabel(path) !== '.';
}

/**
 * Resolve an Edit/Write card's target file: a usable `filediff.file` takes
 * precedence over `input.filePath`, with the raw `filediff.file` as fallback.
 */
export function resolveFileToolPath(
  metadata: { filediff?: unknown } | undefined,
  inputFilePath: unknown
): string | undefined {
  const filediffFile = readFilediffFile(metadata);
  return (
    [filediffFile, inputFilePath].find((path): path is string => isUsableFilePath(path)) ??
    filediffFile
  );
}

function readMetadataRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainRecord(value) ? value : undefined;
}

/**
 * The raw state metadata an Edit or Write card may read: pending parts ignore
 * metadata, so a stale parse result never surfaces before the tool runs.
 */
export function toolStateMetadata(state: { status: string; metadata?: unknown }): unknown {
  return state.status === 'pending' ? undefined : state.metadata;
}

/**
 * Project the file diagnostics from an Edit or Write tool part. Pending parts
 * ignore state metadata, and the target path follows `resolveFileToolPath`.
 */
export function readToolPartDiagnostics(
  part: Pick<ToolPart, 'state'>,
  options?: ToolDiagnosticOptions
): ToolDiagnostic[] {
  const { state } = part;
  const metadata = readMetadataRecord(toolStateMetadata(state));
  const inputFilePath = isPlainRecord(state.input) ? state.input['filePath'] : undefined;
  const filePath = resolveFileToolPath(metadata, inputFilePath);
  return readToolDiagnostics(metadata?.['diagnostics'], filePath, options);
}
