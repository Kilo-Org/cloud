import {
  INTERNAL_READ_PROXY_PATHS,
  INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS,
  InternalReadProxyAuditTargetSchema,
  isAllowedSentryProjectSlug,
  SentryEventsGetRequestSchema,
  SentryIssuesEventsRequestSchema,
  SentryIssuesGetRequestSchema,
  SentryIssuesListRequestSchema,
  SentryProjectsListRequestSchema,
  SentryReleasesGetRequestSchema,
  SentryStatsGetRequestSchema,
  type InternalReadProxyOperation,
  type InternalReadProxySentryResult,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import { encodeRouteOutput, type ProxyRoute, type ProxyRouteDefinition } from '../routes';
import { sha256Hex } from '../token-ledger';
import {
  hasCredentialPrefix,
  redactSensitive,
  UPSTREAM_UNAVAILABLE,
  utf8ByteLength,
} from '../upstream';
import {
  connectSentry,
  connectSentryArray,
  encodeSentryArrayResponse,
  lookupSentryJson,
  parseSentryJson,
  prepareSentryRequests,
  readSentryResponse,
  SENTRY_FULL_UPSTREAM_MAX_BYTES,
  SENTRY_MAX_BYTES,
  SENTRY_ORG,
  type SentryResponseMetadata,
} from './client';
import { createSentryProjections, type SentryIssueProjection } from './project';

const ORGANIZATION = ['organizations', SENTRY_ORG];
// Sentry project slugs also require a leading alphanumeric so `_foo`/`-foo` fall back to `org`.
const SentryAuditTargetSchema = InternalReadProxyAuditTargetSchema.regex(/^[a-z0-9]/);

// Even a syntactically valid slug or short ID can start with a credential prefix.
function auditId(value: string): string {
  if (hasCredentialPrefix(value)) return '[secret]';
  // Email-shaped values (a release version may be one) must not land verbatim in the preview;
  // semver/SHA release identifiers keep their shape via the shared real-domain rule.
  return redactSensitive(value);
}

type SentryOperation = InternalReadProxyOperation<'sentry'>;
type AuditFields = {
  project?: string;
  issueId?: string;
  shortId?: string;
  eventId?: string;
  cursor?: string;
  query?: string;
  sort?: string;
  statsPeriod?: string;
  category?: string;
  limit?: number;
  environment?: string;
  start?: string;
  end?: string;
  full?: boolean;
  version?: string;
};

const SentryStatsV2UpstreamSchema = z.object({
  groups: z
    .array(
      z.object({
        by: z
          .object({
            project: z.union([z.number(), z.string()]).optional(),
            category: z.string().optional(),
            outcome: z.string().optional(),
          })
          .optional(),
        totals: z
          .object({
            'sum(quantity)': z.number().finite().nonnegative().optional(),
          })
          .optional(),
      })
    )
    .optional(),
});

async function sentryAuditMetadata(operation: SentryOperation, body: AuditFields) {
  const {
    project,
    issueId,
    shortId,
    eventId,
    query,
    sort,
    environment,
    start,
    end,
    full,
    version,
  } = body;
  const preview: string[] = [operation];
  if (project !== undefined) preview.push(`project=${auditId(project)}`);
  if (issueId !== undefined) preview.push(`issueId=${auditId(issueId)}`);
  if (shortId !== undefined) preview.push(`shortId=${auditId(shortId)}`);
  if (eventId !== undefined) preview.push(`eventId=${auditId(eventId)}`);
  if (environment !== undefined) preview.push(`environment=${auditId(environment)}`);
  if (sort !== undefined) preview.push(`sort=${sort}`);
  if (operation === 'stats.get') {
    if (body.category !== undefined) preview.push(`category=${body.category}`);
    if (body.statsPeriod !== undefined) preview.push(`statsPeriod=${body.statsPeriod}`);
  }
  // Caller-supplied release strings are never recorded raw in the preview (a release-shaped
  // PAT/bot key must not reach audit text); the request hash still binds the exact value.
  if (version !== undefined) preview.push('version=?');
  if (query !== undefined) preview.push('query=?');
  const request = JSON.stringify({
    operation,
    project,
    issueId,
    shortId,
    eventId,
    sort,
    statsPeriod: body.statsPeriod,
    category: body.category,
    cursor: body.cursor,
    limit: body.limit,
    query,
    hasQuery: Boolean(query),
    environment,
    start,
    end,
    full,
    version,
  });

  const target =
    project === undefined ? undefined : SentryAuditTargetSchema.safeParse(auditId(project)).data;
  return {
    requestSha256: await sha256Hex(request),
    requestLength: utf8ByteLength(request),
    requestPreview: preview.join(' '),
    target: target ?? 'org',
  };
}

export type SentryStatsProjectIdCacheValue =
  | { id: string; slug: string }
  | { id: null; slug: null };

type SentryStatsProjectIdCacheEntry = {
  org: string;
  slug: string;
  value: SentryStatsProjectIdCacheValue;
  expiresAt: number;
};

const SENTRY_STATS_PROJECT_ID_CACHE_MAX_ENTRIES = 64;
export const SENTRY_STATS_PROJECT_ID_CACHE_TTL_MS = 5 * 60 * 1000;

export class SentryStatsProjectIdCache {
  private readonly entries = new Map<string, SentryStatsProjectIdCacheEntry>();
  private generation = 0;

  constructor(
    private readonly maxEntries: number = SENTRY_STATS_PROJECT_ID_CACHE_MAX_ENTRIES,
    private readonly ttlMs: number = SENTRY_STATS_PROJECT_ID_CACHE_TTL_MS,
    private readonly now: () => number = () => Date.now()
  ) {}

  private key(org: string, slug: string): string {
    return `${org}\u0000${slug}`;
  }

  snapshotGeneration(): number {
    return this.generation;
  }

  get(org: string, slug: string): SentryStatsProjectIdCacheValue | undefined {
    const key = this.key(org, slug);
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(org: string, slug: string, value: SentryStatsProjectIdCacheValue, generation: number): void {
    if (generation !== this.generation) return;
    const key = this.key(org, slug);
    this.entries.delete(key);
    this.entries.set(key, {
      org,
      slug,
      value,
      expiresAt: this.now() + this.ttlMs,
    });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  invalidate(slug?: string, org?: string): void {
    this.generation += 1;
    if (slug === undefined && org === undefined) {
      this.entries.clear();
      return;
    }
    for (const [key, entry] of this.entries) {
      if (slug !== undefined && entry.slug !== slug) continue;
      if (org !== undefined && entry.org !== org) continue;
      this.entries.delete(key);
    }
  }
}

const sentryStatsProjectIdCache = new SentryStatsProjectIdCache();

export function invalidateSentryStatsProjectIdCache(slug?: string, org?: string): void {
  sentryStatsProjectIdCache.invalidate(slug, org);
}

export function sentryRoutes(
  defineRoute: <Body>(route: ProxyRouteDefinition<'sentry', Body>) => ProxyRoute
): [string, ProxyRoute][] {
  const route = <Body extends AuditFields>(
    operation: SentryOperation,
    bodySchema: z.ZodType<Body>,
    connect: ProxyRouteDefinition<'sentry', Body>['connect']
  ) =>
    defineRoute({
      service: 'sentry',
      operation,
      bodySchema,
      invalidBodyMessage: `invalid Sentry ${operation} body`,
      buildAuditMetadata: body => sentryAuditMetadata(operation, body),
      connect,
    });

  const issueResult = (
    issue: SentryIssueProjection,
    { status, durationMs }: SentryResponseMetadata
  ): Extract<InternalReadProxySentryResult, { status: 'ok'; issue: unknown }> => ({
    status,
    durationMs,
    issue,
  });

  const acceptAllowedIssue = (issue: SentryIssueProjection): boolean =>
    issue.project !== undefined && isAllowedSentryProjectSlug(issue.project.slug);
  const allowedProjectFilter = (raw: unknown): boolean =>
    raw !== null &&
    typeof raw === 'object' &&
    'slug' in raw &&
    typeof raw.slug === 'string' &&
    isAllowedSentryProjectSlug(raw.slug);

  return [
    [
      INTERNAL_READ_PROXY_PATHS.sentryProjectsList,
      route('projects.list', SentryProjectsListRequestSchema, (env, deps, body, waitUntil) => {
        const projections = createSentryProjections();
        return connectSentryArray(
          env,
          deps,
          waitUntil,
          {
            segments: [...ORGANIZATION, 'projects'],
            query: { ...body, collapse: ['latestDeploys', 'unusedFeatures'] },
          },
          projections.Project,
          'projects',
          { filter: allowedProjectFilter }
        );
      }),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.sentryIssuesList,
      route('issues.list', SentryIssuesListRequestSchema, (env, deps, body, waitUntil) => {
        const projections = createSentryProjections();
        return connectSentryArray(
          env,
          deps,
          waitUntil,
          // Organization issue search accepts project slugs and uses `limit`, not `per_page`.
          {
            segments: [...ORGANIZATION, 'issues'],
            query: {
              ...body,
              project: body.project ?? INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS,
              collapse: ['unhandled'],
            },
          },
          projections.Issue,
          'issues',
          { filter: projections.issueProjectFilter(body.project) }
        );
      }),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.sentryIssuesGet,
      route('issue.get', SentryIssuesGetRequestSchema, (env, deps, body, waitUntil) => {
        const projections = createSentryProjections();
        return 'shortId' in body
          ? connectSentry(
              env,
              deps,
              waitUntil,
              { segments: [...ORGANIZATION, 'shortids', body.shortId] },
              z.object({ group: projections.Issue }).transform(response => response.group),
              issueResult,
              undefined,
              { accept: acceptAllowedIssue }
            )
          : connectSentry(
              env,
              deps,
              waitUntil,
              {
                segments: [...ORGANIZATION, 'issues', body.issueId],
                query: { collapse: ['release', 'tags', 'stats'] },
              },
              projections.Issue,
              issueResult,
              undefined,
              { accept: acceptAllowedIssue }
            );
      }),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.sentryIssuesEvents,
      route(
        'issue.events',
        SentryIssuesEventsRequestSchema,
        async (env, deps, { issueId, cursor, limit, environment, start, end, full }, waitUntil) => {
          const projections = createSentryProjections();
          // Events carry no project slug, so resolve the issue and fetch events concurrently,
          // disclosing only once the issue's own project is server-allowlisted.
          const prepared = await prepareSentryRequests(env, deps, waitUntil, [
            {
              segments: [...ORGANIZATION, 'issues', issueId],
              query: { collapse: ['release', 'tags', 'stats'] },
            },
            {
              segments: [...ORGANIZATION, 'issues', issueId, 'events'],
              query: {
                cursor,
                per_page: limit,
                environment,
                start,
                end,
                full: full ? 'true' : undefined,
              },
            },
          ]);
          if (!Array.isArray(prepared)) return prepared;
          const [issuePrepared, eventsPrepared] = prepared;
          if (issuePrepared === undefined || eventsPrepared === undefined) {
            return UPSTREAM_UNAVAILABLE;
          }
          const eventsMaxBytes = full === true ? SENTRY_FULL_UPSTREAM_MAX_BYTES : SENTRY_MAX_BYTES;
          return async ({ hardDeadlineMs }) => {
            const controller = new AbortController();
            const issuePromise = (async () => {
              const raw = await readSentryResponse(issuePrepared, SENTRY_MAX_BYTES, hardDeadlineMs);
              if (!raw.ok) return encodeRouteOutput(raw.refusal, SENTRY_MAX_BYTES);
              const parsed = parseSentryJson(raw.bytes, projections.Issue);
              if (!parsed.ok) return encodeRouteOutput(parsed.refusal, SENTRY_MAX_BYTES);
              if (!acceptAllowedIssue(parsed.data)) {
                return encodeRouteOutput({ status: 'not_found' }, SENTRY_MAX_BYTES);
              }
              return encodeRouteOutput(
                issueResult(parsed.data, {
                  status: 'ok',
                  durationMs: Date.now() - raw.startedAt,
                  nextCursor: null,
                }),
                SENTRY_MAX_BYTES
              );
            })();
            const eventsPromise = readSentryResponse(
              eventsPrepared,
              eventsMaxBytes,
              hardDeadlineMs,
              controller.signal
            );
            void eventsPromise.catch(() => undefined);
            const issueOutput = await issuePromise;
            if (issueOutput.status !== 'ok') {
              controller.abort();
              return issueOutput;
            }
            const raw = await eventsPromise;
            if (!raw.ok) return encodeRouteOutput(raw.refusal, SENTRY_MAX_BYTES);
            return encodeSentryArrayResponse(
              raw.bytes,
              raw.response,
              raw.startedAt,
              projections.Event,
              'events'
            );
          };
        }
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.sentryEventsGet,
      route(
        'event.get',
        SentryEventsGetRequestSchema,
        (env, deps, { project, eventId }, waitUntil) => {
          const projections = createSentryProjections();
          return connectSentry(
            env,
            deps,
            waitUntil,
            { segments: ['projects', SENTRY_ORG, project, 'events', eventId] },
            projections.Event,
            (event, { status, durationMs }) => ({ status, durationMs, event })
          );
        }
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.sentryReleasesGet,
      route('release.get', SentryReleasesGetRequestSchema, (env, deps, body, waitUntil) => {
        const projections = createSentryProjections();
        return connectSentry(
          env,
          deps,
          waitUntil,
          { segments: [...ORGANIZATION, 'releases', body.version] },
          projections.Release,
          ({ inScope: _inScope, ...release }, { status, durationMs }) => ({
            status,
            durationMs,
            release,
          }),
          undefined,
          { accept: data => data.inScope }
        );
      }),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.sentryStatsGet,
      route('stats.get', SentryStatsGetRequestSchema, async (env, deps, body, waitUntil) => {
        // Internal project-ID resolution: resolve only the fixed allowlist via concurrent direct
        // per-slug lookups; never page through every project in the organization. Static per-slug
        // IDs are cached in a bounded isolate-level LRU + TTL cache.
        const projectLookupSchema = z.object({ id: z.string(), slug: z.string() });
        const projectLookups = await prepareSentryRequests(
          env,
          deps,
          waitUntil,
          INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS.map(slug => ({
            segments: ['projects', SENTRY_ORG, slug],
          }))
        );
        if (!Array.isArray(projectLookups)) return projectLookups;
        return async ({ hardDeadlineMs }) => {
          const startedAt = Date.now();
          const generation = sentryStatsProjectIdCache.snapshotGeneration();
          const resolvedBySlug = new Map<string, SentryStatsProjectIdCacheValue>();
          const missing: { slug: string; prepared: (typeof projectLookups)[number] }[] = [];
          for (const [index, slug] of INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS.entries()) {
            const cached = sentryStatsProjectIdCache.get(SENTRY_ORG, slug);
            if (cached !== undefined) {
              resolvedBySlug.set(slug, cached);
              continue;
            }
            const prepared = projectLookups[index];
            if (prepared === undefined) return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
            missing.push({ slug, prepared });
          }
          const resolved = await Promise.all(
            missing.map(({ prepared }) =>
              lookupSentryJson(prepared, projectLookupSchema, hardDeadlineMs)
            )
          );
          const pendingWrites: { slug: string; value: SentryStatsProjectIdCacheValue }[] = [];
          for (const [index, { slug }] of missing.entries()) {
            const result = resolved[index];
            if (result === undefined) return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
            if (!result.ok) {
              // An absent allowlisted project is negatively cached; every other failure fails
              // closed without committing cache writes from this batch.
              if (result.refusal.status === 'not_found') {
                const value: SentryStatsProjectIdCacheValue = { id: null, slug: null };
                resolvedBySlug.set(slug, value);
                pendingWrites.push({ slug, value });
                continue;
              }
              return encodeRouteOutput(result.refusal);
            }
            const value: SentryStatsProjectIdCacheValue = isAllowedSentryProjectSlug(
              result.data.slug
            )
              ? { id: result.data.id, slug: result.data.slug }
              : { id: null, slug: null };
            resolvedBySlug.set(slug, value);
            pendingWrites.push({ slug, value });
          }
          for (const { slug, value } of pendingWrites) {
            sentryStatsProjectIdCache.set(SENTRY_ORG, slug, value, generation);
          }
          const slugById = new Map<string, string>();
          for (const slug of INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS) {
            const value = resolvedBySlug.get(slug);
            if (value !== undefined && value.id !== null && value.slug !== null) {
              slugById.set(value.id, value.slug);
            }
          }

          const projectIds = [...slugById.keys()];
          if (projectIds.length === 0) {
            return encodeRouteOutput({
              status: 'ok',
              durationMs: Date.now() - startedAt,
              rowCount: 0,
              stats: [],
            });
          }
          const statsExecutor = await connectSentry(
            env,
            deps,
            waitUntil,
            {
              segments: [...ORGANIZATION, 'stats_v2'],
              query: {
                field: 'sum(quantity)',
                groupBy: ['project', 'category', 'outcome'],
                statsPeriod: body.statsPeriod,
                category: body.category,
                project: projectIds,
              },
            },
            SentryStatsV2UpstreamSchema,
            (payload, { status, durationMs }) => {
              const stats = [];
              for (const group of payload.groups ?? []) {
                const rawProjectId = group.by?.project;
                const projectSlug =
                  rawProjectId === undefined ? undefined : slugById.get(String(rawProjectId));
                if (projectSlug === undefined) continue;
                stats.push({
                  project: projectSlug,
                  category: group.by?.category ?? body.category,
                  outcome: group.by?.outcome ?? 'unknown',
                  quantity: group.totals?.['sum(quantity)'] ?? 0,
                });
              }
              return { status, durationMs, rowCount: stats.length, stats };
            }
          );
          if (typeof statsExecutor !== 'function') {
            return encodeRouteOutput(statsExecutor);
          }
          return await statsExecutor({ hardDeadlineMs });
        };
      }),
    ],
  ];
}
