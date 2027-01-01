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

const redactJsonArray = (container: unknown[], stack: JsonContainer[], depth: number): boolean => {
  let changed = false;

  for (let index = 0; index < container.length; index += 1) {
    const entry = container[index];

    if (isJsonContainer(entry)) {
      stack.push(entry);
    } else if (isJsonString(entry)) {
      const redacted = redactEmbeddedStringValue(entry, depth);

      if (redacted !== undefined) {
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
      const redacted = redactEmbeddedStringValue(entry, depth);

      if (redacted !== undefined) {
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

const redactJsonBody = (text: string, depth: number): RedactedBody | undefined => {
  try {
    // JSON.parse only yields JSON primitives, arrays, and plain objects, so no
    // Schema pass is needed. A stack overflow during stringify falls back to
    // The unstructured pass instead of failing the tool call.
    const raw: unknown = JSON.parse(text);

    if (!isJsonContainer(raw)) {
      return undefined;
    }

    const changed = redactJsonContainer(raw, depth);

    return { changed, text: JSON.stringify(raw, null, 2) };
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

/** Nested structured content is followed this deep before a suspect value is masked whole. */
const MAX_EMBEDDED_BODY_DEPTH = 4;

/** Characters and prefixes that can carry nested structured content. */
const EMBEDDED_STRUCTURE_PATTERN = /[{}[\]?&=%]|content-disposition:/iu;

const decodeFormComponent = (text: string): string => {
  if (!text.includes('%') && !text.includes('+')) {
    return text;
  }

  try {
    return decodeURIComponent(text.replaceAll('+', ' '));
  } catch {
    return text;
  }
};

const decodeEmbeddedText = (text: string): string | undefined => {
  if (!text.includes('%')) {
    return undefined;
  }

  try {
    return decodeURIComponent(text.replaceAll('+', ' '));
  } catch {
    return undefined;
  }
};

/**
 * Redacts a string value that may itself carry a structured body or URL. Plain
 * strings exit through cheap character checks so JSON leaves do not pay for a
 * parse or allocation unless they can actually contain another structured value.
 */
const redactStructuredStringCandidate = (candidate: string, depth: number): string | undefined => {
  let current = candidate;

  if (current.includes('?') || current.includes('#') || current.includes('://')) {
    const url = redactSensitiveUrl(current);

    if (url !== current) {
      if (url === BODY_MASK) {
        return BODY_MASK;
      }

      current = url;
    }
  }

  const body = redactBodyTextAt(current, depth + 1);

  if (body?.changed === true) {
    return body.text;
  }

  return current !== candidate ? current : undefined;
};

const redactEmbeddedStringValue = (value: string, depth: number): string | undefined => {
  if (containsPrivateKeyMaterial(value)) {
    return BODY_MASK;
  }

  if (depth >= MAX_EMBEDDED_BODY_DEPTH) {
    return EMBEDDED_STRUCTURE_PATTERN.test(value) ? BODY_MASK : undefined;
  }

  if (
    value.includes('{') ||
    value.includes('[') ||
    value.includes('=') ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes('%') ||
    value.includes('content-disposition:')
  ) {
    const raw = redactStructuredStringCandidate(value, depth);

    if (raw !== undefined) {
      return raw;
    }
  }

  let decoded = value;

  for (let pass = 0; pass < MAX_EMBEDDED_BODY_DEPTH; pass += 1) {
    const next = decodeEmbeddedText(decoded);

    if (next === undefined || next === decoded) {
      break;
    }

    decoded = next;

    if (decoded.includes('{') || decoded.includes('[') || decoded.includes('=')) {
      if (redactStructuredStringCandidate(decoded, depth) !== undefined) {
        return BODY_MASK;
      }
    }

    if (
      containsPrivateKeyMaterial(decoded) ||
      ((decoded.includes('?') || decoded.includes('#') || decoded.includes('://')) &&
        redactSensitiveUrl(decoded) !== decoded)
    ) {
      return BODY_MASK;
    }
  }

  return undefined;
};

const redactJsonContainerEnd = (text: string, start: number): number => {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const character = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }

      continue;
    }

    if (character === '"') {
      inString = true;
    } else if (character === '{') {
      stack.push('}');
    } else if (character === '[') {
      stack.push(']');
    } else if (character === '}' || character === ']') {
      if (stack.pop() !== character) {
        return -1;
      }

      if (stack.length === 0) {
        return index + 1;
      }
    }
  }

  return -1;
};

const redactWrappedJson = (jsonText: string, depth: number): string | undefined => {
  const trimmed = jsonText.trimStart();

  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return undefined;
  }

  const json = redactJsonBody(jsonText, depth);

  if (json?.changed === true) {
    return json.text;
  }

  return undefined;
};

const XSSI_PREFIX_PATTERN =
  /^(?:\)\]\}',?\s*|for\s*\(\s*;\s*;\s*\)\s*;\s*|while\s*\(\s*1\s*\)\s*;\s*)/u;

const JSONP_PREFIX_PATTERN = /^([\w$.]+\s*\(\s*)(?=[{[])/u;
const JSONP_SUFFIX_PATTERN = /\)\s*;?\s*$/u;
const SSE_DATA_LINE_PATTERN = /^data:(.*)$/u;

const redactEventStream = (text: string, depth: number): string | undefined => {
  const separator = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(separator);
  const output: string[] = [];
  let changed = false;
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    const first = SSE_DATA_LINE_PATTERN.exec(line);

    if (first === null) {
      output.push(line);
      index += 1;
      continue;
    }

    const dataLines: string[] = [];
    let end = index;

    while (end < lines.length) {
      const dataMatch = SSE_DATA_LINE_PATTERN.exec(lines[end] ?? '');

      if (dataMatch === null) {
        break;
      }

      const dataLine = dataMatch[1] ?? '';

      dataLines.push(dataLine.startsWith(' ') ? dataLine.slice(1) : dataLine);
      end += 1;
    }

    const joined = dataLines.join('\n');
    const redacted = redactWrappedJson(joined, depth);

    if (redacted === undefined) {
      output.push(...lines.slice(index, end));
    } else {
      changed = true;

      for (const redactedLine of redacted.split(/\r?\n/u)) {
        output.push(`data: ${redactedLine}`);
      }
    }

    index = end;
  }

  return changed ? output.join(separator) : undefined;
};

const redactJavaScriptAssignments = (text: string, depth: number): string | undefined => {
  const parts: string[] = [];
  let copied = 0;
  let changed = false;
  const pattern = /(?:^|[;\n])\s*(?:(?:var|let|const)\s+)?(?:[\w$]+\.)*[\w$]+\s*=\s*(?=[{[])/gmu;

  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const start = match.index + match[0].length;
    const end = redactJsonContainerEnd(text, start);

    if (end === -1) {
      continue;
    }

    const redacted = redactWrappedJson(text.slice(start, end), depth);

    if (redacted !== undefined) {
      parts.push(text.slice(copied, start), redacted);
      copied = end;
      changed = true;
    }

    pattern.lastIndex = end;
  }

  return changed ? `${parts.join('')}${text.slice(copied)}` : undefined;
};

const redactWrappedBody = (text: string, depth: number): RedactedBody | undefined => {
  const trimmed = text.trimStart();
  const leading = text.slice(0, text.length - trimmed.length);
  const xssi = XSSI_PREFIX_PATTERN.exec(trimmed);

  if (xssi !== null) {
    const rest = trimmed.slice(xssi[0].length);
    const redacted = redactWrappedJson(rest, depth);

    if (redacted !== undefined) {
      return { changed: true, text: `${leading}${xssi[0]}${redacted}` };
    }

    const masked = redactJsonText(text);
    const textWithUnstructured = masked === undefined ? text : masked.text;

    if (masked !== undefined) {
      return {
        changed: true,
        text: redactUnstructuredBody(textWithUnstructured)?.text ?? textWithUnstructured,
      };
    }
  }

  if (/^data:/mu.test(text)) {
    const redacted = redactEventStream(text, depth);

    if (redacted !== undefined) {
      return returnWrappedRedaction(redacted);
    }
  }

  const jsonp = JSONP_PREFIX_PATTERN.exec(trimmed);

  if (jsonp !== null) {
    const suffix = JSONP_SUFFIX_PATTERN.exec(trimmed);

    if (suffix !== null) {
      const jsonSegment = trimmed.slice(jsonp[0].length, suffix.index);
      const redacted = redactWrappedJson(jsonSegment, depth);

      if (redacted !== undefined) {
        return {
          changed: true,
          text: `${leading}${jsonp[0]}${redacted}${trimmed.slice(suffix.index)}`,
        };
      }
    }
  }

  if (text.includes('=') && (text.includes('{') || text.includes('['))) {
    const redacted = redactJavaScriptAssignments(text, depth);

    if (redacted !== undefined) {
      return returnWrappedRedaction(redacted);
    }

    for (const pattern of [/"[^"\r\n]*"\s*:/u, /"[^"\r\n]*"\s*=/u]) {
      if (pattern.test(text)) {
        const masked = redactJsonText(text);

        if (masked !== undefined) {
          return returnWrappedRedaction(masked.text);
        }
      }
    }
  }

  if (
    trimmed.includes('"') &&
    trimmed.includes(':') &&
    (SSE_DATA_LINE_PATTERN.test(trimmed) ||
      JSONP_PREFIX_PATTERN.test(trimmed) ||
      XSSI_PREFIX_PATTERN.test(trimmed))
  ) {
    const masked = redactJsonText(text);

    if (masked !== undefined) {
      return returnWrappedRedaction(masked.text);
    }
  }

  return undefined;
};

const returnWrappedRedaction = (redacted: string): RedactedBody => ({
  changed: true,
  text: redactUnstructuredBody(redacted)?.text ?? redacted,
});

const redactBodyTextAt = (text: string, depth: number): RedactedBody | undefined => {
  const trimmed = text.trimStart();

  if (/^--[^\r\n]+\r?$/mu.test(text) && /^content-disposition:/imu.test(text)) {
    const multipart = redactMultipartBody(text, depth);

    if (multipart !== undefined) {
      return { changed: true, text: redactUnstructuredBody(multipart)?.text ?? multipart };
    }

    return redactUnstructuredBody(text);
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const json = redactJsonBody(text, depth);

    if (json !== undefined) {
      return json;
    }

    const masked = redactJsonText(text);

    if (masked !== undefined) {
      return { changed: true, text: redactUnstructuredBody(masked.text)?.text ?? masked.text };
    }
  } else {
    const wrapped = redactWrappedBody(text, depth);

    if (wrapped !== undefined) {
      return wrapped;
    }

    if (trimmed.includes('=')) {
      const form = redactFormBody(text, depth);

      if (form !== undefined) {
        // The pair pass leaves a segment without a separator alone, so the block
        // Pass still runs over its output.
        return { changed: true, text: redactUnstructuredBody(form)?.text ?? form };
      }
    }
  }

  // A body with no structured shape, such as a plain text or key-file download,
  // Still gets the block replacement.
  return redactUnstructuredBody(text);
};

const redactBodyText = (text: string): RedactedBody | undefined => redactBodyTextAt(text, 0);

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

/**
 * Replaces urlencoded and multipart form field values whose name matches a
 * listed fragment. Multipart detection is anchored to a real delimiter line;
 * anything else is treated as urlencoded and redacted pair by pair, so a
 * stray non-pair segment never disables the pass.
 */
const redactFormBody = (text: string, depth: number): string | undefined => {
  // A line of `--<boundary>` delimiters plus a part header marks a multipart
  // Body; text whose lines merely start with `--` stays urlencoded and still
  // Gets the pair pass.
  if (/^--[^\r\n]+\r?$/m.test(text) && /^content-disposition:/im.test(text)) {
    return redactMultipartBody(text, depth);
  }

  const pairs = text.split('&');
  let changed = false;
  const masked: string[] = [];

  for (const pair of pairs) {
    const separator = pair.indexOf('=');

    if (separator <= 0) {
      masked.push(pair);
      continue;
    }

    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    const decodedName = decodeFormComponent(name);
    const nameSensitive =
      matchesAnyFragment(name, REPLACED_BODY_KEY_FRAGMENTS) ||
      matchesAnyFragment(decodedName, REPLACED_BODY_KEY_FRAGMENTS);

    if (nameSensitive) {
      changed = true;
      masked.push(`${name}=${BODY_MASK}`);
      continue;
    }

    const redactedValue = redactEmbeddedStringValue(value, depth);

    if (redactedValue === undefined) {
      masked.push(pair);
      continue;
    }

    changed = true;
    masked.push(`${name}=${redactedValue}`);
  }

  return changed ? masked.join('&') : undefined;
};

/** A part header line: every `form-data` disposition starts a part, named or not. */
const MULTIPART_PART_PATTERN = /^content-disposition:.*\bform-data\b/iu;

/** The `name` parameter, quoted or as a bare token, so a file part without one is still a part. */
const MULTIPART_FIELD_NAME_PATTERN = /;\s*name="?([^";\r\n]*)"?/iu;

const redactMultipartBody = (text: string, depth: number): string | undefined => {
  const separator = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(separator);

  // The first `--<token>` line defines the boundary; later lines match it,
  // Optionally followed by the closing `--`, so values that merely begin with
  // `--` are not mistaken for delimiters.
  const boundaryToken = lines.find(line => /^--[^\r\n]*\r?$/u.test(line)) ?? '';
  const isDelimiter = (line: string): boolean =>
    boundaryToken !== '' && (line === boundaryToken || line.startsWith(`${boundaryToken}--`));

  let changed = false;
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    const isPart = MULTIPART_PART_PATTERN.test(line);

    let nextIndex = index + 1;

    if (isPart) {
      const rawName = MULTIPART_FIELD_NAME_PATTERN.exec(line)?.[1] ?? '';
      const name = decodeFormComponent(rawName);

      // Skip the part's header lines to the blank separator, then the value
      // Region up to the next delimiter line, keeping the delimiter. The header
      // Scan stops at a delimiter too, so a part without a separator line cannot
      // Consume the next part's header.
      let valueIndex = index + 1;

      while (
        valueIndex < lines.length &&
        lines[valueIndex] !== '' &&
        !isDelimiter(lines[valueIndex] ?? '')
      ) {
        valueIndex += 1;
      }

      const hasSeparator = lines[valueIndex] === '';

      if (hasSeparator) {
        valueIndex += 1;
      }

      let endIndex = valueIndex;

      while (endIndex < lines.length && !isDelimiter(lines[endIndex] ?? '')) {
        endIndex += 1;
      }

      const hasValue = hasSeparator && endIndex > valueIndex;
      const valueText = lines.slice(valueIndex, endIndex).join(separator);

      if (
        hasValue &&
        (matchesAnyFragment(name, REPLACED_BODY_KEY_FRAGMENTS) ||
          redactEmbeddedStringValue(valueText, depth) !== undefined)
      ) {
        lines.splice(valueIndex, endIndex - valueIndex, BODY_MASK);
        changed = true;
        nextIndex = valueIndex + 1;
      } else {
        nextIndex = valueIndex;
      }
    }

    index = nextIndex;
  }

  return changed ? lines.join(separator) : undefined;
};
