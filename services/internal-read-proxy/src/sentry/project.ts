import { SentryTagKeySchema } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { redactSensitive } from '../upstream';

// For free text, the primary boundary is Sentry's `sendDefaultPii: false` and server-side data
// scrubbers. This projection drops structured request/user/contexts and source context, and
// scrubs known credentials, IPs, emails, and cookies as defense in depth.
const Email =
  /(?<![\p{L}\p{N}\p{M}._%+-])[\p{L}\p{N}\p{M}._%+-]+(?:@|%40)[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)*/gu;
const CookieHeader = /\b(?:cookie|set-cookie)[ \t]*[:=][^\r\n]*/gi;
const CredentialHeader = /\b(?:x-api-key|x-auth-token)[ \t]*[:=][^\r\n;]*/gi;
const AuthorizationHeader = /\b(?:proxy-)?authorization[ \t]*:[^\r\n]+/gi;

function secretValueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === undefined) return start;
  if (first === '[' || first === '"' || first === "'") {
    let quote: string | undefined;
    let depth = 0;
    for (let cursor = start; cursor < text.length; cursor++) {
      const char = text[cursor];
      if (quote !== undefined) {
        if (char === '\r' || char === '\n') return cursor;
        if (char === '\\' && text[cursor + 1] !== '\r' && text[cursor + 1] !== '\n') cursor++;
        else if (char === quote) {
          if (depth === 0) return cursor + 1;
          quote = undefined;
        }
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '[') {
        depth++;
      } else if (char === ']') {
        if (--depth === 0) return cursor + 1;
      }
    }
    return text.length;
  }
  // Unquoted scalar credential value (e.g. `token: abc123`, `token: Bearer abc123`, or `('cookie', raw)`).
  const scanToken = (from: number): number => {
    let pos = from;
    while (pos < text.length) {
      const char = text[pos];
      if (
        char === '\r' ||
        char === '\n' ||
        char === ',' ||
        char === '}' ||
        char === ']' ||
        char === ')' ||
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
  '[a-z0-9_-]{0,32}(?:api_?key|access_?token|refresh_?token|client_?secret|private_?key|auth_?token|password|passwd|secret|token|cookie|set-cookie|proxy-authorization|authorization|x-api-key|x-auth-token)';

function redactQuotedSecrets(text: string): string {
  const key = new RegExp(
    `([\\[(]\\s*)?(?:(["'])(${SECRET_KEY_NAMES})\\2|\\b(${SECRET_KEY_NAMES})\\b)\\s*([:,=])\\s*`,
    'gi'
  );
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
    if (text.slice(valueStart, valueStart + 8) === '[secret]') continue;
    const valueEnd = secretValueEnd(text, valueStart);
    if (valueEnd === valueStart) continue;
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

function isRealEmailDomain(domain: string, encodedAt: boolean): boolean {
  if (encodedAt) return /\p{L}/u.test(domain);
  const lower = domain.toLowerCase();
  if (lower === 'localhost') return true;
  const lastDot = domain.lastIndexOf('.');
  if (lastDot <= 0) return false;
  const tld = domain.slice(lastDot + 1);
  // Require a letter-only 2+ char TLD (or `localhost`) for literal `@` so SHA-256 releases like
  // `cloud-agent-wrapper@<hex>` and semver prereleases like `web@2.0.0-beta.1` stay intact.
  return /^\p{L}{2,}$/u.test(tld);
}

/**
 * Redacts email-shaped substrings (real domains only, per `isRealEmailDomain`) to `[email]`.
 * Semver/SHA release identifiers containing `@` keep their shape. Shared with the audit preview
 * redaction in `./routes` so an email-shaped release version never lands verbatim in an audit row.
 */
export function redactEmailAddresses(value: string): string {
  return value.replace(Email, address => {
    const at = address.indexOf('@');
    const encodedAt = at === -1;
    const domain = address.slice(encodedAt ? address.lastIndexOf('%40') + 3 : at + 1);
    return isRealEmailDomain(domain, encodedAt) ? '[email]' : address;
  });
}

const Text = z
  .string()
  .transform(value =>
    redactEmailAddresses(
      redactSensitive(
        redactQuotedSecrets(
          redactSensitive(
            value
              .replace(CookieHeader, '[secret]')
              .replace(CredentialHeader, '[secret]')
              .replace(AuthorizationHeader, 'Authorization: [secret]')
          )
        )
      )
    )
  );
const OptionalText = Text.nullish().catch(undefined);
const OptionalInt = z.number().int().nullish().catch(undefined);

const ProjectRef = z.object({ id: Text, slug: Text, name: OptionalText });

export const Project = ProjectRef.extend({
  platform: OptionalText,
  status: OptionalText,
  dateCreated: OptionalText,
});

export const Issue = z.object({
  id: Text,
  shortId: Text,
  title: OptionalText,
  culprit: OptionalText,
  level: OptionalText,
  status: OptionalText,
  project: ProjectRef.optional().catch(undefined),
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

const Issues = z.array(Issue);

export function projectIssues(project: string | undefined) {
  if (project === undefined) return Issues;
  return z.preprocess(
    value =>
      Array.isArray(value)
        ? value.filter(
            (issue: unknown) =>
              issue !== null &&
              typeof issue === 'object' &&
              'project' in issue &&
              issue.project !== null &&
              typeof issue.project === 'object' &&
              'slug' in issue.project &&
              issue.project.slug === project
          )
        : value,
    Issues
  );
}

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
      stacktrace: Stacktrace.optional().catch(undefined),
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

export const Release = z.object({
  version: Text,
  dateCreated: OptionalText,
  lastCommit: z.object({ id: Text }).nullish().catch(undefined),
});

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
const Tag = z.object({ key: Text.pipe(SentryTagKeySchema), value: Text });

export const Event = z
  .object({
    eventID: Text,
    dateCreated: OptionalText,
    title: OptionalText,
    message: OptionalText,
    platform: OptionalText,
    release: z
      .union([Text, z.object({ version: Text }).transform(release => release.version)])
      .nullish()
      .catch(undefined),
    environment: OptionalText,
    groupID: OptionalIdText,
    projectID: OptionalIdText,
    tags: z
      .array(Tag.nullable().catch(null))
      .transform(tags => tags.filter(tag => tag !== null))
      .optional()
      .catch(undefined),
    entries: z
      .array(z.object({ type: z.string(), data: z.unknown() }).nullable().catch(null))
      .optional()
      .catch(undefined),
  })
  .transform(({ entries, ...event }) => {
    const entry = (type: string): unknown => entries?.find(item => item?.type === type)?.data;
    const tag = (key: string) => event.tags?.find(item => item.key === key)?.value;
    const message = event.message ? undefined : Message.safeParse(entry('message')).data;
    return {
      ...event,
      message: event.message || message?.formatted || message?.message || event.message,
      release: event.release ?? tag('release'),
      environment: event.environment ?? tag('environment'),
      exception: Exception.safeParse(entry('exception')).data,
      breadcrumbs: Breadcrumbs.safeParse(entry('breadcrumbs')).data?.values,
      stacktrace: Stacktrace.safeParse(entry('stacktrace')).data,
      threads: Threads.safeParse(entry('threads')).data?.values.filter(
        thread => thread.crashed === true || thread.current === true
      ),
    };
  });
