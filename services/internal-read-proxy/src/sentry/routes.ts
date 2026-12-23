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
  UPSTREAM_UNAVAILABLE,
  hasCredentialPrefix,
  redactSensitive,
  utf8ByteLength,
} from '../upstream';
import {
  connectSentry,
  connectSentryArray,
  SENTRY_FULL_UPSTREAM_MAX_BYTES,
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
            // Without an explicit project, scope upstream to every allowlisted slug so
            // non-allowlisted issues cannot displace results or leak ranking via pagination.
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
          // Events carry no project slug, so resolve the issue first and disclose its events
          // only when the issue's own project is server-allowlisted.
          const issueExecutor = await connectSentry(
            env,
            deps,
            waitUntil,
            {
              segments: [...ORGANIZATION, 'issues', issueId],
              query: { collapse: ['release', 'tags', 'stats'] },
            },
            projections.Issue,
            issueResult,
            undefined,
            { accept: acceptAllowedIssue }
          );
          if (typeof issueExecutor !== 'function') return issueExecutor;
          const eventsExecutor = await connectSentryArray(
            env,
            deps,
            waitUntil,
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
            projections.Event,
            'events',
            {
              maxUpstreamBytes: full === true ? SENTRY_FULL_UPSTREAM_MAX_BYTES : undefined,
            }
          );
          if (typeof eventsExecutor !== 'function') return eventsExecutor;
          return async ({ hardDeadlineMs }) => {
            const issueOutput = await issueExecutor({ hardDeadlineMs });
            if (issueOutput.status !== 'ok') return issueOutput;
            return await eventsExecutor({ hardDeadlineMs });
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
        // Internal project-ID resolution: never return raw org projects to the caller, and do not
        // suppress `nextCursor` on pages containing only non-allowlisted org projects.
        const projectLookupSchema = z.object({ id: z.string(), slug: z.string() });
        const firstProjectsExecutor = await connectSentryArray(
          env,
          deps,
          waitUntil,
          {
            segments: [...ORGANIZATION, 'projects'],
            query: { collapse: ['latestDeploys', 'unusedFeatures'] },
          },
          projectLookupSchema,
          'projects'
        );
        if (typeof firstProjectsExecutor !== 'function') return firstProjectsExecutor;
        const projectsPageSchema = z.object({
          projects: z.array(projectLookupSchema),
          nextCursor: z.string().nullable().optional(),
        });
        const maxProjectPages = 10;
        return async ({ hardDeadlineMs }) => {
          const slugById = new Map<string, string>();
          let cursor: string | undefined;
          let lastDurationMs = 0;
          let hitPageCapWithMore = false;
          for (let page = 0; page < maxProjectPages; page += 1) {
            const pageExecutor =
              page === 0
                ? firstProjectsExecutor
                : await connectSentryArray(
                    env,
                    deps,
                    waitUntil,
                    {
                      segments: [...ORGANIZATION, 'projects'],
                      query: { collapse: ['latestDeploys', 'unusedFeatures'], cursor },
                    },
                    projectLookupSchema,
                    'projects'
                  );
            if (typeof pageExecutor !== 'function') {
              return encodeRouteOutput(pageExecutor);
            }
            const projectsOutput = await pageExecutor({ hardDeadlineMs });
            if (projectsOutput.status !== 'ok') return projectsOutput;
            lastDurationMs = projectsOutput.durationMs;
            const decodedProjects: unknown = JSON.parse(
              new TextDecoder().decode(projectsOutput.encodedBody)
            );
            const parsedProjects = projectsPageSchema.safeParse(decodedProjects);
            if (!parsedProjects.success) {
              return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
            }
            for (const project of parsedProjects.data.projects) {
              if (isAllowedSentryProjectSlug(project.slug)) {
                slugById.set(project.id, project.slug);
              }
            }
            if (
              slugById.size >= INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS.length ||
              !parsedProjects.data.nextCursor
            ) {
              break;
            }
            if (page === maxProjectPages - 1) {
              hitPageCapWithMore = true;
              break;
            }
            cursor = parsedProjects.data.nextCursor;
          }
          if (hitPageCapWithMore) {
            return encodeRouteOutput(UPSTREAM_UNAVAILABLE);
          }
          const projectIds = [...slugById.keys()];
          if (projectIds.length === 0) {
            return encodeRouteOutput({
              status: 'ok',
              durationMs: lastDurationMs,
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
