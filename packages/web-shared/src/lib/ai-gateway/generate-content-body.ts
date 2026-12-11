import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';

/**
 * Fields whose value is caller data rather than API structure, such as function arguments and
 * schemas, or a gateway field shared with the other APIs, such as `provider`, so their keys are
 * left as they are. Matched after the field name is normalized.
 */
const OPAQUE_FIELDS: ReadonlySet<string> = new Set([
  'provider',
  'providerOptions',
  'plugins',
  'args',
  'response',
  'parameters',
  'parametersJsonSchema',
  'responseSchema',
  'responseJsonSchema',
  'labels',
]);

/** Repeated fields that Google's JSON parsing also accepts as a single value. */
const REPEATED_FIELDS: ReadonlySet<string> = new Set([
  'contents',
  'parts',
  'tools',
  'functionDeclarations',
  'safetySettings',
]);

function toCamelCase(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

function normalizeValue(value: unknown, onChange?: () => void): unknown {
  if (Array.isArray(value)) return value.map(item => normalizeValue(item, onChange));
  if (!isRecord(value)) return value;
  const normalized: Record<string, unknown> = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = toCamelCase(rawKey);
    if (key !== rawKey) onChange?.();
    let fieldValue = OPAQUE_FIELDS.has(key) ? rawValue : normalizeValue(rawValue, onChange);
    if (REPEATED_FIELDS.has(key) && isRecord(fieldValue)) {
      fieldValue = [fieldValue];
      onChange?.();
    }
    // Google rejects a request naming a field in both spellings, so either one may win here.
    normalized[key] = fieldValue;
  }
  return normalized;
}

/**
 * The canonical form of a Gemini `generateContent` body. Google parses request JSON as protocol
 * buffer JSON, which also accepts `snake_case` field names and a single value for a repeated field.
 * Every reader of the request (the guardrail scan, usage accounting, model-specific fixes) reads the
 * `lowerCamelCase` names, so the body is rewritten to them once, and the upstream receives exactly
 * what was scanned. `onChange` is called whenever a field name or a repeated value is rewritten.
 */
export function normalizeGenerateContentBody(body: unknown, onChange?: () => void): unknown {
  return normalizeValue(body, onChange);
}

function isRecordList(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every(isRecord);
}

function isPart(part: Record<string, unknown>): boolean {
  const { functionCall, functionResponse } = part;
  if (functionCall !== undefined && !isRecord(functionCall)) return false;
  if (functionResponse === undefined) return true;
  return (
    isRecord(functionResponse) &&
    (functionResponse.parts === undefined ||
      (isRecordList(functionResponse.parts) && functionResponse.parts.every(isPart)))
  );
}

function isContent(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.parts === undefined || (isRecordList(value.parts) && value.parts.every(isPart)))
  );
}

/**
 * Whether a normalized body has the structure every reader of the request relies on: lists of
 * objects where Gemini declares them. Field values inside those objects are not checked.
 */
export function isValidGenerateContentBody(body: Record<string, unknown>): boolean {
  const { contents, systemInstruction, tools, generationConfig } = body;
  if (!Array.isArray(contents) || !contents.every(isContent)) return false;
  if (systemInstruction !== undefined && !isContent(systemInstruction)) return false;
  if (tools !== undefined) {
    if (!isRecordList(tools)) return false;
    if (
      !tools.every(
        tool => tool.functionDeclarations === undefined || isRecordList(tool.functionDeclarations)
      )
    ) {
      return false;
    }
  }
  if (generationConfig !== undefined) {
    if (!isRecord(generationConfig)) return false;
    const { thinkingConfig } = generationConfig;
    if (thinkingConfig !== undefined && !isRecord(thinkingConfig)) return false;
  }
  return true;
}
