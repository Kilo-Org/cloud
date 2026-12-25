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
    while (i < query.length) {
      const ch = query[i];
      if (ch === undefined || !(/\s/.test(ch) || ch === '(' || ch === ')')) break;
      i += 1;
    }
    if (i >= query.length) break;
    if (query[i] === '"') {
      const quoted = readQuotedSegment(query, i);
      if (quoted === null) return null;
      tokens.push(quoted.segment);
      i = quoted.nextIndex;
      continue;
    }
    let token = '';
    let seenColon = false;
    while (i < query.length) {
      const ch = query[i];
      if (ch === undefined || /\s/.test(ch) || ch === '(' || ch === ')') break;
      if (ch === '"') {
        // Quotes may open ONLY immediately after `key:`; reject mid-value or stray quotes.
        if (!seenColon || !token.endsWith(':')) return null;
        const quoted = readQuotedSegment(query, i);
        if (quoted === null) return null;
        token += quoted.segment;
        i = quoted.nextIndex;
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
  // Printable ASCII only: Sentry's Python parser also splits on U+001C-U+001F and U+0085, which
  // JavaScript's `\s` does not match, so one term here could hide a second key there.
  if (!/^[\x20-\x7e]*$/.test(query)) return false;
  // Reject backslashes outright so no escape-grammar differential with Sentry's parser can hide a key.
  if (query.includes('\\')) return false;
  const tokens = parseSentryQueryTerms(query);
  if (tokens === null) return false;
  for (let index = 0; index < tokens.length; index += 1) {
    const raw = tokens[index];
    if (raw === undefined) return false;
    if (raw === 'AND' || raw === 'OR') {
      const previous = tokens[index - 1];
      const next = tokens[index + 1];
      if (
        previous === undefined ||
        next === undefined ||
        previous === 'AND' ||
        previous === 'OR' ||
        next === 'AND' ||
        next === 'OR'
      ) {
        return false;
      }
      continue;
    }
    // Standalone quoted strings and unquoted colon-free terms are free-text searches. Sentry
    // evaluates them against unredacted issue and event text before response scrubbing.
    if (raw.startsWith('"')) return false;
    const stripped = raw.replace(/^[!+-]+/, '');
    const colon = stripped.indexOf(':');
    if (colon === -1) return false;
    const key = stripped.slice(0, colon).toLowerCase();
    if (key.length === 0) return false;
    const value = stripped.slice(colon + 1);
    if (value.length === 0) return false;
    if (
      (value.includes('[') || value.includes(']')) &&
      !/^\[(?:[^[\]":,]+(?:,[^[\]":,]+)*)?\]$/.test(value)
    ) {
      return false;
    }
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

export type SentryProjectionMode = 'strict' | 'lenient';

export interface SentryProjectionSchemaConfig<
  Text extends z.ZodTypeAny = z.ZodTypeAny,
  OptionalText extends z.ZodTypeAny = z.ZodTypeAny,
  OptionalInt extends z.ZodTypeAny = z.ZodTypeAny,
  OptionalBoolean extends z.ZodTypeAny = z.ZodTypeAny,
  ReleaseText extends z.ZodTypeAny = Text,
  EventRelease extends z.ZodTypeAny = OptionalText,
  GroupID extends z.ZodTypeAny = OptionalText,
  ProjectID extends z.ZodTypeAny = OptionalText,
  Tags extends z.ZodTypeAny | undefined = undefined,
> {
  mode: SentryProjectionMode;
  text: Text;
  releaseText?: ReleaseText;
  optionalText: OptionalText;
  optionalInt: OptionalInt;
  optionalBoolean: OptionalBoolean;
  eventRelease?: EventRelease;
  groupID?: GroupID;
  projectID?: ProjectID;
  tags?: Tags;
}

/**
 * Canonical Sentry response projection shapes. Strict contracts and the lenient upstream server
 * projections both derive from this builder so the wire contract and the server projection cannot
 * drift: strict mode emits strict objects for unknown-key rejection, while lenient mode strips
 * unknown upstream keys and lets callers supply `.catch(undefined)` field schemas.
 */
export function buildSentryProjectionSchemas<
  Text extends z.ZodTypeAny,
  OptionalText extends z.ZodTypeAny,
  OptionalInt extends z.ZodTypeAny,
  OptionalBoolean extends z.ZodTypeAny,
  ReleaseText extends z.ZodTypeAny = Text,
  EventRelease extends z.ZodTypeAny = OptionalText,
  GroupID extends z.ZodTypeAny = OptionalText,
  ProjectID extends z.ZodTypeAny = OptionalText,
  Tags extends z.ZodTypeAny | undefined = undefined,
>(
  config: SentryProjectionSchemaConfig<
    Text,
    OptionalText,
    OptionalInt,
    OptionalBoolean,
    ReleaseText,
    EventRelease,
    GroupID,
    ProjectID,
    Tags
  >
) {
  const object = <Shape extends z.ZodRawShape>(shape: Shape): z.ZodObject<Shape> =>
    config.mode === 'strict' ? z.strictObject(shape) : z.object(shape);
  const optionalSchema = <Schema extends z.ZodTypeAny>(schema: Schema) =>
    config.mode === 'strict' ? schema.optional() : schema.optional().catch(undefined);
  const nullableOptionalSchema = <Schema extends z.ZodTypeAny>(schema: Schema) =>
    config.mode === 'strict' ? schema.nullable().optional() : schema.nullish().catch(undefined);

  const buildProjectRef = () =>
    object({
      id: config.text,
      slug: config.text,
      name: config.optionalText,
    });
  let projectRefSchema: ReturnType<typeof buildProjectRef> | undefined;
  const getProjectRef = () => (projectRefSchema ??= buildProjectRef());

  const buildProject = () =>
    object({
      ...getProjectRef().shape,
      platform: config.optionalText,
      status: config.optionalText,
      dateCreated: config.optionalText,
    });
  let projectSchema: ReturnType<typeof buildProject> | undefined;
  const getProject = () => (projectSchema ??= buildProject());

  const buildIssue = () =>
    object({
      id: config.text,
      shortId: config.text,
      title: config.optionalText,
      culprit: config.optionalText,
      level: config.optionalText,
      status: config.optionalText,
      project: optionalSchema(getProjectRef()),
      count: config.optionalText,
      userCount: config.optionalInt,
      firstSeen: config.optionalText,
      lastSeen: config.optionalText,
      permalink: config.optionalText,
      metadata: optionalSchema(
        object({
          type: config.optionalText,
          value: config.optionalText,
          filename: config.optionalText,
          function: config.optionalText,
        })
      ),
    });
  let issueSchema: ReturnType<typeof buildIssue> | undefined;
  const getIssue = () => (issueSchema ??= buildIssue());

  const buildTag = () => object({ key: SentryTagKeySchema, value: config.text });
  let tagSchema: ReturnType<typeof buildTag> | undefined;
  const getTag = () => (tagSchema ??= buildTag());

  const buildFrame = () =>
    object({
      filename: config.optionalText,
      function: config.optionalText,
      module: config.optionalText,
      lineNo: config.optionalInt,
      colNo: config.optionalInt,
      inApp: config.optionalBoolean,
    });
  let frameSchema: ReturnType<typeof buildFrame> | undefined;
  const getFrame = () => (frameSchema ??= buildFrame());

  const buildStacktrace = () => object({ frames: z.array(getFrame()) });
  let stacktraceSchema: ReturnType<typeof buildStacktrace> | undefined;
  const getStacktrace = () => (stacktraceSchema ??= buildStacktrace());

  const buildException = () =>
    object({
      values: z.array(
        object({
          type: config.optionalText,
          value: config.optionalText,
          module: config.optionalText,
          stacktrace: optionalSchema(getStacktrace()),
        })
      ),
    });
  let exceptionSchema: ReturnType<typeof buildException> | undefined;
  const getException = () => (exceptionSchema ??= buildException());

  const buildBreadcrumb = () =>
    object({
      category: config.optionalText,
      level: config.optionalText,
      message: config.optionalText,
      timestamp: config.optionalText,
      type: config.optionalText,
    });
  let breadcrumbSchema: ReturnType<typeof buildBreadcrumb> | undefined;
  const getBreadcrumb = () => (breadcrumbSchema ??= buildBreadcrumb());

  const buildThread = () =>
    object({
      crashed: config.optionalBoolean,
      current: config.optionalBoolean,
      stacktrace: optionalSchema(getStacktrace()),
    });
  let threadSchema: ReturnType<typeof buildThread> | undefined;
  const getThread = () => (threadSchema ??= buildThread());

  const buildRelease = () =>
    object({
      version: config.releaseText ?? config.text,
      dateCreated: config.optionalText,
      lastCommit: nullableOptionalSchema(object({ id: config.text })),
    });
  let releaseSchema: ReturnType<typeof buildRelease> | undefined;
  const getRelease = () => (releaseSchema ??= buildRelease());

  const buildEventBaseShape = () => ({
    eventID: config.text,
    dateCreated: config.optionalText,
    title: config.optionalText,
    message: config.optionalText,
    platform: config.optionalText,
    release: config.eventRelease ?? config.optionalText,
    environment: config.optionalText,
    groupID: config.groupID ?? config.optionalText,
    projectID: config.projectID ?? config.optionalText,
    tags: config.tags ?? optionalSchema(z.array(getTag())),
  });

  const buildEvent = () =>
    object({
      ...buildEventBaseShape(),
      exception: optionalSchema(getException()),
      breadcrumbs: optionalSchema(z.array(getBreadcrumb())),
      stacktrace: optionalSchema(getStacktrace()),
      threads: optionalSchema(z.array(getThread())),
    });
  let eventSchema: ReturnType<typeof buildEvent> | undefined;
  const getEvent = () => (eventSchema ??= buildEvent());

  return {
    get ProjectRef() {
      return getProjectRef();
    },
    get Project() {
      return getProject();
    },
    get Issue() {
      return getIssue();
    },
    get Release() {
      return getRelease();
    },
    get Frame() {
      return getFrame();
    },
    get Stacktrace() {
      return getStacktrace();
    },
    get Exception() {
      return getException();
    },
    get Breadcrumb() {
      return getBreadcrumb();
    },
    get Thread() {
      return getThread();
    },
    get EventBaseShape() {
      return buildEventBaseShape();
    },
    get Event() {
      return getEvent();
    },
  };
}

const OptionalText = z.string().nullable().optional();
const OptionalInt = z.number().int().nullable().optional();

const strictSentryProjections = buildSentryProjectionSchemas({
  mode: 'strict' as const,
  text: z.string(),
  optionalText: OptionalText,
  optionalInt: OptionalInt,
  optionalBoolean: z.boolean().nullable().optional(),
});

export const SentryProjectProjectionSchema = strictSentryProjections.Project;

export const SentryIssueProjectionSchema = strictSentryProjections.Issue;

export const SentryEventProjectionSchema = strictSentryProjections.Event;

export const SentryReleaseProjectionSchema = strictSentryProjections.Release;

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
