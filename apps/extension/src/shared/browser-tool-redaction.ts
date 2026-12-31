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

/** Decodes percent escapes leniently: malformed escapes stay as they are and hide none of the valid ones. */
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

/**
 * Whether the text carries PEM private-key material, whatever the name of the
 * field around it. A value that arrived percent-encoded is tested decoded too,
 * so an urlencoded form stays covered; valid escapes are still read when a
 * malformed one stays behind.
 */
const containsPrivateKeyMaterial = (text: string): boolean => {
  if (PRIVATE_KEY_MATERIAL_PATTERN.test(text)) {
    return true;
  }

  if (!text.includes('%') && !text.includes('+')) {
    return false;
  }

  return PRIVATE_KEY_MATERIAL_PATTERN.test(decodeUrlText(text.replaceAll('+', ' ')));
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

const redactJsonArray = (container: unknown[], stack: JsonContainer[]): boolean => {
  let changed = false;

  for (let index = 0; index < container.length; index += 1) {
    const entry = container[index];

    if (isJsonContainer(entry)) {
      stack.push(entry);
    } else if (isJsonString(entry) && containsPrivateKeyMaterial(entry)) {
      container[index] = BODY_MASK;
      changed = true;
    }
  }

  return changed;
};

const redactJsonObject = (container: Record<string, unknown>, stack: JsonContainer[]): boolean => {
  let changed = false;

  for (const key of Object.keys(container)) {
    const entry = container[key];

    if (matchesAnyFragment(key, REPLACED_BODY_KEY_FRAGMENTS)) {
      setJsonProperty(container, key, BODY_MASK);
      changed = true;
    } else if (isJsonContainer(entry)) {
      stack.push(entry);
    } else if (isJsonString(entry) && containsPrivateKeyMaterial(entry)) {
      setJsonProperty(container, key, BODY_MASK);
      changed = true;
    }
  }

  return changed;
};

/**
 * Redacts a freshly parsed JSON container in place with an iterative stack, so
 * each visited container is enumerated once and nested payloads cannot exhaust
 * the call stack. Subtrees under sensitive keys are replaced without descent.
 */
const redactJsonContainer = (root: JsonContainer): boolean => {
  let changed = false;
  const stack: JsonContainer[] = [root];

  while (stack.length > 0) {
    const container = stack.pop();

    if (container !== undefined) {
      changed =
        (Array.isArray(container)
          ? redactJsonArray(container, stack)
          : redactJsonObject(container, stack)) || changed;
    }
  }

  return changed;
};

const redactJsonBody = (text: string): RedactedBody | undefined => {
  try {
    // JSON.parse only yields JSON primitives, arrays, and plain objects, so no
    // Schema pass is needed. A stack overflow during stringify falls back to
    // The unstructured pass instead of failing the tool call.
    const raw: unknown = JSON.parse(text);

    if (!isJsonContainer(raw)) {
      return undefined;
    }

    const changed = redactJsonContainer(raw);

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

const endsJsonStringAt = (text: string, index: number, layer: number): boolean => {
  if (text[index] !== '"') {
    return false;
  }

  const backslashes = backslashesBefore(text, index);

  return quoteLayer(backslashes) === layer || backslashes < 2 ** layer - 1;
};

/**
 * Replaces string values carrying PEM private-key material in text that looks
 * like JSON but could not be walked, such as a truncated body. The content is
 * decoded with the same escape layers the key scan reads, so escaped or
 * percent-encoded material under a neutral key is still found.
 */
const redactJsonPrivateKeyValues = (text: string): RedactedBody | undefined => {
  const parts: string[] = [];
  let copied = 0;
  let quote = text.indexOf('"');

  while (quote !== -1) {
    const layer = quoteLayer(backslashesBefore(text, quote));
    let previous = quote - backslashesBefore(text, quote) - 1;

    while (previous >= 0 && /\s/u.test(text[previous] ?? '')) {
      previous -= 1;
    }

    const previousChar = previous >= 0 ? (text[previous] ?? '') : '';

    let nextSearch = quote + 1;

    if (
      previousChar === ':' ||
      previousChar === ',' ||
      previousChar === '[' ||
      previousChar === '{'
    ) {
      const end = jsonStringEnd(text, quote);
      const after = skipSpace(text, end);

      if (text[after] !== ':') {
        const closed = end > quote && endsJsonStringAt(text, end - 1, layer);
        const contentEnd = Math.max(quote + 1, end - (closed ? 1 : 0) - (2 ** layer - 1));
        const rawContent = text.slice(quote + 1, contentEnd);

        if (containsPrivateKeyMaterial(jsonKeyText(rawContent, layer + 1))) {
          parts.push(text.slice(copied, quote + 1), BODY_MASK);
          copied = contentEnd;
          nextSearch = Math.max(end, quote + 1);
        } else if (rawContent.trim() === ':') {
          // A key ending in a delimiter leaves its closing quote behind the
          // delimiter; the value's opening quote follows this separator.
          nextSearch = quote + 1;
        } else {
          nextSearch = Math.max(end, quote + 1);
        }
      }
    }

    quote = text.indexOf('"', nextSearch);
  }

  return parts.length === 0
    ? undefined
    : { changed: true, text: `${parts.join('')}${text.slice(copied)}` };
};

const redactBodyText = (text: string): RedactedBody | undefined => {
  const trimmed = text.trimStart();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const json = redactJsonBody(text);

    if (json !== undefined) {
      return json;
    }

    const masked = redactJsonText(text);
    const withKeys = redactJsonPrivateKeyValues(masked?.text ?? text);
    const combined = withKeys?.text ?? masked?.text ?? text;

    if (combined !== text) {
      return { changed: true, text: redactUnstructuredBody(combined)?.text ?? combined };
    }
  } else if (trimmed.includes('=')) {
    const form = redactFormBody(text);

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

/** Characters of `browser_network_request` `response-body` output. */
export const MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH = 20_000;

const RESPONSE_BODY_TRUNCATION_MARKER = '... (body truncated)';

/** How far past the output cap to look for a private-key label split by the cutoff. */
const PEM_LABEL_LOOKAHEAD_LENGTH = 1024;

/**
 * Longest base64 payload decoded for replacement, several times the rendered
 * body cap, so a page-controlled binary payload is never materialized again
 * just to be truncated afterwards.
 */
const MAX_BASE64_PAYLOAD_LENGTH = 100_000;

const PRIVATE_KEY_LABEL_PATTERN = new RegExp(
  `${PRIVATE_KEY_MATERIAL_PATTERN.source}(?: BLOCK)?-----`,
  'gu'
);

interface MappedText {
  readonly text: string;
  readonly starts: readonly number[];
  readonly ends: readonly number[];
}

/**
 * Decodes percent, plus, and JSON escapes one layer at a time while keeping,
 * for every decoded character, the range of input characters it came from.
 */
const decodeEscapedTextOnce = (input: string): MappedText => {
  const characters: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];

  const push = (value: string, start: number, end: number): void => {
    for (const character of value) {
      characters.push(character);
      starts.push(start);
      ends.push(end);
    }
  };

  let index = 0;

  while (index < input.length) {
    const character = input[index] ?? '';
    const percent = input.slice(index + 1, index + 3);

    if (character === '%' && /^[\da-f]{2}$/iu.test(percent)) {
      push(String.fromCodePoint(Number.parseInt(percent, 16)), index, index + 3);
      index += 3;
    } else if (character === '+') {
      push(' ', index, index + 1);
      index += 1;
    } else if (character === '\\' && index + 1 < input.length) {
      const escaped = input[index + 1] ?? '';
      const unicode = input.slice(index + 2, index + 6);

      if (escaped === 'u' && /^[\da-f]{4}$/iu.test(unicode)) {
        push(String.fromCodePoint(Number.parseInt(unicode, 16)), index, index + 6);
        index += 6;
      } else {
        push(escaped, index, index + 2);
        index += 2;
      }
    } else {
      push(character, index, index + 1);
      index += 1;
    }
  }

  return { ends, starts, text: characters.join('') };
};

/** Maps a decoded layer's character ranges back through the previous layer. */
const remapMappedText = (
  decoded: MappedText,
  previous: MappedText,
  fallbackEnd: number
): MappedText => ({
  ends: decoded.ends.map(end => previous.ends[end - 1] ?? fallbackEnd),
  starts: decoded.starts.map(start => previous.starts[start] ?? 0),
  text: decoded.text,
});

/** Finds where a raw or escaped private-key label starts before the cutoff and ends past it. */
const findStraddlingPrivateKeyStart = (prefix: string, lookahead: string): number | undefined => {
  const combined = prefix + lookahead;
  let mapped: MappedText = {
    ends: Array.from({ length: combined.length }, (_entry, index) => index + 1),
    starts: Array.from({ length: combined.length }, (_entry, index) => index),
    text: combined,
  };

  for (let pass = 0; pass <= MAX_QUOTE_LAYERS; pass += 1) {
    if (!mapped.text.includes('%') && !mapped.text.includes('+') && !mapped.text.includes('\\')) {
      break;
    }

    const decoded = decodeEscapedTextOnce(mapped.text);

    if (decoded.text === mapped.text) {
      break;
    }

    mapped = remapMappedText(decoded, mapped, combined.length);
  }

  for (const match of mapped.text.matchAll(PRIVATE_KEY_LABEL_PATTERN)) {
    const startIndex = match.index;
    const endIndex = startIndex + match[0].length - 1;
    const start = mapped.starts[startIndex] ?? 0;
    const end = mapped.ends[endIndex] ?? combined.length;

    if (start < prefix.length && end > prefix.length) {
      return start;
    }
  }

  // Decoding can rename surrounding characters without moving a raw label.
  for (const match of combined.matchAll(PRIVATE_KEY_LABEL_PATTERN)) {
    if (match.index < prefix.length && match.index + match[0].length > prefix.length) {
      return match.index;
    }
  }

  return undefined;
};

/**
 * Masks a private-key block whose BEGIN label starts inside the retained prefix
 * but ends beyond it, so a cutoff in the middle of the label cannot leave the
 * label's leading fragment behind. Raw, percent-encoded, and JSON-escaped
 * labels are all checked.
 */
const maskStraddlingPrivateKeyLabel = (prefix: string, lookahead: string): string => {
  if (lookahead === '') {
    return prefix;
  }

  const start = findStraddlingPrivateKeyStart(prefix, lookahead);

  return start === undefined ? prefix : `${prefix.slice(0, start)}${BODY_MASK}`;
};

/**
 * Cuts an oversized non-base64 body to the rendered output cap before any
 * redaction or JSON formatting, and records that the body was truncated.
 */
const boundResponseBodyBeforeRedaction = (body: string) => {
  if (body.length <= MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH) {
    return { text: body, truncated: false };
  }

  const prefix = body.slice(0, MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH);
  const lookahead = body.slice(
    MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH,
    MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH + PEM_LABEL_LOOKAHEAD_LENGTH
  );

  return { text: maskStraddlingPrivateKeyLabel(prefix, lookahead), truncated: true };
};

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
    const { text: bounded, truncated } = boundResponseBodyBeforeRedaction(body);
    const rendered = redactSensitiveBody(bounded) ?? bounded;
    const expanded = rendered.length > MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH;

    if (!truncated && !expanded) {
      return rendered;
    }

    const clipped = expanded ? rendered.slice(0, MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH) : rendered;

    return `${clipped}${RESPONSE_BODY_TRUNCATION_MARKER}`;
  }

  if (body.length > MAX_BASE64_PAYLOAD_LENGTH) {
    return `(base64) [${String(body.length)} characters left out: too long to check for credentials]`;
  }

  const decoded = redactSensitiveBase64Body(body);
  const rendered = decoded === undefined ? `(base64) ${body}` : `(base64, decoded) ${decoded}`;

  if (rendered.length <= MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH) {
    return rendered;
  }

  const clipped = rendered.slice(0, MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH);

  return `${clipped}${RESPONSE_BODY_TRUNCATION_MARKER}`;
};

/**
 * Replaces urlencoded and multipart form field values whose name matches a
 * listed fragment. Multipart detection is anchored to a real delimiter line;
 * anything else is treated as urlencoded and redacted pair by pair, so a
 * stray non-pair segment never disables the pass.
 */
const redactFormBody = (text: string): string | undefined => {
  // A line of `--<boundary>` delimiters plus a part header marks a multipart
  // Body; text whose lines merely start with `--` stays urlencoded and still
  // Gets the pair pass.
  if (/^--[^\r\n]+\r?$/m.test(text) && /^content-disposition:/im.test(text)) {
    return redactMultipartBody(text);
  }

  const pairs = text.split('&');
  let changed = false;

  const masked = pairs.map(pair => {
    const separator = pair.indexOf('=');

    if (separator <= 0) {
      return pair;
    }

    const name = pair.slice(0, separator);

    if (
      !matchesAnyFragment(name, REPLACED_BODY_KEY_FRAGMENTS) &&
      !containsPrivateKeyMaterial(pair.slice(separator + 1))
    ) {
      return pair;
    }

    changed = true;

    return `${name}=${BODY_MASK}`;
  });

  return changed ? masked.join('&') : undefined;
};

/** A part header line: every `form-data` disposition starts a part, named or not. */
const MULTIPART_PART_PATTERN = /^content-disposition:.*\bform-data\b/iu;

/** The `name` parameter, quoted or as a bare token, so a file part without one is still a part. */
const MULTIPART_FIELD_NAME_PATTERN = /;\s*name="?([^";\r\n]*)"?/iu;

const redactMultipartBody = (text: string): string | undefined => {
  const lines = text.split('\r\n');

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
      const name = MULTIPART_FIELD_NAME_PATTERN.exec(line)?.[1] ?? '';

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

      if (
        hasValue &&
        (matchesAnyFragment(name, REPLACED_BODY_KEY_FRAGMENTS) ||
          containsPrivateKeyMaterial(lines.slice(valueIndex, endIndex).join('\r\n')))
      ) {
        lines.splice(valueIndex, endIndex - valueIndex, BODY_MASK);
        changed = true;
      }

      nextIndex = valueIndex;
    }

    index = nextIndex;
  }

  return changed ? lines.join('\r\n') : undefined;
};
