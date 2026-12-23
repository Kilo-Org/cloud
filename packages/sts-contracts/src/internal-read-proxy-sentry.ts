import { z } from 'zod';
import { InternalReadProxyServiceErrorSchema } from './internal-read-proxy';
import internalReadProxyCliContract from './internal-read-proxy-cli';

export const SentryCursorSchema = z
  .string()
  .regex(new RegExp(internalReadProxyCliContract.cursors.sentry));
/**
 * Server-owned Sentry project allowlist for the fixed org: the IRP credential must never act as
 * an org-wide read key for caller-chosen projects. Every caller-supplied slug (issue list
 * filter, event get) and every upstream-resolved issue/event/release project is checked against
 * this list; projects outside it are filtered or answered `not_found`. Add a slug here (only
 * here) when a new Kilo project joins the org.
 */
export const INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS = [
  'kilocode-web',
  'kilo-app',
  'kilo-cloud-agent',
] as const;
export type InternalReadProxySentryAllowedProjectSlug =
  (typeof INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS)[number];
export function isAllowedSentryProjectSlug(
  slug: string
): slug is InternalReadProxySentryAllowedProjectSlug {
  return (INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS as readonly string[]).includes(slug);
}
export const SentryProjectSlugSchema = z.enum(INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS);
export const SentryIssueIdSchema = z.string().regex(/^\d{1,20}$/);
export const SentryShortIdSchema = z.string().regex(/^[A-Z0-9_-]{1,100}-[A-Z0-9]{1,24}$/);
export const SentryEventIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
export const SentryEnvironmentSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
export const SentryReleaseVersionSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+@-]{0,199}$/);

const Window = {
  environment: SentryEnvironmentSchema.optional(),
  start: z.iso.datetime().optional(),
  end: z.iso.datetime().optional(),
};
const SENTRY_WINDOW_MAX_DAYS = internalReadProxyCliContract.bounds.sentry.maxWindowDays;
const SENTRY_WINDOW_MAX_MS = SENTRY_WINDOW_MAX_DAYS * 24 * 60 * 60 * 1000;

function refineSentryWindow(
  value: {
    start?: string | undefined;
    end?: string | undefined;
    statsPeriod?: string | undefined;
  },
  ctx: z.RefinementCtx
): void {
  const hasStart = value.start !== undefined;
  const hasEnd = value.end !== undefined;
  if (hasStart !== hasEnd) {
    ctx.addIssue({
      code: 'custom',
      message: 'start and end must be provided together',
      path: [hasStart ? 'end' : 'start'],
    });
    return;
  }
  if (value.statsPeriod !== undefined && hasStart) {
    ctx.addIssue({
      code: 'custom',
      message: 'statsPeriod cannot be combined with start and end',
      path: ['statsPeriod'],
    });
  }
  if (hasStart && hasEnd) {
    const startMs = Date.parse(value.start as string);
    const endMs = Date.parse(value.end as string);
    if (!(endMs > startMs)) {
      ctx.addIssue({ code: 'custom', message: 'end must be after start', path: ['end'] });
    } else if (endMs - startMs > SENTRY_WINDOW_MAX_MS) {
      ctx.addIssue({
        code: 'custom',
        message: `start and end window exceeds ${SENTRY_WINDOW_MAX_DAYS} days`,
        path: ['end'],
      });
    }
  }
}

const Cursor = { cursor: SentryCursorSchema.optional() };
const Limit = {
  limit: z
    .number()
    .int()
    .min(internalReadProxyCliContract.bounds.sentry.minLimit)
    .max(internalReadProxyCliContract.bounds.sentry.maxLimit)
    .optional(),
};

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

// Reads the quoted segment opening at `start`; the closing quote must end the term (whitespace,
// ')', or EOF) so adjacent filters cannot hide. Backslashes cannot occur here: `isAllowedSentryQuery`
// rejects them before parsing.
function readQuotedSegment(
  query: string,
  start: number
): { segment: string; nextIndex: number } | null {
  let i = start + 1;
  while (i < query.length) {
    if (query[i] === '"') {
      const nextIndex = i + 1;
      const next = query[nextIndex];
      if (next !== undefined && !/\s/.test(next) && next !== ')') {
        return null;
      }
      return { segment: query.slice(start, nextIndex), nextIndex };
    }
    i += 1;
  }
  return null;
}

function parseSentryQueryTerms(query: string): string[] | null {
  const tokens: string[] = [];
  let i = 0;
  while (i < query.length) {
    const ch = query[i];
    if (ch === undefined) break;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push(ch);
      i += 1;
      continue;
    }
    if (ch === ')') {
      const next = query[i + 1];
      // Closing parentheses must end the group before whitespace, another `)`, or EOF.
      if (next !== undefined && !/\s/.test(next) && next !== ')') return null;
      tokens.push(ch);
      i += 1;
      continue;
    }
    // Standalone quoted strings are free-text search terms and are never allowed.
    if (ch === '"') return null;
    let token = '';
    let seenColon = false;
    while (i < query.length) {
      const next = query[i];
      if (next === undefined || /\s/.test(next) || next === ')') break;
      // Opening parentheses must be separated by whitespace or another `(`.
      if (next === '(') return null;
      if (next === '"') {
        // Quotes may open ONLY immediately after `key:`; reject mid-value or stray quotes.
        if (!seenColon || !token.endsWith(':')) return null;
        const quoted = readQuotedSegment(query, i);
        if (quoted === null) return null;
        token += quoted.segment;
        i = quoted.nextIndex;
        break;
      }
      if (next === ':') seenColon = true;
      token += next;
      i += 1;
    }
    if (token.length > 0) tokens.push(token);
  }
  return tokens;
}

function isAllowedSentryQueryTerm(raw: string): boolean {
  if (raw.startsWith('"') || raw.startsWith('+')) return false;
  let stripped = raw;
  const first = stripped[0];
  if (first === '-' || first === '!') {
    stripped = stripped.slice(1);
    const next = stripped[0];
    if (next === undefined || next === '-' || next === '!' || next === '+') return false;
  }
  const colon = stripped.indexOf(':');
  if (colon <= 0) return false;
  const key = stripped.slice(0, colon).toLowerCase();
  const value = stripped.slice(colon + 1);
  if (value.length === 0 || value === '""') return false;
  if (
    (value.includes('[') || value.includes(']')) &&
    !/^\[[^[\]":,]+(?:,[^[\]":,]+)*\]$/.test(value)
  ) {
    return false;
  }
  if (key === 'has') {
    const target = value.replace(/^"|"$/g, '').toLowerCase();
    return target.length > 0 && Object.hasOwn(SENTRY_ALLOWED_QUERY_KEYS, target);
  }
  return Object.hasOwn(SENTRY_ALLOWED_QUERY_KEYS, key);
}

export function isAllowedSentryQuery(query: string): boolean {
  // Reject backslashes outright so no escape-grammar differential with Sentry's parser can hide a key.
  if (query.includes('\\')) return false;
  const tokens = parseSentryQueryTerms(query);
  if (tokens === null) return false;
  if (tokens.length === 0) return true;
  let depth = 0;
  let expectTerm = true;
  for (const raw of tokens) {
    if (raw === '(') {
      depth += 1;
      expectTerm = true;
      continue;
    }
    if (raw === ')') {
      if (expectTerm || depth === 0) return false;
      depth -= 1;
      continue;
    }
    if (raw === 'OR' || raw === 'AND') {
      if (expectTerm) return false;
      expectTerm = true;
      continue;
    }
    // Adjacent structured filters are implicit AND in Sentry's query grammar.
    if (!isAllowedSentryQueryTerm(raw)) return false;
    expectTerm = false;
  }
  return depth === 0 && !expectTerm;
}
export const SentryProjectsListRequestSchema = z.strictObject(Cursor);
export const SentryIssuesSortSchema = z.enum(['date', 'new', 'priority', 'freq', 'user']);
export const SentryIssuesListRequestSchema = z
  .strictObject({
    project: SentryProjectSlugSchema.optional(),
    query: z
      .string()
      .max(512)
      .refine(isAllowedSentryQuery, 'Sentry query uses a disallowed filter key')
      .optional(),
    sort: SentryIssuesSortSchema.optional(),
    statsPeriod: z.enum(['1h', '24h', '7d', '14d', '30d', '90d']).optional(),
    ...Window,
    ...Cursor,
    ...Limit,
  })
  .superRefine(refineSentryWindow);

export const SentryIssuesGetRequestSchema = z.union([
  z.strictObject({ issueId: SentryIssueIdSchema }),
  z.strictObject({ shortId: SentryShortIdSchema }),
]);
export const SentryIssuesEventsRequestSchema = z
  .strictObject({
    issueId: SentryIssueIdSchema,
    ...Window,
    full: z.boolean().optional(),
    ...Cursor,
    ...Limit,
  })
  .superRefine(refineSentryWindow);
export const SentryEventsGetRequestSchema = z.strictObject({
  project: SentryProjectSlugSchema,
  eventId: SentryEventIdSchema,
});
export const SentryReleasesGetRequestSchema = z.strictObject({
  version: SentryReleaseVersionSchema,
});

export const SentryStatsCategorySchema = z.enum([
  'error',
  'transaction',
  'replay',
  'attachment',
  'profile',
]);
export const SentryStatsGetRequestSchema = z.strictObject({
  statsPeriod: z.enum(['1h', '24h', '7d', '14d', '30d', '90d']).default('30d'),
  category: SentryStatsCategorySchema.default('error'),
});
export const SentryStatsRowSchema = z.strictObject({
  project: z.string(),
  category: z.string(),
  outcome: z.string(),
  quantity: z.number().finite().nonnegative(),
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
  groupID: OptionalText,
  projectID: OptionalText,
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
  stacktrace: z.strictObject({ frames: z.array(SentryFrameSchema) }).optional(),
  threads: z
    .array(
      z.strictObject({
        crashed: z.boolean().nullable().optional(),
        current: z.boolean().nullable().optional(),
        stacktrace: z.strictObject({ frames: z.array(SentryFrameSchema) }).optional(),
      })
    )
    .optional(),
});

export const SentryReleaseProjectionSchema = z.strictObject({
  version: z.string(),
  dateCreated: OptionalText,
  lastCommit: z.strictObject({ id: z.string() }).nullable().optional(),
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
  z.strictObject({ ...Ok, release: SentryReleaseProjectionSchema }),
  z.strictObject({
    ...Ok,
    rowCount: z.number().int().nonnegative(),
    stats: z.array(SentryStatsRowSchema),
  }),
  InternalReadProxyServiceErrorSchema,
]);
export type InternalReadProxySentryResult = z.infer<typeof InternalReadProxySentryResultSchema>;
