import { z } from 'zod';
import { InternalReadProxyServiceErrorSchema } from './internal-read-proxy';

export const SentryCursorSchema = z.string().regex(/^\d{1,20}:\d{1,20}:[01]$/);
export const SentryProjectSlugSchema = z.string().regex(/^(?![+-]?\d+$)[a-z0-9_-]{1,100}$/);
export const SentryIssueIdSchema = z.string().regex(/^\d{1,20}$/);
export const SentryShortIdSchema = z.string().regex(/^[A-Z0-9_-]{1,100}-[A-Z0-9]{1,24}$/);
export const SentryEventIdSchema = z.string().regex(/^[0-9a-f]{32}$/);

const Cursor = { cursor: SentryCursorSchema.optional() };
const Limit = { limit: z.number().int().min(1).max(100).optional() };

const SENTRY_ALLOWED_QUERY_KEYS: Readonly<Record<string, true>> = {
  is: true,
  level: true,
  environment: true,
  release: true,
  firstseen: true,
  lastseen: true,
  age: true,
  times_seen: true,
  'error.type': true,
  'error.handled': true,
  transaction: true,
  browser: true,
  'browser.name': true,
  os: true,
  'os.name': true,
  runtime: true,
  'runtime.name': true,
  handled: true,
  mechanism: true,
};

function parseSentryQueryTerms(query: string): string[] | null {
  const tokens: string[] = [];
  let i = 0;
  while (i < query.length) {
    while (i < query.length && (/\s/.test(query[i]) || query[i] === '(' || query[i] === ')')) {
      i += 1;
    }
    if (i >= query.length) break;
    if (query[i] === '"') {
      let token = '"';
      i += 1;
      let closed = false;
      while (i < query.length) {
        const ch = query[i];
        token += ch;
        if (ch === '\\' && i + 1 < query.length) {
          i += 1;
          token += query[i];
        } else if (ch === '"') {
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      if (!closed) return null;
      // Closing quote must end the term (whitespace, ')', or EOF) so adjacent filters cannot hide.
      if (i < query.length && !/\s/.test(query[i]) && query[i] !== ')') return null;
      tokens.push(token);
      continue;
    }
    let token = '';
    let seenColon = false;
    while (i < query.length) {
      const ch = query[i];
      if (/\s/.test(ch) || ch === '(' || ch === ')') break;
      if (ch === '"') {
        // Quotes may open ONLY immediately after `key:`; reject mid-value or stray quotes.
        if (!seenColon || !token.endsWith(':')) return null;
        token += ch;
        i += 1;
        let closed = false;
        while (i < query.length) {
          const qch = query[i];
          token += qch;
          if (qch === '\\' && i + 1 < query.length) {
            i += 1;
            token += query[i];
          } else if (qch === '"') {
            closed = true;
            i += 1;
            break;
          }
          i += 1;
        }
        if (!closed) return null;
        if (i < query.length && !/\s/.test(query[i]) && query[i] !== ')') return null;
        break;
      }
      if (ch === ':') seenColon = true;
      token += ch;
      i += 1;
    }
    if (token.length > 0) tokens.push(token);
  }
  return tokens;
}

export function isAllowedSentryQuery(query: string): boolean {
  // Reject backslashes outright so no escape-grammar differential with Sentry's parser can hide a key.
  if (query.includes('\\')) return false;
  const tokens = parseSentryQueryTerms(query);
  if (tokens === null) return false;
  for (const raw of tokens) {
    if (raw.startsWith('"')) continue;
    const stripped = raw.replace(/^[!+-]+/, '');
    const colon = stripped.indexOf(':');
    if (colon === -1) continue;
    const key = stripped.slice(0, colon).toLowerCase();
    if (key.length === 0) return false;
    if (key === 'has') {
      const target = stripped
        .slice(colon + 1)
        .replace(/^"|"$/g, '')
        .toLowerCase();
      if (!Object.hasOwn(SENTRY_ALLOWED_QUERY_KEYS, target)) return false;
      continue;
    }
    if (!Object.hasOwn(SENTRY_ALLOWED_QUERY_KEYS, key)) return false;
  }
  return true;
}
export const SentryProjectsListRequestSchema = z.strictObject(Cursor);
export const SentryIssuesListRequestSchema = z.strictObject({
  project: SentryProjectSlugSchema.optional(),
  query: z
    .string()
    .max(512)
    .refine(isAllowedSentryQuery, 'Sentry query uses a disallowed filter key')
    .optional(),
  statsPeriod: z.enum(['1h', '24h', '7d', '14d', '30d', '90d']).optional(),
  ...Cursor,
  ...Limit,
});
export const SentryIssuesGetRequestSchema = z.union([
  z.strictObject({ issueId: SentryIssueIdSchema }),
  z.strictObject({ shortId: SentryShortIdSchema }),
]);
export const SentryIssuesEventsRequestSchema = z.strictObject({
  issueId: SentryIssueIdSchema,
  ...Cursor,
  ...Limit,
});
export const SentryEventsGetRequestSchema = z.strictObject({
  project: SentryProjectSlugSchema,
  eventId: SentryEventIdSchema,
});

const OptionalText = z.string().nullable().optional();
const OptionalInt = z.number().int().nullable().optional();
const ProjectRefSchema = z.strictObject({ id: z.string(), slug: z.string(), name: OptionalText });

export const SentryProjectProjectionSchema = ProjectRefSchema.extend({
  platform: OptionalText,
  status: OptionalText,
  dateCreated: OptionalText,
});

export const SentryIssueProjectionSchema = z.strictObject({
  id: z.string(),
  shortId: z.string(),
  title: OptionalText,
  culprit: OptionalText,
  level: OptionalText,
  status: OptionalText,
  project: ProjectRefSchema.optional(),
  count: OptionalText,
  userCount: OptionalInt,
  firstSeen: OptionalText,
  lastSeen: OptionalText,
  permalink: OptionalText,
  metadata: z
    .strictObject({
      type: OptionalText,
      value: OptionalText,
      filename: OptionalText,
      function: OptionalText,
    })
    .optional(),
});

export const SentryTagKeySchema = z.enum([
  'environment',
  'release',
  'level',
  'transaction',
  'browser',
  'browser.name',
  'os',
  'os.name',
  'runtime',
  'runtime.name',
  'handled',
  'mechanism',
]);

const SentryFrameSchema = z.strictObject({
  filename: OptionalText,
  function: OptionalText,
  module: OptionalText,
  lineNo: OptionalInt,
  colNo: OptionalInt,
  inApp: z.boolean().nullable().optional(),
});

export const SentryEventProjectionSchema = z.strictObject({
  eventID: z.string(),
  dateCreated: OptionalText,
  title: OptionalText,
  message: OptionalText,
  platform: OptionalText,
  release: OptionalText,
  environment: OptionalText,
  tags: z.array(z.strictObject({ key: SentryTagKeySchema, value: z.string() })).optional(),
  exception: z
    .strictObject({
      values: z.array(
        z.strictObject({
          type: OptionalText,
          value: OptionalText,
          module: OptionalText,
          stacktrace: z.strictObject({ frames: z.array(SentryFrameSchema) }).optional(),
        })
      ),
    })
    .optional(),
  breadcrumbs: z
    .array(
      z.strictObject({
        category: OptionalText,
        level: OptionalText,
        message: OptionalText,
        timestamp: OptionalText,
        type: OptionalText,
      })
    )
    .optional(),
});

const Ok = { status: z.literal('ok'), durationMs: z.number().int().nonnegative() };
const Page = {
  ...Ok,
  nextCursor: SentryCursorSchema.nullable(),
  rowCount: z.number().int().nonnegative(),
};

export const InternalReadProxySentryResultSchema = z.union([
  z.strictObject({ ...Page, projects: z.array(SentryProjectProjectionSchema) }),
  z.strictObject({ ...Page, issues: z.array(SentryIssueProjectionSchema) }),
  z.strictObject({ ...Ok, issue: SentryIssueProjectionSchema }),
  z.strictObject({ ...Page, events: z.array(SentryEventProjectionSchema) }),
  z.strictObject({ ...Ok, event: SentryEventProjectionSchema }),
  InternalReadProxyServiceErrorSchema,
]);
export type InternalReadProxySentryResult = z.infer<typeof InternalReadProxySentryResultSchema>;
