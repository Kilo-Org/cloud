import { isAllowedSentryProjectSlug, SentryTagKeySchema } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { redactCredentials, redactEmailAddresses, redactSensitive } from '../upstream';

// For free text, the primary boundary is Sentry's `sendDefaultPii: false` and server-side data
// scrubbers. This projection drops structured request/user/contexts and source context, and
// scrubs known credentials, IPs, emails, and cookies as defense in depth.
const CookieHeader = /\b(?:cookie|set-cookie)[ \t]*[:=][^\r\n]*/gi;
const CredentialHeader = /\b(?:x-api-key|x-auth-token)[ \t]*[:=][^\r\n;]*/gi;
const AuthorizationHeader = /\b(?:proxy-)?authorization[ \t]*:[^\r\n]+/gi;
// Every pattern below (`CookieHeader`, `CredentialHeader`, `AuthorizationHeader`, and every
// `SECRET_KEY_NAMES` alternative) contains one of these substrings, so a text without a hint
// cannot match any of them.
const SECRET_HINT = /key|token|secret|passw|cookie|authori|session|jwt/i;
// The enum contains no redaction placeholder (`[secret]`, `[email]`, `[ip]`, `[redacted-header]`),
// so a raw key: projectText(enum value) is the identity on every member, and no non-enum raw key
// can be redacted INTO an enum member (redaction only inserts bracketed placeholders).
type SentryTagKey = z.infer<typeof SentryTagKeySchema>;
const ALLOWED_TAG_KEYS: ReadonlyMap<string, SentryTagKey> = new Map(
  SentryTagKeySchema.options.map(option => [option, option])
);

const DELIMITER_CHARS = '\r\n,}]) \t;';

// A closing bracket only delimits a value when no non-delimiter text is glued after it, so
// `[secret])tail` / `[secret]]tail` consume the glued tail while `[secret])` stays intact.
// Returns the index just past the `)`/`]` run so callers advance across each run once.
function closingBracketRunEnd(text: string, index: number): number {
  let next = index + 1;
  while (next < text.length && (text[next] === ')' || text[next] === ']')) next++;
  return next;
}

function secretValueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === undefined) return start;
  // The scan is a single linear pass over an already byte-capped upstream string, and it must
  // cross newlines inside quoted/bracketed values so multiline secrets cannot leak line 2+.
  const scanLimit = text.length;
  if (first === '\\' && (text[start + 1] === '"' || text[start + 1] === "'")) {
    const quote = text[start + 1];
    for (let cursor = start + 2; cursor < scanLimit; cursor++) {
      if (text[cursor] === '\\') {
        if (text[cursor + 1] === quote) return cursor + 2;
        cursor++;
      }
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
          // Consume any non-delimiter tail glued to the bracketed value (`[secret]tail`,
          // `[secret]+tail`): a placeholder prefix is not a redacted value. Delimiters match
          // `scanToken` so standalone placeholders stay intact.
          let end = cursor + 1;
          while (end < text.length) {
            const tail = text[end];
            if (tail === ')' || tail === ']') {
              const runEnd = closingBracketRunEnd(text, end);
              const after = text[runEnd];
              if (after === undefined || DELIMITER_CHARS.includes(after)) break;
              end = runEnd;
              continue;
            }
            if (
              tail === '\r' ||
              tail === '\n' ||
              tail === ',' ||
              tail === '}' ||
              tail === ';' ||
              tail === ' ' ||
              tail === '\t'
            ) {
              break;
            }
            end++;
          }
          return end;
        }
      }
    }
    return scanLimit;
  }
  // Unquoted scalar credential value (e.g. `token: abc123`, `token: Bearer abc123`, or `('cookie', raw)`).
  const scanToken = (from: number): number => {
    let pos = from;
    while (pos < text.length) {
      const char = text[pos];
      if (char === ')' || char === ']') {
        const runEnd = closingBracketRunEnd(text, pos);
        const after = text[runEnd];
        if (after === undefined || DELIMITER_CHARS.includes(after)) break;
        pos = runEnd;
        continue;
      }
      if (
        char === '\r' ||
        char === '\n' ||
        char === ',' ||
        char === '}' ||
        char === ';' ||
        char === ' ' ||
        char === '\t'
      ) {
        break;
      }
      pos++;
    }
    return pos;
  };
  let cursor = scanToken(start);
  const firstToken = text.slice(start, cursor).toLowerCase();
  if (
    firstToken === 'bearer' ||
    firstToken === 'basic' ||
    firstToken === 'token' ||
    firstToken === 'digest' ||
    firstToken === 'apikey' ||
    firstToken === 'key'
  ) {
    let ws = cursor;
    while (ws < text.length && (text[ws] === ' ' || text[ws] === '\t')) ws++;
    if (ws > cursor) {
      const nextEnd = scanToken(ws);
      if (nextEnd > ws) cursor = nextEnd;
    }
  }
  return cursor;
}

const SECRET_KEY_NAMES =
  '[a-z0-9_-]{0,32}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|auth[_-]?token|password|passwd|secret|token|cookie|set-cookie|proxy-authorization|authorization|x-api-key|x-auth-token|session[_-]?id|session|jwt)[a-z0-9_-]{0,32}';

const SECRET_KEY_RE = new RegExp(
  `([\\[(]\\s*)?(?:(\\\\?["'])(${SECRET_KEY_NAMES})\\2|\\b(${SECRET_KEY_NAMES})\\b)\\s*([:,=])\\s*`,
  'gi'
);

function redactQuotedSecrets(text: string): string {
  if (
    text.length < 6 ||
    (text.indexOf(':') === -1 && text.indexOf('=') === -1 && text.indexOf(',') === -1) ||
    !SECRET_HINT.test(text)
  ) {
    return text;
  }
  const key = SECRET_KEY_RE;
  key.lastIndex = 0;
  let chunks: string[] | undefined;
  let copiedUntil = 0;
  for (let match = key.exec(text); match !== null; match = key.exec(text)) {
    const sep = match[5];
    const listPrefix = match[1];
    const isQuotedKey = match[2] !== undefined;
    const pair = sep === ',';
    if (pair && (listPrefix === undefined || !isQuotedKey)) continue;
    if (!isQuotedKey && sep === ',') continue;
    const valueStart = key.lastIndex;
    const valueEnd = secretValueEnd(text, valueStart);
    if (valueEnd === valueStart) continue;
    // Keep an already-redacted standalone `[secret]` header (`Authorization: [secret]`) intact,
    // while still consuming any placeholder-prefixed tail (`[secret]tail`) whole.
    if (valueEnd === valueStart + 8 && text.slice(valueStart, valueEnd) === '[secret]') continue;
    const openList = listPrefix?.trimStart().startsWith('(') ? '(' : '[';
    (chunks ??= []).push(
      text.slice(copiedUntil, match.index),
      pair
        ? `${openList}"[redacted-header]","[secret]"`
        : isQuotedKey
          ? `${listPrefix ?? ''}"[redacted-header]":"[secret]"`
          : `${listPrefix ?? ''}[redacted-header]=[secret]`
    );
    copiedUntil = valueEnd;
    key.lastIndex = valueEnd;
  }
  if (chunks === undefined) return text;
  chunks.push(text.slice(copiedUntil));
  return chunks.join('');
}

function scrubSentryHeaders(value: string): string {
  if (
    value.length < 7 ||
    (value.indexOf(':') === -1 && value.indexOf('=') === -1) ||
    !SECRET_HINT.test(value)
  ) {
    return value;
  }
  return value
    .replace(CookieHeader, '[secret]')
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
  const first = redactSensitive(scrubbed);
  const quoted = redactQuotedSecrets(first);
  // Skip the second pass ONLY when neither `redactSensitive` nor `redactQuotedSecrets` changed the
  // string (e.g. email replacement `[email]` can expose an adjacent word boundary before an IPv4).
  return first === scrubbed && quoted === first ? first : redactSensitive(quoted);
}

// Structured Sentry release fields (`Release.version`, `Event.release`, and `release` tags) use
// exact full-domain email redaction so hyphenated SemVer prereleases (`web@2.0.0-beta.rc-canary`,
// `web@2.0.0-beta.rc-`) stay reusable as release lookup keys while real email-shaped release
// strings (`person@1.2.3-beta.example.com`) are still scrubbed.
function projectReleaseVersion(value: string): string {
  const headersScrubbed = scrubSentryHeaders(value);
  const first = redactCredentials(headersScrubbed);
  const quoted = redactQuotedSecrets(first);
  const scrubbed =
    first === headersScrubbed && quoted === first ? first : redactCredentials(quoted);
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
  const OptionalInt = z.number().int().nullish().catch(undefined);

  const buildProjectRef = () => z.object({ id: Text, slug: Text, name: OptionalText });
  const buildProject = () =>
    buildProjectRef().extend({
      platform: OptionalText,
      status: OptionalText,
      dateCreated: OptionalText,
    });
  const buildIssue = () =>
    z.object({
      id: Text,
      shortId: Text,
      title: OptionalText,
      culprit: OptionalText,
      level: OptionalText,
      status: OptionalText,
      project: buildProjectRef().optional().catch(undefined),
      count: OptionalText,
      userCount: OptionalInt,
      firstSeen: OptionalText,
      lastSeen: OptionalText,
      permalink: OptionalText,
      metadata: z
        .object({
          type: OptionalText,
          value: OptionalText,
          filename: OptionalText,
          function: OptionalText,
        })
        .optional()
        .catch(undefined),
    });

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

  const buildRelease = () =>
    z
      .object({
        version: ReleaseVersionText,
        dateCreated: OptionalText,
        lastCommit: z.object({ id: Text }).nullish().catch(undefined),
        // Raw upstream release scope, checked then stripped: a release is visible only when
        // at least one of its projects is server-allowlisted. Missing scope fails closed.
        projects: z
          .array(z.object({ slug: z.string() }))
          .optional()
          .catch(undefined),
      })
      .transform(({ projects, ...release }) => {
        const inScope =
          projects?.some(project => isAllowedSentryProjectSlug(project.slug)) ?? false;
        const mixedScope =
          projects?.some(project => !isAllowedSentryProjectSlug(project.slug)) ?? false;
        return {
          ...release,
          lastCommit: mixedScope ? undefined : release.lastCommit,
          inScope,
        };
      });

  const buildEvent = () => {
    const Frame = z.object({
      filename: OptionalText,
      function: OptionalText,
      module: OptionalText,
      lineNo: OptionalInt,
      colNo: OptionalInt,
      inApp: z.boolean().nullish().catch(undefined),
    });

    const Exception = z.object({
      values: z.array(
        z.object({
          type: OptionalText,
          value: OptionalText,
          module: OptionalText,
          stacktrace: z
            .object({ frames: z.array(Frame) })
            .optional()
            .catch(undefined),
        })
      ),
    });

    const Stacktrace = z.object({ frames: z.array(Frame) });
    const Threads = z.object({
      values: z.array(
        z.object({
          crashed: z.boolean().nullish().catch(undefined),
          current: z.boolean().nullish().catch(undefined),
          stacktrace: z.unknown().optional(),
        })
      ),
    });
    // Sentry reports ids as strings on some endpoints and numbers on others; project both as text.
    const OptionalIdText = z
      .union([
        Text,
        z
          .number()
          .int()
          .transform(value => String(value)),
      ])
      .nullish()
      .catch(undefined);

    const Breadcrumbs = z.object({
      values: z.array(
        z.object({
          category: OptionalText,
          level: OptionalText,
          message: OptionalText,
          timestamp: OptionalText,
          type: OptionalText,
        })
      ),
    });

    const Message = z.object({ formatted: OptionalText, message: OptionalText });

    return z
      .object({
        eventID: Text,
        dateCreated: OptionalText,
        title: OptionalText,
        message: OptionalText,
        platform: OptionalText,
        release: z
          .union([
            ReleaseVersionText,
            z.object({ version: ReleaseVersionText }).transform(release => release.version),
          ])
          .nullish()
          .catch(undefined),
        environment: OptionalText,
        groupID: OptionalIdText,
        projectID: OptionalIdText,
        // Raw tags: allowed keys are checked before any projection of tag values (see above).
        tags: z.unknown().optional().catch(undefined),
        entries: z
          .array(z.object({ type: z.string(), data: z.unknown() }).nullable().catch(null))
          .optional()
          .catch(undefined),
      })
      .transform(({ entries, tags: rawTags, ...event }) => {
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
        if (entries !== undefined) {
          for (const item of entries) {
            if (item !== null && !firstEntry.has(item.type)) firstEntry.set(item.type, item.data);
          }
        }
        let message: z.infer<typeof Message> | undefined;
        if (!event.message && firstEntry.has('message')) {
          message = Message.safeParse(firstEntry.get('message')).data;
        }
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
      });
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
