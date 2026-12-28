import {
  isAllowedSentryProjectSlug,
  SentryEventProjectionSchema,
  SentryIssueProjectionSchema,
  SentryProjectProjectionSchema,
  SentryReleaseProjectionSchema,
  SentryTagKeySchema,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import {
  COOKIE_HEADER_RE,
  SECRET_HINT_RE,
  createQuoteParityTracker,
  isClosingDelimiterQuote,
  isSensitiveFieldKey,
  redactCredentials,
  redactEmailAddresses,
  redactSensitive,
  skipConsumedSpanParity,
} from '../upstream';

// For free text, the primary boundary is Sentry's `sendDefaultPii: false` and server-side data
// scrubbers. This projection drops structured request/user/contexts and source context, and
// scrubs known credentials, IPs, emails, and cookies as defense in depth.
const CredentialHeader = /\b(?:x-api-key|x-auth-token)[ \t]*[:=][^\r\n;]*/gi;
const AuthorizationHeader =
  /\b(?:proxy-)?authorization[ \t]*:(?:[ \t]*(?:bearer|basic)[ \t]*\r?\n[^\r\n]+|[^\r\n]+)/gi;
// Every pattern below (`COOKIE_HEADER_RE`, `CredentialHeader`, `AuthorizationHeader`, and every
// `isSensitiveFieldKey` match) contains one of these substrings, so a text without a hint cannot
// match any of them.
// The enum contains no redaction placeholder (`[secret]`, `[email]`, `[ip]`, `[redacted-header]`),
// so a raw key: projectText(enum value) is the identity on every member, and no non-enum raw key
// can be redacted INTO an enum member (redaction only inserts bracketed placeholders).
type SentryTagKey = z.infer<typeof SentryTagKeySchema>;
const ALLOWED_TAG_KEYS: ReadonlyMap<string, SentryTagKey> = new Map(
  SentryTagKeySchema.options.map(option => [option, option])
);

function scanClosingBracketRun(text: string, index: number): { delimiter: boolean; next: number } {
  let next = index + 1;
  while (next < text.length) {
    const char = text[next];
    if (char === ']' || char === ' ' || char === '\t') next++;
    else break;
  }
  const after = text[next];
  return {
    delimiter:
      after === undefined ||
      after === '\r' ||
      after === '\n' ||
      after === ',' ||
      after === '}' ||
      after === ')' ||
      after === ';',
    next,
  };
}

function isSecretValueDelimiter(text: string, index: number): boolean {
  const char = text[index];
  if (
    char === undefined ||
    char === '\r' ||
    char === '\n' ||
    char === ',' ||
    char === '}' ||
    char === ')' ||
    char === ';'
  ) {
    return true;
  }
  if (char === ']') {
    return scanClosingBracketRun(text, index).delimiter;
  }
  return false;
}

function secretValueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === undefined) return start;
  // The scan is a single linear pass over an already byte-capped upstream string, and it must
  // cross newlines inside quoted/bracketed values so multiline secrets cannot leak line 2+.
  const scanLimit = text.length;
  if (first === '\\' && (text[start + 1] === '"' || text[start + 1] === "'")) {
    const quote = text[start + 1];
    let cursor = start + 2;
    while (cursor < scanLimit) {
      if (text[cursor] === '\\') {
        let bs = 1;
        while (cursor + bs < scanLimit && text[cursor + bs] === '\\') bs++;
        if (text[cursor + bs] === quote) {
          if (bs % 4 === 1) return cursor + bs + 1;
          if (bs % 2 === 0) return cursor + bs;
          cursor += bs + 1;
          continue;
        }
        cursor += bs;
        continue;
      }
      cursor++;
    }
    return scanLimit;
  }
  if (
    first === '\\' &&
    text[start + 1] === '\\' &&
    text[start + 2] === '\\' &&
    text[start + 3] === '"'
  ) {
    let cursor = start + 4;
    while (cursor < scanLimit) {
      if (text[cursor] === '\\') {
        let bs = 1;
        while (cursor + bs < scanLimit && text[cursor + bs] === '\\') bs++;
        if (text[cursor + bs] === '"') {
          if (bs % 8 === 3) return cursor + bs + 1;
          if (bs % 8 === 7) {
            cursor += bs + 1;
            continue;
          }
          return cursor;
        }
        cursor += bs;
        continue;
      }
      if (text[cursor] === '"') return cursor;
      cursor++;
    }
    return scanLimit;
  }
  if (first === '[' || first === '{' || first === '(' || first === '"' || first === "'") {
    let quote: string | undefined;
    const closers: string[] = [];
    for (let cursor = start; cursor < scanLimit; cursor++) {
      const char = text[cursor];
      if (quote !== undefined) {
        if (char === '\\') cursor++;
        else if (char === quote) {
          if (closers.length === 0) return cursor + 1;
          quote = undefined;
        }
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '[' || char === '{' || char === '(') {
        closers.push(char === '[' ? ']' : char === '{' ? '}' : ')');
      } else if (char === closers[closers.length - 1]) {
        closers.pop();
        if (closers.length === 0 && first !== '"' && first !== "'") {
          // Consume any non-delimiter tail glued to a bracketed value (`[secret]tail`,
          // `[secret]+tail`, `[secret] extra`): a placeholder prefix is not a redacted value.
          let end = cursor + 1;
          let ws = end;
          while (ws < scanLimit && (text[ws] === ' ' || text[ws] === '\t')) ws++;
          if (!isSecretValueDelimiter(text, ws)) {
            end = ws;
            while (end < scanLimit) {
              if (text[end] === ']') {
                const run = scanClosingBracketRun(text, end);
                if (run.delimiter) break;
                end = run.next;
                continue;
              }
              if (isSecretValueDelimiter(text, end)) break;
              end++;
            }
          }
          return end;
        }
      }
    }
    return scanLimit;
  }
  // Unquoted scalar credential value (e.g. `password: correct horse battery staple`,
  // `token: Bearer abc def`, or `api_key=part1 part2`): consume through the next structural
  // delimiter or line boundary so multi-word credentials cannot leak their trailing words.
  let cursor = start;
  while (cursor < scanLimit) {
    if (text[cursor] === ']') {
      const run = scanClosingBracketRun(text, cursor);
      if (run.delimiter) return cursor;
      cursor = run.next;
      continue;
    }
    if (isSecretValueDelimiter(text, cursor)) return cursor;
    cursor++;
  }
  return cursor;
}

// Separate outer-to-inner passes so outer JSON keys redact BEFORE inner escaped/single-quoted keys
// and bare keys; an inner key ending an innocent string (`{"error":"invalid \"token\":","password":
// "hunter2"}`) cannot treat the outer closing quote as an opening quote. Each candidate key is
// classified by the shared `isSensitiveFieldKey` predicate (including bare `session` keys).
// Candidate keys are length-bounded so adversarial runs without a `:`/`=` stay linear.
const FIELD_KEY_PATTERN = '[A-Za-z0-9_.-]{1,128}';
const QUOTED_DOUBLE_SECRET_KEY_RE = new RegExp(
  `([\\[(]\\s*)?(?<!\\\\)"(${FIELD_KEY_PATTERN})"\\s*([:,=])\\s*`,
  'gi'
);
const ESCAPED_DOUBLE_SECRET_KEY_RE = new RegExp(
  `([\\[(]\\s*)?(?<!\\\\)\\\\"(${FIELD_KEY_PATTERN})\\\\"\\s*([:,=])\\s*`,
  'gi'
);
const DOUBLE_ESCAPED_DOUBLE_SECRET_KEY_RE = new RegExp(
  `([\\[(]\\s*)?(?<!\\\\)\\\\{3}"(${FIELD_KEY_PATTERN})\\\\{3}"\\s*([:,=])\\s*`,
  'gi'
);
const QUOTED_SINGLE_SECRET_KEY_RE = new RegExp(
  `([\\[(]\\s*)?(?<!\\\\)'(${FIELD_KEY_PATTERN})'\\s*([:,=])\\s*`,
  'gi'
);
const ESCAPED_SINGLE_SECRET_KEY_RE = new RegExp(
  `([\\[(]\\s*)?(?<!\\\\)\\\\'(${FIELD_KEY_PATTERN})\\\\'\\s*([:,=])\\s*`,
  'gi'
);
const BARE_SECRET_KEY_RE = new RegExp(
  `(?<![A-Za-z0-9_-])(${FIELD_KEY_PATTERN})\\s*([:=])\\s*`,
  'gi'
);

function startsQuotedSecretValue(text: string, start: number): boolean {
  const first = text[start];
  return (
    first === '"' ||
    first === "'" ||
    (first === '\\' &&
      (text[start + 1] === '"' ||
        text[start + 1] === "'" ||
        (text[start + 1] === '\\' && text[start + 2] === '\\' && text[start + 3] === '"')))
  );
}

function redactStructuredKeyPass(text: string, key: RegExp, quoteReplacement: string): string {
  key.lastIndex = 0;
  const parity = createQuoteParityTracker();
  let chunks: string[] | undefined;
  let copiedUntil = 0;
  for (let match = key.exec(text); match !== null; match = key.exec(text)) {
    const listPrefix = match[1];
    if (!isSensitiveFieldKey(match[2], { includeSession: true })) continue;
    const sep = match[3];
    const pair = sep === ',';
    if (pair && listPrefix === undefined) continue;
    const valueStart = key.lastIndex;
    if (
      valueStart < text.length &&
      isClosingDelimiterQuote(text, parity, match.index + (listPrefix?.length ?? 0), valueStart)
    ) {
      key.lastIndex = valueStart;
      continue;
    }
    const valueEnd = secretValueEnd(text, valueStart);
    if (valueEnd === valueStart) continue;
    if (valueEnd === valueStart + 8 && text.slice(valueStart, valueEnd) === '[secret]') continue;
    const openList = listPrefix?.trimStart().startsWith('(') ? '(' : '[';
    (chunks ??= []).push(
      text.slice(copiedUntil, match.index),
      pair
        ? `${openList}"[redacted-header]","[secret]"`
        : `${listPrefix ?? ''}${quoteReplacement}[redacted-header]${quoteReplacement}:${quoteReplacement}[secret]${quoteReplacement}`
    );
    if (startsQuotedSecretValue(text, valueStart)) {
      skipConsumedSpanParity(text, parity, match.index, valueEnd);
    }
    copiedUntil = valueEnd;
    key.lastIndex = valueEnd;
  }
  if (chunks === undefined) return text;
  chunks.push(text.slice(copiedUntil));
  return chunks.join('');
}

function redactStructuredSecrets(text: string): string {
  let out = text;
  if (out.indexOf('"') !== -1) {
    out = redactStructuredKeyPass(out, QUOTED_DOUBLE_SECRET_KEY_RE, '"');
  }
  if (out.indexOf('\\"') !== -1) {
    out = redactStructuredKeyPass(out, ESCAPED_DOUBLE_SECRET_KEY_RE, '\\"');
  }
  if (out.indexOf('\\\\\\"') !== -1) {
    out = redactStructuredKeyPass(out, DOUBLE_ESCAPED_DOUBLE_SECRET_KEY_RE, '\\\\\\"');
  }
  if (out.indexOf("'") !== -1) {
    out = redactStructuredKeyPass(out, QUOTED_SINGLE_SECRET_KEY_RE, '"');
  }
  if (out.indexOf("\\'") !== -1) {
    out = redactStructuredKeyPass(out, ESCAPED_SINGLE_SECRET_KEY_RE, '\\"');
  }
  return out;
}
function redactBareSecrets(text: string): string {
  if (text.indexOf(':') === -1 && text.indexOf('=') === -1) return text;
  const key = BARE_SECRET_KEY_RE;
  key.lastIndex = 0;
  const parity = createQuoteParityTracker();
  let chunks: string[] | undefined;
  let copiedUntil = 0;
  for (let match = key.exec(text); match !== null; match = key.exec(text)) {
    if (!isSensitiveFieldKey(match[1], { includeSession: true })) continue;
    const valueStart = key.lastIndex;
    if (
      valueStart < text.length &&
      isClosingDelimiterQuote(text, parity, match.index, valueStart)
    ) {
      key.lastIndex = valueStart;
      continue;
    }
    const valueEnd = secretValueEnd(text, valueStart);
    if (valueEnd === valueStart) continue;
    // Keep an already-redacted standalone `[secret]` header (`Authorization: [secret]`) intact,
    // while still consuming any placeholder-prefixed tail (`[secret]tail`, `[secret] extra`) whole.
    if (valueEnd === valueStart + 8 && text.slice(valueStart, valueEnd) === '[secret]') continue;
    (chunks ??= []).push(text.slice(copiedUntil, match.index), '[redacted-header]=[secret]');
    if (startsQuotedSecretValue(text, valueStart)) {
      skipConsumedSpanParity(text, parity, match.index, valueEnd);
    }
    copiedUntil = valueEnd;
    key.lastIndex = valueEnd;
  }
  if (chunks === undefined) return text;
  chunks.push(text.slice(copiedUntil));
  return chunks.join('');
}

function redactQuotedSecrets(text: string): string {
  if (
    text.length < 6 ||
    (text.indexOf(':') === -1 && text.indexOf('=') === -1 && text.indexOf(',') === -1) ||
    !SECRET_HINT_RE.test(text)
  ) {
    return text;
  }
  return redactBareSecrets(redactStructuredSecrets(text));
}

function scrubSentryHeaders(value: string): string {
  if (
    value.length < 7 ||
    (value.indexOf(':') === -1 && value.indexOf('=') === -1) ||
    !SECRET_HINT_RE.test(value)
  ) {
    return value;
  }
  return value
    .replace(COOKIE_HEADER_RE, '[secret]')
    .replace(CredentialHeader, '[secret]')
    .replace(AuthorizationHeader, 'Authorization: [secret]');
}

function stripPrivateKeyBlocks(value: string): string {
  // One linear pass over the original text: kept spans are collected once and joined, so a text
  // with many PEM blocks costs O(n) instead of rebuilding the whole string per block.
  const chunks: string[] = [];
  let copiedUntil = 0;
  let searchFrom = 0;
  for (;;) {
    const begin = value.indexOf('-----BEGIN', searchFrom);
    if (begin === -1) break;
    const headerEnd = value.indexOf('-----', begin + 10);
    const lineEnd = value.indexOf('\n', begin);
    if (headerEnd === -1 || (lineEnd !== -1 && headerEnd > lineEnd)) {
      searchFrom = begin + 10;
      continue;
    }
    if (!value.slice(begin, headerEnd).includes('PRIVATE KEY')) {
      searchFrom = headerEnd + 5;
      continue;
    }
    const endMarker = value.indexOf('-----END', headerEnd);
    const endClose = endMarker === -1 ? -1 : value.indexOf('-----', endMarker + 8);
    chunks.push(value.slice(copiedUntil, begin), '[secret]');
    if (endMarker === -1 || endClose === -1) {
      copiedUntil = value.length;
      searchFrom = value.length;
      break;
    }
    copiedUntil = endClose + 5;
    searchFrom = copiedUntil;
  }
  if (chunks.length === 0) return value;
  chunks.push(value.slice(copiedUntil));
  return chunks.join('');
}

/**
 * Scrubs PEM private keys, credential headers, key/value secrets, credentials, emails, and IPs
 * from upstream free text; shared by every upstream projection that forwards free text.
 */
export function projectText(value: string): string {
  const scrubbed = scrubSentryHeaders(stripPrivateKeyBlocks(value));
  const quoted = redactQuotedSecrets(scrubbed);
  const first = redactSensitive(quoted);
  // Skip the second pass ONLY when `redactSensitive` left `quoted` unchanged (e.g. email
  // replacement `[email]` can expose an adjacent word boundary before an IPv4).
  return first === quoted ? first : redactSensitive(redactQuotedSecrets(first));
}

// Structured Sentry release fields (`Release.version`, `Event.release`, and `release` tags) use
// exact full-domain email redaction so hyphenated SemVer prereleases (`web@2.0.0-beta.rc-canary`,
// `web@2.0.0-beta.rc-`) stay reusable as release lookup keys while real email-shaped release
// strings (`person@1.2.3-beta.example.com`) are still scrubbed.
function projectReleaseVersion(value: string): string {
  const headersScrubbed = scrubSentryHeaders(value);
  const quoted = redactQuotedSecrets(headersScrubbed);
  const first = redactCredentials(quoted);
  const scrubbed = first === quoted ? first : redactCredentials(redactQuotedSecrets(first));
  return redactEmailAddresses(scrubbed, { exactDomainOnly: true });
}

const MEMO_MAX_ENTRIES = 2048;
const MEMO_MAX_CHARS = 256;

function memoizedProjection(
  memo: Map<string, string>,
  value: string,
  project: (value: string) => string
): string {
  if (value.length > MEMO_MAX_CHARS) return project(value);
  const hit = memo.get(value);
  if (hit !== undefined) return hit;
  const projected = project(value);
  if (memo.size < MEMO_MAX_ENTRIES) memo.set(value, projected);
  return projected;
}

/**
 * Builds one response's Sentry projections. The two memos live only for this projection set, so
 * the routes create a fresh set per request: repeated short strings within one upstream response
 * are projected once, and nothing is retained across responses.
 */
export function createSentryProjections() {
  const textMemo = new Map<string, string>();
  const releaseMemo = new Map<string, string>();
  const memoText = (value: string): string => memoizedProjection(textMemo, value, projectText);
  const memoReleaseVersion = (value: string): string =>
    memoizedProjection(releaseMemo, value, projectReleaseVersion);

  const Text = z.string().transform(memoText);
  const ReleaseVersionText = z.string().transform(memoReleaseVersion);
  const OptionalText = Text.nullish().catch(undefined);

  type DeriveOptions = {
    overrides?: Readonly<Record<string, z.ZodTypeAny>>;
    extras?: Readonly<Record<string, z.ZodTypeAny>>;
  };

  // Derives each upstream parser from its canonical sts-contracts projection schema: strict
  // contracts strip unknown keys, strings redact per response, and optional fields catch.
  const deriveSchema = (schema: z.ZodTypeAny, options: DeriveOptions = {}): z.ZodTypeAny => {
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) {
      const inner = deriveSchema(schema.unwrap() as unknown as z.ZodTypeAny);
      return schema instanceof z.ZodNullable
        ? inner.nullable().catch(undefined)
        : inner.optional().catch(undefined);
    }
    if (schema instanceof z.ZodString) return Text;
    if (schema instanceof z.ZodNumber) return z.number().int();
    if (schema instanceof z.ZodBoolean) return z.boolean();
    if (schema instanceof z.ZodEnum) return schema;
    if (schema instanceof z.ZodArray) return z.array(deriveSchema(schema.element as z.ZodTypeAny));
    if (schema instanceof z.ZodObject) {
      const shape: Record<string, z.ZodTypeAny> = {};
      for (const [key, field] of Object.entries(schema.shape as Record<string, z.ZodTypeAny>)) {
        shape[key] = options.overrides?.[key] ?? deriveSchema(field);
      }
      return z.object({ ...shape, ...options.extras });
    }
    throw new Error('unsupported Sentry projection contract field');
  };
  const deriveTyped = <S extends z.ZodTypeAny>(schema: S, options?: DeriveOptions) =>
    deriveSchema(schema, options) as unknown as z.ZodType<z.output<S>>;

  const buildProject = () => deriveTyped(SentryProjectProjectionSchema);
  const buildIssue = () => deriveTyped(SentryIssueProjectionSchema);

  // Raw-scope filter for `issues.list`: runs on the unredacted element, before projection.
  // The resolved issue's own project slug must be server-allowlisted even when the caller
  // named no project (org-wide list), and must equal the caller's slug when one was named.
  const issueProjectFilter =
    (project: string | undefined) =>
    (issue: unknown): boolean =>
      issue !== null &&
      typeof issue === 'object' &&
      'project' in issue &&
      issue.project !== null &&
      typeof issue.project === 'object' &&
      'slug' in issue.project &&
      typeof issue.project.slug === 'string' &&
      isAllowedSentryProjectSlug(issue.project.slug) &&
      (project === undefined || issue.project.slug === project);

  const buildRelease = () => {
    type RawRelease = z.output<typeof SentryReleaseProjectionSchema> & {
      projects?: Array<{ slug: string }>;
    };
    return (
      deriveSchema(SentryReleaseProjectionSchema, {
        overrides: { version: ReleaseVersionText },
        extras: {
          // Raw upstream release scope, checked then stripped: a release is visible only when
          // at least one of its projects is server-allowlisted. Missing scope fails closed.
          projects: z
            .array(z.object({ slug: z.string() }))
            .optional()
            .catch(undefined),
        },
      }) as unknown as z.ZodType<RawRelease>
    ).transform(({ projects, ...release }) => {
      const inScope = projects?.some(project => isAllowedSentryProjectSlug(project.slug)) ?? false;
      const mixedScope =
        projects?.some(project => !isAllowedSentryProjectSlug(project.slug)) ?? false;
      return {
        ...release,
        // Commit metadata is not project-scoped, so retaining it on a mixed-scope release
        // could expose a commit belonging to an out-of-scope project.
        lastCommit: mixedScope ? undefined : release.lastCommit,
        inScope,
      };
    }) as unknown as z.ZodType<
      z.output<typeof SentryReleaseProjectionSchema> & { inScope: boolean }
    >;
  };

  const buildEvent = () => {
    const { exception, stacktrace, breadcrumbs, threads } = SentryEventProjectionSchema.shape;
    const Exception = deriveSchema(exception.unwrap());
    const Stacktrace = deriveSchema(stacktrace.unwrap());
    const Breadcrumbs = z.object({ values: z.array(deriveSchema(breadcrumbs.unwrap().element)) });
    type ThreadValue = NonNullable<z.output<typeof SentryEventProjectionSchema>['threads']>[number];
    const RawThread = deriveSchema(threads.unwrap().element, {
      overrides: { stacktrace: z.unknown().optional() },
    }) as unknown as z.ZodType<ThreadValue>;
    const Threads = z.object({ values: z.array(RawThread) });
    // Sentry reports ids as strings on some endpoints and numbers on others; project both as text.
    const OptionalIdText = z
      .union([Text, z.number().int().transform(String)])
      .nullish()
      .catch(undefined);

    const Message = z.object({ formatted: OptionalText, message: OptionalText });
    // Raw upstream fields validated and transformed below; entry-level subtrees override these.
    const RawUnknown = z.unknown().optional().catch(undefined);

    type RawEvent = z.output<typeof SentryEventProjectionSchema> & {
      entries?: Array<{ type: string; data: unknown } | null>;
    };
    return (
      deriveSchema(SentryEventProjectionSchema, {
        overrides: {
          release: z
            .union([
              ReleaseVersionText,
              z.object({ version: ReleaseVersionText }).transform(release => release.version),
            ])
            .nullish()
            .catch(undefined),
          groupID: OptionalIdText,
          projectID: OptionalIdText,
          tags: RawUnknown,
          exception: RawUnknown,
          breadcrumbs: RawUnknown,
          stacktrace: RawUnknown,
          threads: RawUnknown,
        },
        extras: {
          entries: z
            .array(z.object({ type: z.string(), data: z.unknown() }).nullable().catch(null))
            .optional()
            .catch(undefined),
        },
      }) as unknown as z.ZodType<RawEvent>
    ).transform(
      ({
        entries,
        tags: rawTags,
        exception: _rawException,
        breadcrumbs: _rawBreadcrumbs,
        stacktrace: _rawStacktrace,
        threads: _rawThreads,
        ...event
      }) => {
        let tags: Array<{ key: SentryTagKey; value: string }> | undefined;
        if (Array.isArray(rawTags)) {
          tags = [];
          for (const rawTag of rawTags) {
            if (rawTag === null || typeof rawTag !== 'object') continue;
            const key: unknown = Reflect.get(rawTag, 'key');
            const value: unknown = Reflect.get(rawTag, 'value');
            if (typeof key !== 'string') continue;
            const allowedKey = ALLOWED_TAG_KEYS.get(key);
            if (allowedKey === undefined || typeof value !== 'string') continue;
            tags.push({
              key: allowedKey,
              value: allowedKey === 'release' ? memoReleaseVersion(value) : memoText(value),
            });
          }
        }
        const tagValue = (key: string): string | undefined =>
          tags?.find(item => item.key === key)?.value;
        // One scan into a first-match map; only present subtrees are parsed below.
        const firstEntry = new Map<string, unknown>();
        for (const item of entries ?? []) {
          if (item !== null && !firstEntry.has(item.type)) firstEntry.set(item.type, item.data);
        }
        const message =
          !event.message && firstEntry.has('message')
            ? Message.safeParse(firstEntry.get('message')).data
            : undefined;
        const threadValues = firstEntry.has('threads')
          ? Threads.safeParse(firstEntry.get('threads')).data?.values
          : undefined;
        const threads = threadValues
          ?.filter(thread => thread.crashed === true || thread.current === true)
          .map(thread => ({
            crashed: thread.crashed,
            current: thread.current,
            stacktrace: Stacktrace.safeParse(thread.stacktrace).data,
          }));
        return {
          ...event,
          tags,
          message: event.message || message?.formatted || message?.message || event.message,
          release: event.release ?? tagValue('release'),
          environment: event.environment ?? tagValue('environment'),
          exception: firstEntry.has('exception')
            ? Exception.safeParse(firstEntry.get('exception')).data
            : undefined,
          breadcrumbs: firstEntry.has('breadcrumbs')
            ? Breadcrumbs.safeParse(firstEntry.get('breadcrumbs')).data?.values
            : undefined,
          stacktrace: firstEntry.has('stacktrace')
            ? Stacktrace.safeParse(firstEntry.get('stacktrace')).data
            : undefined,
          threads,
        };
      }
    ) as unknown as z.ZodType<z.output<typeof SentryEventProjectionSchema>>;
  };

  // Construct only the projection family requested by this route, keeping memos response-local.
  let projectSchema: ReturnType<typeof buildProject> | undefined;
  let issueSchema: ReturnType<typeof buildIssue> | undefined;
  let eventSchema: ReturnType<typeof buildEvent> | undefined;
  let releaseSchema: ReturnType<typeof buildRelease> | undefined;

  return {
    get Project() {
      return (projectSchema ??= buildProject());
    },
    get Issue() {
      return (issueSchema ??= buildIssue());
    },
    get Event() {
      return (eventSchema ??= buildEvent());
    },
    get Release() {
      return (releaseSchema ??= buildRelease());
    },
    issueProjectFilter,
  };
}

export type SentryIssueProjection = z.infer<ReturnType<typeof createSentryProjections>['Issue']>;
