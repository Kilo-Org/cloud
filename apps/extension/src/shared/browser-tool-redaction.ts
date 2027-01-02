/**
 * Value redaction for browser network tool output, shared by both renderers.
 */
/* eslint-disable max-lines -- header, JSON, form, and base64 replacement stay in one module so every renderer shares one rule set */

/** Values of headers whose name matches one of these fragments are replaced. */
const REPLACED_HEADER_NAME_FRAGMENTS = [
  'authorization',
  'cookie',
  'token',
  'api-key',
  'apikey',
  'secret',
  'session',
  'signature',
  'csrf',
  'xsrf',
] as const;

/** Values of JSON or form keys matching one of these fragments are replaced. */
const REPLACED_BODY_KEY_FRAGMENTS = [
  'password',
  'passwd',
  'secret',
  'token',
  'api-key',
  'apikey',
  'api_key',
  'authorization',
  'credential',
  'session',
  'csrf',
  'xsrf',
  'private_key',
  'privatekey',
  'private-key',
] as const;

const BODY_MASK = '[REDACTED]';

/**
 * A PEM label line. RFC 7468 labels are uppercase, so the match stays
 * case-sensitive. The optional words before `PRIVATE KEY` cover the typed
 * labels (`RSA`, `EC`, `OPENSSH`, `ENCRYPTED`) and the `PGP PRIVATE KEY BLOCK`
 * form, while `PUBLIC KEY` and certificate labels stay unmatched.
 */
const PRIVATE_KEY_MATERIAL_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/u;

const matchesAnyFragment = (name: string, fragments: readonly string[]): boolean => {
  const folded = name.toLowerCase();

  return fragments.some(fragment => folded.includes(fragment));
};

/**
 * A private-key block: the BEGIN label line through the matching END line, or
 * through the end of the text when the block is truncated, so text around the
 * block survives the replacement. `BLOCK` covers the PGP armor label.
 */
const PRIVATE_KEY_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu;

/**
 * Whether the text carries PEM private-key material, whatever the name of the
 * field around it. A value that arrived percent-encoded is tested decoded too,
 * so an urlencoded form stays covered; a malformed escape matches nothing.
 */
const containsPrivateKeyMaterial = (text: string): boolean => {
  if (PRIVATE_KEY_MATERIAL_PATTERN.test(text)) {
    return true;
  }

  if (!text.includes('%') && !text.includes('+')) {
    return false;
  }

  try {
    return PRIVATE_KEY_MATERIAL_PATTERN.test(decodeURIComponent(text.replaceAll('+', ' ')));
  } catch {
    return false;
  }
};

/**
 * Replaces each PEM private-key block in text that has no structured body
 * shape, keeping the text around it, or `undefined` when nothing matched.
 */
const redactUnstructuredBody = (text: string): RedactedBody | undefined => {
  const masked = text.replaceAll(PRIVATE_KEY_BLOCK_PATTERN, BODY_MASK);

  return masked === text ? undefined : { changed: true, text: masked };
};

/**
 * Returns a shallow copy of the headers record with the value of every header
 * whose name matches a listed fragment replaced by `"[REDACTED]"`.
 */
export const redactSensitiveHeaders = (
  headers: Readonly<Record<string, string>> | undefined
): Record<string, string> | undefined => {
  if (headers === undefined) {
    return undefined;
  }

  const result: Record<string, string> = {};

  for (const [name, value] of Object.entries(headers)) {
    result[name] = matchesAnyFragment(name, REPLACED_HEADER_NAME_FRAGMENTS) ? BODY_MASK : value;
  }

  return result;
};

/** Parameters that carry a credential under a name the fragments below do not cover: an OAuth code, a signed URL. */
const REPLACED_URL_PARAMETER_NAMES: ReadonlySet<string> = new Set([
  'auth',
  'code',
  'jwt',
  'key',
  'pwd',
  'sig',
]);

const isSensitiveUrlParameter = (rawName: string): boolean => {
  let name = rawName;

  try {
    name = decodeURIComponent(rawName);
  } catch {
    // A malformed escape is matched as it is spelled.
  }

  return (
    REPLACED_URL_PARAMETER_NAMES.has(name.toLowerCase()) ||
    matchesAnyFragment(name, REPLACED_BODY_KEY_FRAGMENTS) ||
    matchesAnyFragment(name, REPLACED_HEADER_NAME_FRAGMENTS)
  );
};

/** URLs carried inside URL parameters are followed this deep; past it a value that may hold another is replaced. */
const MAX_NESTED_URL_DEPTH = 4;

/** Decodes like a browser reads a query: a malformed escape stays as it is and hides none of the valid ones. */
const decodeUrlText = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    // Every character a URL is split at, and every sensitive name, is ASCII.
    return text.replaceAll(/%([0-7][\da-f])/giu, (_escape: string, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    );
  }
};

/** A parameter's value can be a URL of its own, spelled plainly or percent-encoded, so values are read the same way. */
const redactUrlAt = (url: string, depth: number): string => {
  if (depth > MAX_NESTED_URL_DEPTH) {
    return /[?%@]/u.test(url) ? BODY_MASK : url;
  }

  const redacted = url
    .replaceAll(/:\/\/[^/?#\s]*@/gu, `://${BODY_MASK}@`)
    .replaceAll(/([?&#])([^=&#?]+)=[^&#]*/gu, (match: string, separator: string, name: string) => {
      const start = `${separator}${name}=`;
      const value = match.slice(start.length);

      return `${start}${isSensitiveUrlParameter(name) ? BODY_MASK : redactUrlAt(value, depth + 1)}`;
    })
    .replaceAll(/;([^=&#?;/]+)=([^&#?;/]*)/gu, (match: string, name: string) =>
      isSensitiveUrlParameter(name) ? `;${name}=${BODY_MASK}` : match
    );

  if (depth === 0 || !redacted.includes('%')) {
    return redacted;
  }

  const decoded = decodeUrlText(redacted);

  // Encoding the replaced text again would hide the mask, so an encoded value goes whole.
  return decoded === redacted || redactUrlAt(decoded, depth + 1) === decoded ? redacted : BODY_MASK;
};

/**
 * Replaces the credentials a URL carries: its userinfo, and the value of every
 * query, fragment or path parameter with a sensitive name, also in a URL one of
 * its parameters holds. The rest of the URL keeps its exact spelling.
 */
export const redactSensitiveUrl = (url: string): string => redactUrlAt(url, 0);

/** A JSON container produced by `JSON.parse`. */
type JsonContainer = unknown[] | Record<string, unknown>;

const isJsonContainer = (value: unknown): value is JsonContainer =>
  value !== null && (Array.isArray(value) || value instanceof Object);

/** A parsed JSON string leaf, as opposed to a number, boolean, null, array, or object. */
const isJsonString = (value: unknown): value is string =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the walk branches on the leaf kind; a schema or wrapper per value would allocate for every string in the body
  typeof value === 'string';

/** A redacted rendering plus whether the walk replaced any value. */
interface RedactedBody {
  readonly changed: boolean;
  readonly complete?: boolean;
  readonly text: string;
}

/**
 * Assigns an own data property even for `"__proto__"`, which a plain assignment
 * would route through `Object.prototype.__proto__` and turn into a prototype
 * mutation instead of replacing the parsed key.
 */
const setJsonProperty = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
};

/** Nested body payloads are followed this deep; past it a structured value is masked. */
const MAX_NESTED_BODY_DEPTH = 4;

const stripLeadingBom = (text: string): string =>
  text.startsWith('\uFEFF') ? text.slice(1) : text;

const mayCarryNestedCredentials = (text: string): boolean =>
  PRIVATE_KEY_MATERIAL_PATTERN.test(text) ||
  /^\s*[[{"]/u.test(text) ||
  text.includes('%') ||
  text.includes('=') ||
  text.includes('?') ||
  text.includes('&') ||
  text.includes('://');

/** Decodes a form value like a browser reads it: `+` is a space and a malformed escape hides none of the valid ones. */
const decodeFormValue = (text: string): string => {
  if (!text.includes('%') && !text.includes('+')) {
    return text;
  }

  return decodeUrlText(text.replaceAll('+', ' '));
};

const mayCarryPrefixedJson = (text: string): boolean =>
  text.includes('(') || /^\s*(?:\)\]\}|throw\b)/iu.test(text);

const mayBeJsAssignedJson = (text: string): boolean =>
  /=[ \t]*[{[]/u.test(text) || /export[ \t]+default[ \t]*[{[]/u.test(text);

const redactRemainingStringPasses = (value: string, depth: number): string => {
  let current = value;
  const embedded = redactEmbeddedValue(current, depth);

  if (embedded !== current) {
    current = embedded;
  }

  if (current.includes('%') || current.includes('+')) {
    const decoded = decodeFormValue(current);

    if (decoded !== current) {
      const decodedRedacted = redactStringValue(decoded, depth + 1);

      if (decodedRedacted !== decoded) {
        return BODY_MASK;
      }
    }
  }

  return current;
};

/**
 * Redacts structured payloads hidden in a string value. Ordinary strings pass
 * through unchanged, and an encoded value that needs a change is masked whole
 * so re-encoding cannot hide `[REDACTED]`.
 */
const redactStringValue = (value: string, depth: number): string => {
  if (depth > MAX_NESTED_BODY_DEPTH) {
    return mayCarryNestedCredentials(value) ? BODY_MASK : value;
  }

  if (containsPrivateKeyMaterial(value)) {
    return BODY_MASK;
  }

  let current = value;
  const trimmed = current.trimStart();

  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    const nested = redactNestedJsonPayload(current, depth);

    if (nested?.changed === true) {
      current = nested.text;

      if (nested.complete) {
        return current;
      }
    }
  }

  if (mayCarryPrefixedJson(current)) {
    const prefixed = redactPrefixedJsonBody(current, depth);

    if (prefixed?.changed === true) {
      current = prefixed.text;

      if (prefixed.complete !== false) {
        return current;
      }
    }
  }

  if (mayBeJsAssignedJson(current)) {
    const assigned = redactJsAssignedJson(current, depth);

    if (assigned?.changed === true) {
      current = assigned.text;

      if (assigned.complete !== false) {
        return current;
      }
    }
  }

  if (/(?:^|[\r\n])data:/u.test(current)) {
    const sse = redactSseBody(current, depth + 1);

    if (sse?.changed === true) {
      return sse.text;
    }
  }

  return redactRemainingStringPasses(current, depth);
};

const redactEmbeddedValue = (value: string, depth: number): string => {
  let current = value;

  if (
    current.includes('://') ||
    current.includes('?') ||
    current.includes('#') ||
    current.includes(';')
  ) {
    const url = redactUrlAt(current, 0);

    if (url !== current) {
      current = url;
    }
  }

  if (current.includes('=')) {
    const form = redactFormBody(current, depth);

    if (form !== undefined && form !== current) {
      current = form;
    }
  }

  return current;
};

interface NestedJsonRedaction {
  readonly changed: boolean;
  readonly complete: boolean;
  readonly text: string;
}

const redactNestedJsonPayload = (text: string, depth: number): NestedJsonRedaction | undefined => {
  const trimmed = text.trimStart();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const raw: unknown = JSON.parse(stripLeadingBom(text));

      if (!isJsonContainer(raw)) {
        return undefined;
      }

      const changed = redactJsonContainer(raw, depth);

      return changed
        ? {
            changed: true,
            complete: true,
            text: `${text.startsWith('\uFEFF') ? '\uFEFF' : ''}${JSON.stringify(raw)}`,
          }
        : { changed: false, complete: true, text };
    } catch {
      const masked = redactJsonText(text);

      if (masked === undefined) {
        return undefined;
      }

      return {
        changed: true,
        complete: false,
        text: redactUnstructuredBody(masked.text)?.text ?? masked.text,
      };
    }
  }

  if (trimmed.startsWith('"')) {
    try {
      const raw: unknown = JSON.parse(stripLeadingBom(text));

      if (!isJsonString(raw)) {
        return undefined;
      }

      const redacted = redactStringValue(raw, depth + 1);

      return redacted === raw
        ? { changed: false, complete: true, text }
        : {
            changed: true,
            complete: true,
            text: `${text.startsWith('\uFEFF') ? '\uFEFF' : ''}${JSON.stringify(redacted)}`,
          };
    } catch {
      return undefined;
    }
  }

  return undefined;
};

const redactJsonArray = (container: unknown[], stack: JsonContainer[], depth: number): boolean => {
  let changed = false;

  for (let index = 0; index < container.length; index += 1) {
    const entry = container[index];

    if (isJsonContainer(entry)) {
      stack.push(entry);
    } else if (isJsonString(entry)) {
      const redacted = redactStringValue(entry, depth + 1);

      if (redacted !== entry) {
        container[index] = redacted;
        changed = true;
      }
    }
  }

  return changed;
};

const redactJsonObject = (
  container: Record<string, unknown>,
  stack: JsonContainer[],
  depth: number
): boolean => {
  let changed = false;

  for (const key of Object.keys(container)) {
    const entry = container[key];

    if (matchesAnyFragment(key, REPLACED_BODY_KEY_FRAGMENTS)) {
      setJsonProperty(container, key, BODY_MASK);
      changed = true;
    } else if (isJsonContainer(entry)) {
      stack.push(entry);
    } else if (isJsonString(entry)) {
      const redacted = redactStringValue(entry, depth + 1);

      if (redacted !== entry) {
        setJsonProperty(container, key, redacted);
        changed = true;
      }
    }
  }

  return changed;
};

/**
 * Redacts a freshly parsed JSON container in place with an iterative stack, so
 * each visited container is enumerated once and nested payloads cannot exhaust
 * the call stack. Subtrees under sensitive keys are replaced without descent.
 */
const redactJsonContainer = (root: JsonContainer, depth: number): boolean => {
  let changed = false;
  const stack: JsonContainer[] = [root];

  while (stack.length > 0) {
    const container = stack.pop();

    if (container !== undefined) {
      changed =
        (Array.isArray(container)
          ? redactJsonArray(container, stack, depth)
          : redactJsonObject(container, stack, depth)) || changed;
    }
  }

  return changed;
};

const redactJsonBody = (text: string): RedactedBody | undefined => {
  try {
    // JSON.parse only yields JSON primitives, arrays, and plain objects, so no
    // Schema pass is needed. A stack overflow during stringify falls back to
    // The unstructured pass instead of failing the tool call.
    const raw: unknown = JSON.parse(stripLeadingBom(text));

    if (!isJsonContainer(raw)) {
      return undefined;
    }

    const changed = redactJsonContainer(raw, 0);

    return {
      changed,
      text: `${text.startsWith('\uFEFF') ? '\uFEFF' : ''}${JSON.stringify(raw, null, 2)}`,
    };
  } catch {
    return undefined;
  }
};

/**
 * The spelling of a JSON key once `passes` layers of escapes are gone, so an
 * escaped letter does not hide a sensitive name. It only has to match a name:
 * a malformed escape stands for its own character and hides none of the others.
 */
const jsonKeyText = (raw: string, passes: number): string => {
  let text = raw;

  for (let pass = 0; pass < passes && text.includes('\\'); pass += 1) {
    text = text.replaceAll(
      /\\(?:u([\da-fA-F]{4})|(.))/gsu,
      (_escape: string, code: string | undefined, character: string | undefined) =>
        code === undefined ? (character ?? '') : String.fromCodePoint(Number.parseInt(code, 16))
    );
  }

  return text;
};

/** The index of the first non-space at or after `start`. Any white space counts: this text is not valid JSON anyway. */
const skipSpace = (text: string, start: number): number => {
  let index = start;

  while (/\s/u.test(text[index] ?? '')) {
    index += 1;
  }

  return index;
};

const backslashesBefore = (text: string, index: number): number => {
  let start = index;

  while (text[start - 1] === '\\') {
    start -= 1;
  }

  return index - start;
};

/** More layers than the backslashes of the longest string can spell: each layer doubles them. */
const MAX_QUOTE_LAYERS = 32;

/**
 * How many layers of escapes a quote behind this many backslashes sits under:
 * 0 for a plain quote, 1 for `\"`, 2 for `\\\"`. A layer writes each backslash
 * twice and adds one before the quote, so an even count is backslashes the
 * text itself holds.
 */
const quoteLayer = (backslashes: number): number => {
  let layer = 0;
  let left = backslashes;

  while (left % 2 === 1) {
    left = (left - 1) / 2;
    layer += 1;
  }

  return layer;
};

/**
 * The end of a string whose opening quote is at `opening`. In text that was
 * escaped once more, both its quotes carry backslashes. The closing one sits
 * under as many layers as the opening one, with any backslashes the string ends
 * with in front, or under fewer when it closes a string around this one.
 */
const jsonStringEnd = (text: string, opening: number): number => {
  const layer = quoteLayer(backslashesBefore(text, opening));

  for (
    let quote = text.indexOf('"', opening + 1);
    quote !== -1;
    quote = text.indexOf('"', quote + 1)
  ) {
    const backslashes = backslashesBefore(text, quote);

    if (quoteLayer(backslashes) === layer || backslashes < 2 ** layer - 1) {
      return quote + 1;
    }
  }

  return text.length;
};

/**
 * Where the JSON value at `start` ends. A container is not walked: it ends with
 * the text, so nothing in it survives. So does a bare value that runs into a
 * key: that key's own value would otherwise be printed.
 */
const jsonValueEnd = (text: string, start: number): number => {
  let index = start;

  while (text[index] === '\\') {
    index += 1;
  }

  const first = text[index];

  if (first === '{' || first === '[') {
    return text.length;
  }

  if (first === '"') {
    return jsonStringEnd(text, index);
  }

  index = start;

  // A backslash hides the character after it, so an escaped delimiter does not end the value.
  while (index < text.length && !/[,}\]\s]/u.test(text[index] ?? '')) {
    const next = text[index] === '\\' ? index + 1 : index;

    if (text[next] === '"' && text[skipSpace(text, jsonStringEnd(text, next))] === ':') {
      return text.length;
    }

    index = next + 1;
  }

  return index;
};

/**
 * Replaces the values of sensitive keys in text that looks like JSON but could
 * not be walked: a body nested past the walk, a truncated one, or one record
 * per line. A key is the text between two neighbouring quotes that a colon
 * follows, so a stray quote cannot hide the next key. A quote behind a backslash
 * can end a key too, because the text can be JSON that was escaped once more,
 * but a quote under more layers of escapes than the one that ends the key is
 * part of the key. The scan reads each character a fixed number of times.
 */
const redactJsonText = (text: string): RedactedBody | undefined => {
  const parts: string[] = [];
  let copied = 0;
  /** Where a key starts that a quote of each layer ends: after the last quote under that many layers or fewer. */
  const keyStarts = Array.from({ length: MAX_QUOTE_LAYERS }, () => 0);
  let quote = text.indexOf('"');

  while (quote !== -1) {
    const layer = quoteLayer(backslashesBefore(text, quote));
    const colon = skipSpace(text, quote + 1);
    let next = quote + 1;

    if (
      text[colon] === ':' &&
      matchesAnyFragment(
        // The backslashes of the closing quote itself are no part of the key.
        jsonKeyText(text.slice(keyStarts[layer] ?? 0, quote - (2 ** layer - 1)), layer + 1),
        REPLACED_BODY_KEY_FRAGMENTS
      )
    ) {
      const start = skipSpace(text, colon + 1);

      parts.push(text.slice(copied, start), `"${BODY_MASK}"`);
      copied = jsonValueEnd(text, start);
      next = copied;
      keyStarts.fill(next);
    } else {
      keyStarts.fill(next, layer);
    }

    quote = text.indexOf('"', next);
  }

  return parts.length === 0
    ? undefined
    : { changed: true, text: `${parts.join('')}${text.slice(copied)}` };
};

const redactJsonPayload = (text: string, depth: number): RedactedBody | undefined => {
  const trimmed = text.trimStart();

  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return undefined;
  }

  try {
    const raw: unknown = JSON.parse(stripLeadingBom(text));

    if (!isJsonContainer(raw)) {
      return undefined;
    }

    const changed = redactJsonContainer(raw, depth);

    return changed
      ? {
          changed: true,
          complete: true,
          text: `${text.startsWith('\uFEFF') ? '\uFEFF' : ''}${JSON.stringify(raw, null, 2)}`,
        }
      : undefined;
  } catch {
    const masked = redactJsonText(text);

    if (masked === undefined) {
      const unstructured = redactUnstructuredBody(text);
      return unstructured === undefined ? undefined : { ...unstructured, complete: false };
    }

    return {
      changed: true,
      complete: false,
      text: redactUnstructuredBody(masked.text)?.text ?? masked.text,
    };
  }
};

const redactWrappedPayload = (
  text: string,
  [payloadStart, payloadEnd]: readonly [number, number],
  depth: number
): RedactedBody | undefined => {
  const raw = text.slice(payloadStart, payloadEnd);
  const trimmedStart = raw.trimStart();
  const leading = raw.length - trimmedStart.length;
  const payload = trimmedStart.trimEnd();

  if (!payload.startsWith('{') && !payload.startsWith('[')) {
    return undefined;
  }

  const innerStart = payloadStart + leading;
  const innerEnd = innerStart + payload.length;
  const redacted = redactJsonPayload(payload, depth);

  if (redacted?.changed !== true) {
    return undefined;
  }

  return {
    changed: true,
    complete: redacted.complete !== false,
    text: text.slice(0, innerStart) + redacted.text + text.slice(innerEnd),
  };
};

const XSSI_JSON_PREFIX_PATTERN =
  /^(?:\)\]\}',?|while\s*\(\s*(?:1|true)\s*\)\s*;?|for\s*\(\s*;\s*;\s*\)\s*;?|throw\s+1\s*;?)\s*/iu;

const JSONP_CALL_PREFIX_PATTERN = /^(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/u;

const redactPrefixedJsonBody = (text: string, depth: number): RedactedBody | undefined => {
  const trimmed = text.trimStart();
  const offset = text.length - trimmed.length;
  const xssi = XSSI_JSON_PREFIX_PATTERN.exec(trimmed);

  if (xssi !== null) {
    return redactWrappedPayload(text, [offset + xssi[0].length, text.length], depth);
  }

  const call = JSONP_CALL_PREFIX_PATTERN.exec(trimmed);

  if (call !== null) {
    const openIndex = call[0].length - 1;
    const payloadStart = openIndex + 1;
    const firstPayloadCharacter = skipSpace(trimmed, payloadStart);
    const containerEnd =
      trimmed[firstPayloadCharacter] === '{' || trimmed[firstPayloadCharacter] === '['
        ? findJsonContainerEnd(trimmed, firstPayloadCharacter)
        : -1;
    const closeIndex =
      containerEnd === -1 ? trimmed.lastIndexOf(')') : skipSpace(trimmed, containerEnd);

    if (closeIndex > openIndex && trimmed[closeIndex] === ')') {
      const wrapped = redactWrappedPayload(
        text,
        [offset + payloadStart, offset + closeIndex],
        depth
      );

      if (wrapped === undefined) {
        return undefined;
      }

      return /^\s*;?\s*$/u.test(trimmed.slice(closeIndex + 1))
        ? wrapped
        : { ...wrapped, complete: false };
    }
  }

  return undefined;
};

interface TextLine {
  ending: string;
  line: string;
}

const splitTextLines = (text: string): TextLine[] => {
  const lines: TextLine[] = [];
  let start = 0;
  let index = 0;

  while (index < text.length) {
    const character = text[index];

    if (character === '\n') {
      const hasCarriageReturn = index > start && text[index - 1] === '\r';

      lines.push({
        ending: hasCarriageReturn ? '\r\n' : '\n',
        line: text.slice(start, hasCarriageReturn ? index - 1 : index),
      });
      start = index + 1;
    } else if (character === '\r' && text[index + 1] !== '\n') {
      lines.push({ ending: '\r', line: text.slice(start, index) });
      start = index + 1;
    }

    index += 1;
  }

  if (start < text.length) {
    lines.push({ ending: '', line: text.slice(start) });
  }

  return lines;
};

const SSE_DATA_LINE_PATTERN = /^(data:)( ?)(.*)$/u;

const redactSseData = (payload: string, depth: number): string => {
  const trimmed = payload.trimStart();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const redacted = redactJsonPayload(payload, depth);

    if (redacted?.changed !== true) {
      return redactRemainingStringPasses(payload, depth);
    }

    return redacted.complete === false
      ? redactRemainingStringPasses(redacted.text, depth)
      : redacted.text;
  }

  return redactStringValue(payload, depth + 1);
};

interface SseGroupEntry {
  readonly lineIndex: number;
  readonly match: RegExpExecArray;
}

const collectSseGroup = (
  lines: readonly TextLine[],
  start: number
): { readonly group: SseGroupEntry[]; readonly nextIndex: number } | undefined => {
  const firstMatch = SSE_DATA_LINE_PATTERN.exec(lines[start]?.line ?? '');

  if (firstMatch === null) {
    return undefined;
  }

  const group: SseGroupEntry[] = [];
  let index = start;

  while (index < lines.length) {
    const match = SSE_DATA_LINE_PATTERN.exec(lines[index]?.line ?? '');

    if (match === null) {
      break;
    }

    group.push({ lineIndex: index, match });
    index += 1;
  }

  return { group, nextIndex: index };
};

interface SseGroupRedaction {
  readonly group: readonly SseGroupEntry[];
  readonly redacted: string;
}

const appendSseRedaction = (
  output: TextLine[],
  lines: readonly TextLine[],
  { group, redacted }: SseGroupRedaction
): void => {
  const [firstEntry] = group;
  const lastEntry = group.at(-1);

  if (firstEntry === undefined || lastEntry === undefined) {
    return;
  }

  const groupStart = firstEntry.lineIndex;
  const replacementLines = redacted.split('\n');

  if (replacementLines.length === group.length) {
    for (let entryIndex = 0; entryIndex < group.length; entryIndex += 1) {
      const entry = group[entryIndex];
      const line = entry === undefined ? undefined : lines[entry.lineIndex];

      if (entry !== undefined && line !== undefined) {
        const dataPrefix = `${entry.match[1] ?? 'data:'}${entry.match[2] ?? ''}`;

        output.push({
          ending: line.ending,
          line: `${dataPrefix}${replacementLines[entryIndex] ?? ''}`,
        });
      }
    }

    return;
  }

  const prefix = `${firstEntry.match[1] ?? 'data:'}${firstEntry.match[2] ?? ''}`;
  const firstEnding = lines[groupStart]?.ending ?? '\n';
  const separatorEnding = firstEnding === '' ? '\n' : firstEnding;
  const lastEnding = lines[lastEntry.lineIndex]?.ending ?? '';

  for (let outputIndex = 0; outputIndex < replacementLines.length; outputIndex += 1) {
    output.push({
      ending: outputIndex === replacementLines.length - 1 ? lastEnding : separatorEnding,
      line: `${prefix}${replacementLines[outputIndex] ?? ''}`,
    });
  }
};

const appendUnchangedSseGroup = (
  output: TextLine[],
  lines: readonly TextLine[],
  group: readonly SseGroupEntry[]
): void => {
  for (const entry of group) {
    const line = lines[entry.lineIndex];

    if (line !== undefined) {
      output.push(line);
    }
  }
};

const redactSseBody = (text: string, depth: number): RedactedBody | undefined => {
  const lines = splitTextLines(text);
  const output: TextLine[] = [];
  let changed = false;
  let index = 0;

  while (index < lines.length) {
    const collected = collectSseGroup(lines, index);

    if (collected === undefined) {
      const line = lines[index];

      if (line !== undefined) {
        const redactedLine = redactStringValue(line.line, depth);
        const lineChanged = redactedLine !== line.line;

        output.push(lineChanged ? { ending: line.ending, line: redactedLine } : line);
        changed ||= lineChanged;
      }

      index += 1;
    } else {
      const joined = collected.group.map(entry => entry.match[3] ?? '').join('\n');
      const redacted = redactSseData(joined, depth);

      if (redacted === joined) {
        appendUnchangedSseGroup(output, lines, collected.group);
      } else {
        changed = true;
        appendSseRedaction(output, lines, { group: collected.group, redacted });
      }

      index = collected.nextIndex;
    }
  }

  return changed
    ? { changed: true, text: output.map(line => `${line.line}${line.ending}`).join('') }
    : undefined;
};

const JS_ASSIGNMENT_PREFIX_PATTERN =
  /(?:export[ \t]+default|(?:(?:var|let|const)[ \t]+)?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*[ \t]*=)[ \t]*(?=[{[])/y;

const findJsonContainerEnd = (text: string, start: number): number => {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const character = text[index] ?? '';

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
    } else if (character === '"') {
      inString = true;
    } else if (character === '{' || character === '[') {
      depth += 1;
    } else if (character === '}' || character === ']') {
      depth -= 1;

      if (depth === 0) {
        return index + 1;
      }
    }
  }

  return -1;
};

interface JsAssignmentMatch {
  readonly accepted: boolean;
  readonly changedText: string | undefined;
  readonly complete: boolean;
  readonly valueEnd: number;
  readonly valueStart: number;
}

const matchJsAssignment = (
  text: string,
  start: number,
  depth: number
): JsAssignmentMatch | undefined => {
  JS_ASSIGNMENT_PREFIX_PATTERN.lastIndex = start;
  const match = JS_ASSIGNMENT_PREFIX_PATTERN.exec(text);

  if (match === null) {
    return undefined;
  }

  const valueStart = JS_ASSIGNMENT_PREFIX_PATTERN.lastIndex;
  const foundEnd = findJsonContainerEnd(text, valueStart);
  const isTruncated = foundEnd === -1;
  const valueEnd = isTruncated ? text.length : foundEnd;
  let suffixIndex = valueEnd;

  while (suffixIndex < text.length && (text[suffixIndex] === ' ' || text[suffixIndex] === '\t')) {
    suffixIndex += 1;
  }

  const nextCharacter = text[suffixIndex];
  const isDeclaration =
    /^(?:var|let|const|export)\b/u.test(match[0].trimStart()) || match[0].includes('.');
  const accepted =
    isTruncated ||
    nextCharacter === ';' ||
    nextCharacter === '\n' ||
    nextCharacter === '\r' ||
    (suffixIndex >= text.length && isDeclaration);

  if (!accepted) {
    return { accepted: false, changedText: undefined, complete: true, valueEnd, valueStart };
  }

  const redacted = redactJsonPayload(text.slice(valueStart, valueEnd), depth);

  return {
    accepted: true,
    changedText: redacted?.changed === true ? redacted.text : undefined,
    complete: redacted?.complete !== false,
    valueEnd,
    valueStart,
  };
};

const redactJsAssignedJson = (text: string, depth: number): RedactedBody | undefined => {
  const parts: string[] = [];
  let copied = 0;
  let changed = false;
  let complete = true;
  let hasAssignment = false;
  let unmatchedContent = false;
  let boundary = 0;

  while (boundary < text.length) {
    let start = boundary;

    while (start < text.length && /\s/u.test(text[start] ?? '')) {
      start += 1;
    }

    if (start >= text.length) {
      break;
    }

    let nextBoundary = start;
    const assignment = matchJsAssignment(text, start, depth);

    if (assignment !== undefined) {
      nextBoundary = assignment.valueEnd;

      if (assignment.accepted) {
        hasAssignment = true;

        if (assignment.changedText !== undefined) {
          parts.push(text.slice(copied, assignment.valueStart), assignment.changedText);
          copied = assignment.valueEnd;
          changed = true;
          complete &&= assignment.complete;
        }
      }
    }

    let position = nextBoundary;

    while (
      position < text.length &&
      text[position] !== ';' &&
      text[position] !== '\n' &&
      text[position] !== '\r'
    ) {
      position += 1;
    }

    if (assignment === undefined || !assignment.accepted) {
      const statement = text.slice(start, position);
      let redactedStatement = statement;

      if (statement.includes('=')) {
        redactedStatement = redactFormBody(statement, depth) ?? statement;
      } else if (
        statement.includes('://') ||
        statement.includes('?') ||
        statement.includes('#') ||
        statement.includes(';')
      ) {
        redactedStatement = redactUrlAt(statement, 0);
      }

      if (redactedStatement !== statement) {
        parts.push(text.slice(copied, start), redactedStatement);
        copied = position;
        changed = true;
      } else if (statement.trim() !== '') {
        unmatchedContent = true;
      }
    }

    boundary = position + (position < text.length ? 1 : 0);
  }

  if (!changed || !hasAssignment) {
    return undefined;
  }

  const trailing = text.slice(copied).replaceAll(/[\s;]/gu, '');

  if (trailing !== '') {
    unmatchedContent = true;
  }

  parts.push(text.slice(copied));

  return { changed: true, complete: complete && !unmatchedContent, text: parts.join('') };
};

const redactBodyText = (text: string): RedactedBody | undefined => {
  const trimmed = text.trimStart();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const json = redactJsonBody(text);

    if (json !== undefined) {
      return json.changed ? json : undefined;
    }

    const masked = redactJsonText(text);

    if (masked !== undefined) {
      return { changed: true, text: redactUnstructuredBody(masked.text)?.text ?? masked.text };
    }

    return redactUnstructuredBody(text);
  }

  if (isMultipartBody(text)) {
    const form = redactFormBody(text, 0);

    if (form !== undefined) {
      return { changed: true, text: redactUnstructuredBody(form)?.text ?? form };
    }
  }

  const prefixed = redactPrefixedJsonBody(text, 0);

  if (prefixed !== undefined) {
    if (prefixed.complete !== false) {
      return prefixed;
    }

    const completed = redactRemainingStringPasses(prefixed.text, 0);

    return {
      changed: true,
      text: redactUnstructuredBody(completed)?.text ?? completed,
    };
  }

  if (/(?:^|[\r\n])data:/u.test(text)) {
    const sse = redactSseBody(text, 0);

    if (sse !== undefined) {
      return { changed: true, text: redactUnstructuredBody(sse.text)?.text ?? sse.text };
    }
  }

  const assigned = redactJsAssignedJson(text, 0);

  if (assigned !== undefined) {
    const completed =
      assigned.complete === false ? redactRemainingStringPasses(assigned.text, 0) : assigned.text;

    return { changed: true, text: redactUnstructuredBody(completed)?.text ?? completed };
  }

  if (trimmed.includes('=')) {
    const form = redactFormBody(text, 0);

    if (form !== undefined) {
      // The pair pass leaves a segment without a separator alone, so the block
      // Pass still runs over its output.
      return { changed: true, text: redactUnstructuredBody(form)?.text ?? form };
    }
  }

  // A body with no structured shape, such as a plain text or key-file download,
  // Still gets the block replacement.
  return redactUnstructuredBody(text);
};

/**
 * Returns the body text with the value of every field whose key matches a
 * listed fragment replaced, or `undefined` when the text is not structured.
 */
export const redactSensitiveBody = (text: string): string | undefined => redactBodyText(text)?.text;

const decodeBase64Text = (payload: string): string | undefined => {
  try {
    // The atob helper strips ASCII whitespace itself, so wrapped payloads need no normalization.
    const bytes = Uint8Array.from(atob(payload), character => character.codePointAt(0) ?? 0);

    // Fatal decoding rejects binary payloads instead of returning replacement glyphs.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

/**
 * Longest base64 payload decoded for replacement, several times the rendered
 * body cap, so a page-controlled binary payload is never materialized again
 * just to be truncated afterwards.
 */
const MAX_BASE64_PAYLOAD_LENGTH = 100_000;

/**
 * Returns the decoded text of a base64 payload whose structured form has a
 * value replaced, or `undefined` when the payload is oversized, binary, not
 * base64, or has nothing to replace, so callers keep the original rendering.
 */
export const redactSensitiveBase64Body = (payload: string): string | undefined => {
  if (payload === '' || payload.length > MAX_BASE64_PAYLOAD_LENGTH) {
    return undefined;
  }

  const decoded = decodeBase64Text(payload);
  const redacted = decoded === undefined ? undefined : redactBodyText(decoded);

  return redacted !== undefined && redacted.changed ? redacted.text : undefined;
};

/**
 * Response body text for a CDP body, with the shared replacement applied. A
 * base64 body keeps a marker; a decoded body states that it was decoded. One
 * too long to decode is left out, because nothing checked it for credentials.
 */
export const renderResponseBody = (body: string, base64Encoded: boolean | undefined): string => {
  if (base64Encoded !== true) {
    return redactSensitiveBody(body) ?? body;
  }

  if (body.length > MAX_BASE64_PAYLOAD_LENGTH) {
    return `(base64) [${String(body.length)} characters left out: too long to check for credentials]`;
  }

  const decoded = redactSensitiveBase64Body(body);

  return decoded === undefined ? `(base64) ${body}` : `(base64, decoded) ${decoded}`;
};

/** A line of `--<boundary>` delimiters plus a part header marks a multipart body. */
const isMultipartBody = (text: string): boolean =>
  /^--[^\r\n]+\r?$/m.test(text) && /^content-disposition:/im.test(text);

/**
 * Replaces urlencoded and multipart form field values whose name matches a
 * listed fragment. Multipart detection is anchored to a real delimiter line;
 * anything else is treated as urlencoded and redacted pair by pair, so a
 * stray non-pair segment never disables the pass.
 */
const redactFormBody = (text: string, depth = 0): string | undefined => {
  // A line of `--<boundary>` delimiters plus a part header marks a multipart
  // Body; text whose lines merely start with `--` stays urlencoded and still
  // Gets the pair pass.
  if (isMultipartBody(text)) {
    return redactMultipartBody(text, depth);
  }

  const pairs = text.split('&');
  const result: string[] = [];
  let changed = false;

  for (const pair of pairs) {
    const separator = pair.indexOf('=');

    if (separator <= 0) {
      result.push(pair);
    } else {
      const name = pair.slice(0, separator);
      const rawValue = pair.slice(separator + 1);
      const nameNeedsRedaction =
        matchesAnyFragment(name, REPLACED_BODY_KEY_FRAGMENTS) ||
        matchesAnyFragment(decodeUrlText(name), REPLACED_BODY_KEY_FRAGMENTS);

      if (nameNeedsRedaction) {
        result.push(`${name}=${BODY_MASK}`);
        changed = true;
      } else {
        const redactedValue = redactStringValue(rawValue, depth + 1);

        if (redactedValue === rawValue) {
          result.push(pair);
        } else {
          result.push(`${name}=${redactedValue}`);
          changed = true;
        }
      }
    }
  }

  return changed ? result.join('&') : undefined;
};

/** A part header line: every `form-data` disposition starts a part, named or not. */
const MULTIPART_PART_PATTERN = /^content-disposition:.*\bform-data\b/iu;

/** The `name` parameter, quoted or as a bare token, so a file part without one is still a part. */
const MULTIPART_FIELD_NAME_PATTERN = /;\s*name="?([^";\r\n]*)"?/iu;

const redactMultipartBody = (text: string, depth = 0): string | undefined => {
  const entries = splitTextLines(text);

  // The first `--<token>` line defines the boundary; later lines match it,
  // Optionally followed by the closing `--`, so values that merely begin with
  // `--` are not mistaken for delimiters.
  const boundaryToken = entries.find(entry => /^--[^\r\n]*\r?$/u.test(entry.line))?.line ?? '';
  const isDelimiter = (line: string): boolean =>
    boundaryToken !== '' && (line === boundaryToken || line.startsWith(`${boundaryToken}--`));

  let changed = false;
  let index = 0;

  while (index < entries.length) {
    const line = entries[index]?.line ?? '';
    const isPart = MULTIPART_PART_PATTERN.test(line);

    let nextIndex = index + 1;

    if (isPart) {
      const name = MULTIPART_FIELD_NAME_PATTERN.exec(line)?.[1] ?? '';

      // Skip the part's header lines to the blank separator, then the value
      // Region up to the next delimiter line, keeping the delimiter. The header
      // Scan stops at a delimiter too, so a part without a separator line cannot
      // Consume the next part's header.
      let valueIndex = index + 1;

      while (
        valueIndex < entries.length &&
        entries[valueIndex]?.line !== '' &&
        !isDelimiter(entries[valueIndex]?.line ?? '')
      ) {
        valueIndex += 1;
      }

      const hasSeparator = entries[valueIndex]?.line === '';

      if (hasSeparator) {
        valueIndex += 1;
      }

      let endIndex = valueIndex;

      while (endIndex < entries.length && !isDelimiter(entries[endIndex]?.line ?? '')) {
        endIndex += 1;
      }

      const hasValue = hasSeparator && endIndex > valueIndex;

      if (hasValue) {
        const bodyEntries = entries.slice(valueIndex, endIndex);
        const partText = bodyEntries
          .map((entry, entryIndex) =>
            entryIndex === bodyEntries.length - 1 ? entry.line : `${entry.line}${entry.ending}`
          )
          .join('');
        const isSensitiveName =
          matchesAnyFragment(name, REPLACED_BODY_KEY_FRAGMENTS) ||
          matchesAnyFragment(decodeUrlText(name), REPLACED_BODY_KEY_FRAGMENTS);
        const replacement =
          isSensitiveName || containsPrivateKeyMaterial(partText)
            ? BODY_MASK
            : redactStringValue(partText, depth + 1);

        if (replacement === partText) {
          nextIndex = endIndex;
        } else {
          const replacementLines = replacement.split(/\r\n|\n|\r/u);
          const lastEnding = bodyEntries.at(-1)?.ending ?? '';

          const replacementEntries: TextLine[] = replacementLines.map((lineText, lineIndex) => ({
            ending:
              lineIndex === replacementLines.length - 1
                ? lastEnding
                : (bodyEntries[lineIndex]?.ending ?? (lastEnding === '' ? '\n' : lastEnding)),
            line: lineText,
          }));

          entries.splice(valueIndex, endIndex - valueIndex, ...replacementEntries);
          changed = true;
          nextIndex = valueIndex + replacementEntries.length;
        }
      } else {
        nextIndex = valueIndex;
      }
    }

    index = nextIndex;
  }

  return changed ? entries.map(entry => `${entry.line}${entry.ending}`).join('') : undefined;
};
