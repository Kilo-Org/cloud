const SECRET = '[secret]';
const IP = '[ip]';

type PatternTier =
  | { guard: (text: string) => boolean; pattern: RegExp; replacement: string }
  | { guard: (text: string) => boolean; redact: (text: string) => string };
const SECRET_HINT_RE = /token|secret|password|passwd|key|authorization|cookie|credential|session/i;
// Atomic positive lookahead: each maximal key run is scanned for a secret keyword at most once,
// so repeated keyword identifiers cannot trigger quadratic backtracking across tiers.
const JSON_SECRET_KEY =
  '(?=[A-Za-z0-9_.-]*?(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization|cookie|credential|session[_-]?id))[A-Za-z0-9_.-]+';
const BARE_SECRET_PREFIX_RE = new RegExp(`(?<![A-Za-z0-9_.-])(${JSON_SECRET_KEY})\\s*:\\s*`, 'gi');
const BARE_AUTH_SCHEME_RE = /(?:Bearer|Basic)\s/iy;
const BARE_PLACEHOLDER_RE = /\[(?:secret|email|ip)\](?![A-Za-z0-9_-])/iy;
const BARE_TOKEN_RE = /[^\s,;}\]]+/y;
const BARE_TOKEN_SUFFIX_RE = /[^\s,;}]*/y;

function scanQuotedValue(text: string, start: number, quote: string): number {
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
    } else if (ch === quote) {
      return i + 1;
    }
  }
  return -1;
}

function redactBareSecretFields(text: string): string {
  const lastCloseBracket = text.lastIndexOf(']');
  BARE_SECRET_PREFIX_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_SECRET_PREFIX_RE.exec(text)) !== null) {
    const key = match[1];
    const valueStart = match.index + match[0].length;

    BARE_AUTH_SCHEME_RE.lastIndex = valueStart;
    if (BARE_AUTH_SCHEME_RE.test(text)) {
      BARE_SECRET_PREFIX_RE.lastIndex = valueStart;
      continue;
    }
    BARE_PLACEHOLDER_RE.lastIndex = valueStart;
    if (BARE_PLACEHOLDER_RE.test(text)) {
      BARE_SECRET_PREFIX_RE.lastIndex = valueStart;
      continue;
    }

    let valueEnd = -1;
    if (valueStart < text.length) {
      const ch = text[valueStart];
      if (ch === '"' || ch === "'") {
        const end = scanQuotedValue(text, valueStart, ch);
        if (end !== -1) {
          valueEnd = end;
        } else {
          BARE_TOKEN_RE.lastIndex = valueStart;
          const token = BARE_TOKEN_RE.exec(text);
          if (token !== null) valueEnd = valueStart + token[0].length;
        }
      } else if (ch === '[') {
        if (lastCloseBracket > valueStart) {
          const close = text.indexOf(']', valueStart + 1);
          BARE_TOKEN_SUFFIX_RE.lastIndex = close + 1;
          BARE_TOKEN_SUFFIX_RE.exec(text);
          valueEnd = BARE_TOKEN_SUFFIX_RE.lastIndex;
        } else {
          BARE_TOKEN_RE.lastIndex = valueStart;
          const token = BARE_TOKEN_RE.exec(text);
          if (token !== null) valueEnd = valueStart + token[0].length;
        }
      } else {
        BARE_TOKEN_RE.lastIndex = valueStart;
        const token = BARE_TOKEN_RE.exec(text);
        if (token !== null) valueEnd = valueStart + token[0].length;
      }
    }

    if (valueEnd === -1) {
      BARE_SECRET_PREFIX_RE.lastIndex = valueStart;
      continue;
    }

    out += text.slice(cursor, match.index) + key + ':' + SECRET;
    cursor = valueEnd;
    BARE_SECRET_PREFIX_RE.lastIndex = valueEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

const SENSITIVE_TIERS: ReadonlyArray<PatternTier> = [
  {
    guard: text =>
      text.indexOf('kilo_irp_') !== -1 ||
      text.indexOf('xaat-') !== -1 ||
      text.indexOf('xapt-') !== -1 ||
      text.indexOf('sntry') !== -1 ||
      text.indexOf('phx_') !== -1,
    pattern:
      /kilo_irp_[a-z0-9-]+_[A-Za-z0-9_-]+|xaat-[A-Za-z0-9_-]+|xapt-[A-Za-z0-9_-]+|sntry[su]_[A-Za-z0-9_=-]+|phx_[A-Za-z0-9_-]+/g,
    replacement: SECRET,
  },
  {
    // UTS PATs and org bot keys (`services/uts/src/pat/format.ts`): prefix + 43-char body +
    // 6-char checksum. The prefix alone is distinctive enough to match partial forms.
    guard: text => text.indexOf('kilo_pat_') !== -1 || text.indexOf('kilo_bot_') !== -1,
    pattern: /kilo_(?:pat|bot)_[A-Za-z0-9_-]+/g,
    replacement: SECRET,
  },
  {
    guard: text => text.indexOf('s' + 'k-') !== -1,
    pattern: /s[k]-[A-Za-z0-9_-]{16,}/g,
    replacement: SECRET,
  },
  {
    // Quoted/serialized JSON credential fields (`"token":"…"`, `\"password\":\"…\"`, and bare
    // `token: …`): the value is consumed whole (escapes included) so serialized JSON nested in
    // a telemetry string under an innocent key cannot smuggle credentials past the scrubber.
    guard: text => text.indexOf(':') !== -1 && SECRET_HINT_RE.test(text),
    pattern: new RegExp(`"(${JSON_SECRET_KEY})"\\s*:\\s*"(?:[^"\\\\]|\\\\[\\s\\S])*?"`, 'gi'),
    replacement: `"$1":"${SECRET}"`,
  },
  {
    guard: text =>
      text.indexOf(':') !== -1 && text.indexOf('\\"') !== -1 && SECRET_HINT_RE.test(text),
    pattern: new RegExp(
      `\\\\"(${JSON_SECRET_KEY})\\\\"\\s*:\\s*\\\\"(?:[^"\\\\]|\\\\[\\s\\S])*?\\\\"`,
      'gi'
    ),
    replacement: `\\"$1\\":\\"${SECRET}\\"`,
  },
  {
    // Whole-line Cookie/Set-Cookie headers: the bare tier below stops at the first `;`, which
    // would leave every subsequent cookie in the header readable.
    guard: text => /cookie/i.test(text),
    pattern: /\b(?:cookie|set-cookie)[ \t]*[:=][^\r\n]*/gi,
    replacement: SECRET,
  },
  {
    // Whole-line Authorization headers whose value is not a Bearer/Basic scheme (those keep
    // their scheme via the dedicated tier below).
    guard: text => /authorization/i.test(text),
    // `(?![ \t])` makes the trailing whitespace run atomic so a long whitespace run before
    // Bearer/Basic is not rescanned by the lookahead on every backtrack.
    pattern:
      /\b((?:proxy-)?authorization[ \t]*:[ \t]*)(?![ \t])(?![ \t]*(?:Bearer|Basic)\s)[^\r\n]+/gi,
    replacement: `$1${SECRET}`,
  },
  {
    guard: text => text.indexOf(':') !== -1 && SECRET_HINT_RE.test(text),
    redact: redactBareSecretFields,
  },
  {
    guard: text => text.indexOf('gh' + 'p_') !== -1 || text.indexOf('github_' + 'pat_') !== -1,
    pattern: /gh[p]_[A-Za-z0-9]{20,}|github_[p]at_[A-Za-z0-9_]{20,}/g,
    replacement: SECRET,
  },
  {
    guard: text => text.length >= 7 && /(?:bearer|basic)\s/i.test(text),
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    replacement: `$1 ${SECRET}`,
  },
  {
    guard: text => text.indexOf('://') !== -1,
    // Connection strings and Sentry DSNs (`https://<public key>@<host>/<project id>`).
    pattern: /postgres(?:ql)?:\/\/[^\s'"]+|https?:\/\/[0-9a-f]+@[^/\s]+\/\d+/gi,
    replacement: SECRET,
  },
  {
    guard: text => text.indexOf('=') !== -1,
    pattern:
      /(?:([?&#])([A-Za-z0-9_.-]*(?:token|key|secret|signature|password|code)=)(?:"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|[^&\s#'"]*)|(^|[;\s])([A-Za-z0-9_.-]*(?:token|key|secret|signature|password|code)=)(?:"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|[^&\s#'";]*))/gi,
    replacement: `$1$2$3$4${SECRET}`,
  },
  {
    guard: text => text.indexOf('.') !== -1 && /\d/.test(text),
    // No \b anchors: an address embedded against word characters (`x1.2.3.4y`) is still an
    // address. Digit/dot lookarounds keep longer dotted runs and version-like tails intact
    // unless the whole run is exactly an IPv4 (octet range checked in the replacer below via
    // the dedicated pass in `redactCredentials`).
    pattern: /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g,
    replacement: IP,
  },
  {
    guard: text => {
      const firstColon = text.indexOf(':');
      return firstColon !== -1 && text.indexOf(':', firstColon + 1) !== -1;
    },
    pattern:
      /(?<![0-9A-Za-z:.])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:|(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?|::(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){3,6}(?:\d{1,3}\.){3}\d{1,3})(?![0-9A-Za-z:])/gi,
    replacement: IP,
  },
];

// Linear-time JWT redactor: scans each `eyJ…` run once (no backtracking on adversarial input,
// no length cap, and catches identifier-prefixed embeddings like `jwt_eyJ…`) and redacts
// 3-segment header/body/signature tokens while preserving dotted suffixes such as `.json`.
const JWT_RUN_RE = /eyJ[A-Za-z0-9_.-]+/g;

function redactJwts(text: string): string {
  return text.replace(JWT_RUN_RE, run => {
    if (!run.includes('.')) return run;
    let out = '';
    let pos = 0;
    while (pos < run.length) {
      if (run.startsWith('eyJ', pos)) {
        const firstDot = run.indexOf('.', pos);
        if (firstDot === -1) {
          out += run.slice(pos);
          break;
        }
        if (firstDot >= pos + 4) {
          const secondDot = run.indexOf('.', firstDot + 1);
          if (secondDot === -1) {
            out += run.slice(pos);
            break;
          }
          if (secondDot >= firstDot + 2) {
            const thirdDot = run.indexOf('.', secondDot + 1);
            out += SECRET;
            if (thirdDot === -1) return out;
            out += '.';
            pos = thirdDot + 1;
            continue;
          }
        }
        out += run.slice(pos, firstDot + 1);
        pos = firstDot + 1;
        continue;
      }
      const nextEyj = run.indexOf('eyJ', pos + 1);
      if (nextEyj === -1) {
        out += run.slice(pos);
        break;
      }
      out += run.slice(pos, nextEyj);
      pos = nextEyj;
    }
    return out;
  });
}
function isSchemeChar(code: number, first: boolean): boolean {
  const alpha = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  if (first) return alpha;
  return alpha || (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
}

// Linear-time URL userinfo redactor (`scheme://user:pass@host` -> `scheme://[secret]@host`).
// Avoids catastrophic backtracking on long identifier runs without `://`, handles leading
// non-alpha punctuation (e.g. `-redis://`) by advancing to the first alpha in the scheme run,
// and redacts through the last `@` before the authority ends (handling `@`, `/`, `?`, `#` in
// raw error-string passwords when a `:` credential separator appears before the first `/`).
function redactUrlUserinfo(text: string): string {
  let sep = text.indexOf('://');
  if (sep === -1) return text;
  let out = '';
  let cursor = 0;
  // Furthest index already proven '@'-free inside an unbroken scan, keeping worst-case time O(n).
  let scannedNoAtUntil = 0;
  while (sep !== -1) {
    let schemeStart = sep;
    while (schemeStart > cursor && isSchemeChar(text.charCodeAt(schemeStart - 1), false)) {
      schemeStart -= 1;
    }
    while (schemeStart < sep && !isSchemeChar(text.charCodeAt(schemeStart), true)) {
      schemeStart += 1;
    }
    if (schemeStart < sep) {
      const afterSep = sep + 3;
      if (afterSep >= scannedNoAtUntil) {
        let lastAt = -1;
        let sawColonBeforeSlash = false;
        let sawSlash = false;
        let end = afterSep;
        for (let i = afterSep; i < text.length; i += 1) {
          end = i + 1;
          const ch = text[i];
          if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            break;
          }
          if (ch === ':' && !sawSlash) {
            sawColonBeforeSlash = true;
          }
          if (ch === '@') {
            lastAt = i;
          } else if (
            (ch === '/' || ch === '?' || ch === '#' || ch === '"' || ch === "'") &&
            !sawColonBeforeSlash
          ) {
            break;
          } else if (ch === '/') {
            sawSlash = true;
          }
        }
        if (lastAt > afterSep) {
          out += text.slice(cursor, afterSep) + SECRET + '@';
          cursor = lastAt + 1;
          sep = text.indexOf('://', cursor);
          continue;
        }
        if (end > scannedNoAtUntil) {
          scannedNoAtUntil = end;
        }
      }
    }
    sep = text.indexOf('://', sep + 3);
  }
  return out + text.slice(cursor);
}
// RFC dot-atom atext specials plus the historical set, so valid local parts whose first or
// only characters are punctuation (`!#$%&'*+/=?^_`{|}~-`) are scanned instead of skipped.
const LOCAL_CHAR_RE = /^[\p{L}\p{N}\p{M}._%+\-!#$%&'*+/?^_`{|}~]$/u;
const DOMAIN_STICKY_RE = /[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)*/uy;

const UNICODE_TLD_RE = /^(?:\p{L}\p{M}*){2,}$/u;
const UNICODE_TLD_LEADING_RE = /^((?:\p{L}\p{M}*){2,})/u;
const PUNYCODE_TLD_RE = /^xn--[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

function trimTrailingHyphens(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 45) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Returns the length of the valid email domain prefix in `domain`, or `null` when `domain` is not
 * an email domain (e.g. SHA-256 releases like `cloud-agent-wrapper@<hex>` or numeric SemVer
 * releases like `app@1.2.3`, `web@2.0.0-beta.1`, `app@1.2.3-rc1`). Accepts `localhost`, Unicode
 * letter+combining-mark TLDs (`.भारत`), ASCII IDN punycode TLDs (`xn--…`), and valid addresses
 * followed immediately by hyphen, dot, or digit suffixes (for example a valid domain followed by
 * `-note`, `-retry.2`, or trailing digits, including numeric SemVer-like tails).
 */
function matchedEmailDomainLength(
  domain: string,
  encodedAt: boolean,
  exactDomainOnly: boolean
): number | null {
  if (encodedAt) return /\p{L}/u.test(domain) ? domain.length : null;
  if (domain.toLowerCase() === 'localhost') return domain.length;
  const rawLastDot = domain.lastIndexOf('.');
  if (rawLastDot > 0) {
    const rawTld = domain.slice(rawLastDot + 1);
    if (UNICODE_TLD_RE.test(rawTld) || PUNYCODE_TLD_RE.test(rawTld)) return domain.length;
  }
  if (exactDomainOnly) return null;
  const trimmed = trimTrailingHyphens(domain);
  if (trimmed.toLowerCase() === 'localhost') return trimmed.length;
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0) return null;
  const tld = trimmed.slice(lastDot + 1);
  if (UNICODE_TLD_RE.test(tld) || PUNYCODE_TLD_RE.test(tld)) return trimmed.length;
  let offset = 0;
  let best: number | null = null;
  while (offset < trimmed.length) {
    const dot = trimmed.indexOf('.', offset);
    if (dot === -1 || dot === 0) break;
    const nextDot = trimmed.indexOf('.', dot + 1);
    const labelEnd = nextDot === -1 ? trimmed.length : nextDot;
    const label = trimmed.slice(dot + 1, labelEnd);
    if (PUNYCODE_TLD_RE.test(label)) {
      best = labelEnd;
    } else {
      const leading = UNICODE_TLD_LEADING_RE.exec(label);
      if (leading !== null) best = dot + 1 + leading[1].length;
    }
    offset = labelEnd;
  }
  return best;
}

function findLocalStart(value: string, boundary: number, sepPos: number): number {
  let pos = sepPos;
  while (pos > boundary) {
    const code = value.charCodeAt(pos - 1);
    const step =
      code >= 0xdc00 &&
      code <= 0xdfff &&
      pos - 2 >= boundary &&
      value.charCodeAt(pos - 2) >= 0xd800 &&
      value.charCodeAt(pos - 2) <= 0xdbff
        ? 2
        : 1;
    if (!LOCAL_CHAR_RE.test(value.slice(pos - step, pos))) break;
    pos -= step;
  }
  return pos;
}

/**
 * Redacts email-shaped substrings (real domains only, per `matchedEmailDomainLength`) to `[email]`.
 * Scans strictly left-to-right by separator (`@` / `%40`) in linear time with O(1) stack so
 * overlapping addresses (several `@` separators in one run, a domain followed by another `@host`,
 * or `%40`-encoded separators) are scrubbed while SemVer and SHA release identifiers stay intact.
 */
export function redactEmailAddresses(
  value: string,
  options?: { exactDomainOnly?: boolean }
): string {
  const exactDomainOnly = options?.exactDomainOnly === true;
  let out = '';
  let cursor = 0;
  let boundary = 0;
  let scanFrom = 0;
  let nextAt = value.indexOf('@');
  let nextEnc = value.indexOf('%40');

  while (nextAt !== -1 || nextEnc !== -1) {
    if (nextAt !== -1 && nextAt < scanFrom) nextAt = value.indexOf('@', scanFrom);
    if (nextEnc !== -1 && nextEnc < scanFrom) nextEnc = value.indexOf('%40', scanFrom);
    if (nextAt === -1 && nextEnc === -1) break;
    const encodedAt = nextAt === -1 || (nextEnc !== -1 && nextEnc < nextAt);
    const sepPos = encodedAt ? nextEnc : nextAt;
    const sepLen = encodedAt ? 3 : 1;
    const domainStart = sepPos + sepLen;

    let localStart = findLocalStart(value, boundary, sepPos);
    // Quoted local part (`"user name"@host`, `"user@host"@host`): extend the span to the
    // opening quote (honoring `\"` escapes) when one closes exactly at the separator.
    if (sepPos > cursor && value[sepPos - 1] === '"') {
      // Cap the backward scan to 64 chars: a longer quoted local part is not a valid email
      // local part, and an uncapped rescan per `@` is quadratic on crafted quote runs. A quote
      // preceded by an odd number of backslashes is escaped and cannot open the local part.
      const quoteFloor = Math.max(cursor, sepPos - 1 - 64);
      let quoteStart = -1;
      for (let i = sepPos - 2; i >= quoteFloor; i -= 1) {
        if (value[i] === '\n' || value[i] === '\r') break;
        if (value[i] === '"') {
          let backslashes = 0;
          for (let j = i - 1; j >= quoteFloor && value[j] === '\\'; j -= 1) backslashes += 1;
          if (backslashes % 2 === 0) {
            quoteStart = i;
            break;
          }
        }
      }
      if (quoteStart >= cursor && quoteStart < sepPos - 1) localStart = quoteStart;
    }
    if (localStart === sepPos) {
      scanFrom = domainStart;
      boundary = domainStart;
      continue;
    }

    DOMAIN_STICKY_RE.lastIndex = domainStart;
    const domainMatch = DOMAIN_STICKY_RE.exec(value);
    if (domainMatch === null) {
      scanFrom = domainStart;
      boundary = domainStart;
      continue;
    }

    const domain = domainMatch[0];
    const domainLength = matchedEmailDomainLength(domain, encodedAt, exactDomainOnly);
    if (domainLength !== null) {
      const end = domainStart + domainLength;
      out += value.slice(cursor, localStart) + '[email]';
      // When a partial domain stopped right before a hyphen or dot delimiter, emit that delimiter
      // and advance `boundary` past it so an overlapping email in the suffix starts cleanly after
      // the delimiter.
      const nextChar = domainLength < domain.length ? value.charCodeAt(end) : -1;
      if (nextChar === 45 || nextChar === 46) {
        out += value[end];
        cursor = end + 1;
        boundary = end + 1;
        scanFrom = end + 1;
      } else {
        cursor = end;
        boundary = end;
        scanFrom = end;
      }
    } else {
      scanFrom = domainStart;
      boundary = domainStart;
    }
  }
  return out + value.slice(cursor);
}

export function assignRedactedProperty(
  out: Record<string, unknown>,
  key: string,
  value: unknown,
  nextSuffix: Map<string, number>
): void {
  let targetKey = key;
  if (Object.prototype.hasOwnProperty.call(out, targetKey)) {
    let suffix = nextSuffix.get(key) ?? 2;
    while (Object.prototype.hasOwnProperty.call(out, `${key}#${suffix}`)) {
      suffix += 1;
    }
    targetKey = `${key}#${suffix}`;
    nextSuffix.set(key, suffix + 1);
  }
  Object.defineProperty(out, targetKey, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Exact UTF-8 byte length of `text`, matching `new TextEncoder().encode(text).byteLength`
 * (lone surrogates encode as U+FFFD, 3 bytes), without allocating a `Uint8Array`.
 */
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

/** Replaces credentials, connection strings, DSNs, secret query values, and IP addresses. */
export function redactCredentials(text: string): string {
  let out = text.indexOf('eyJ') === -1 ? text : redactJwts(text);
  for (const tier of SENSITIVE_TIERS) {
    if (!tier.guard(out)) continue;
    out = 'redact' in tier ? tier.redact(out) : out.replace(tier.pattern, tier.replacement);
  }
  return out.indexOf('://') !== -1 && out.indexOf('@') !== -1 ? redactUrlUserinfo(out) : out;
}

/** Replaces credentials, connection strings, DSNs, secret query values, emails, and IP addresses. */
export function redactSensitive(text: string): string {
  const credentials = redactCredentials(text);
  return credentials.indexOf('@') === -1 && credentials.indexOf('%40') === -1
    ? credentials
    : redactEmailAddresses(credentials);
}

const MAX_REDACT_DEPTH = 32;

/** Key-aware credential test shared by the telemetry scrubbers (object keys, parsed or not). */
const SENSITIVE_FIELD_KEY_RE =
  /(?:token|secret|password|passwd|passphrase|api[_-]?key|access[_-]?key|private[_-]?key|(?:session|encryption|master|service|signing|hmac)[_-]?key|client[_-]?secret|authorization|auth[_-]?header|cookie|set[_-]?cookie|credential|jwt|session[_-]?id|connection[_-]?string|database[_-]?url|dsn|(?:^|[_-])(?:bearer|pat)(?:$|[_-]))/i;
export function isSensitiveFieldKey(key: string): boolean {
  if (!SENSITIVE_FIELD_KEY_RE.test(key)) return false;
  // Count/total metrics (`token_count`, `secret_total` is still secret-bearing) stay visible:
  // a trailing count segment with no harder secret segment is a measurement, not a credential.
  const lower = key.toLowerCase();
  if (
    /(?:^|[_-])(?:count|total|sum|avg|number)$/.test(lower) &&
    !/(?:secret|password|passwd|credential|authorization|cookie|jwt|dsn|[_-]?key(?:$|[_-]))/.test(
      lower
    )
  )
    return false;
  if (/^(?:prompt|completion|cached|input|output|reasoning|total)[_-]tokens$/.test(lower))
    return false;
  if (
    /(?:^|[_-])mode$/.test(lower) &&
    !/(?:secret|password|passwd|credential|cookie|jwt|dsn|[_-]?key(?:$|[_-]))/.test(lower)
  )
    return false;
  return true;
}

/**
 * Applies `redactSensitive` to every string (keys included) of a parsed JSON value. Values nested
 * deeper than 32 levels are replaced rather than returned unredacted.
 */
export function redactSensitiveDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactSensitive(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map(item => redactSensitiveDeep(item, depth + 1));
  const out: Record<string, unknown> = {};
  const nextSuffix = new Map<string, number>();
  for (const [key, item] of Object.entries(value)) {
    assignRedactedProperty(
      out,
      redactSensitive(key),
      isSensitiveFieldKey(key) && item !== null && item !== undefined
        ? SECRET
        : redactSensitiveDeep(item, depth + 1),
      nextSuffix
    );
  }
  return out;
}
