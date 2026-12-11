import {
  INTERNAL_READ_PROXY_PATHS,
  SentryEventsGetRequestSchema,
  SentryIssuesEventsRequestSchema,
  SentryIssuesGetRequestSchema,
  SentryIssuesListRequestSchema,
  SentryProjectsListRequestSchema,
  type InternalReadProxyOperation,
  type InternalReadProxySentryResult,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { ProxyRoute, ProxyRouteDefinition } from '../routes';
import { sha256Hex } from '../token-ledger';
import { redactSensitive } from '../upstream';
import { connectSentry, SENTRY_ORG, type SentryResponseMetadata } from './client';
import { Event, Issue, Project } from './project';

const ORGANIZATION = ['organizations', SENTRY_ORG];
const Projects = z.array(Project);
const Issues = z.array(Issue);
const Events = z.array(Event);
const ShortIdLookup = z.object({ group: Issue }).transform(body => body.group);
const InternalReadProxyAuditTargetSchema = z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,127}$/);

// Even a syntactically valid slug or short ID can start with a credential prefix.
function auditId(value: string): string {
  if (/kilo_irp_|xaat-|xapt-|sntry[su]_/i.test(value)) return '[secret]';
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
  statsPeriod?: string;
  limit?: number;
};

async function sentryAuditMetadata(operation: SentryOperation, body: AuditFields) {
  const { project, issueId, shortId, eventId, query } = body;
  const preview: string[] = [operation];
  if (project !== undefined) preview.push(`project=${auditId(project)}`);
  if (issueId !== undefined) preview.push(`issueId=${auditId(issueId)}`);
  if (shortId !== undefined) preview.push(`shortId=${auditId(shortId)}`);
  if (eventId !== undefined) preview.push(`eventId=${auditId(eventId)}`);
  if (query !== undefined) preview.push('query=?');
  const request = JSON.stringify({
    operation,
    project,
    issueId,
    shortId,
    eventId,
    statsPeriod: body.statsPeriod,
    cursor: body.cursor,
    limit: body.limit,
    query: query === undefined ? undefined : '<redacted>',
    hasQuery: Boolean(query),
  });
  const target =
    project === undefined
      ? undefined
      : InternalReadProxyAuditTargetSchema.safeParse(auditId(project)).data;
  return {
    requestSha256: await sha256Hex(request),
    requestLength: new TextEncoder().encode(request).byteLength,
    requestPreview: preview.join(' '),
    target: target ?? 'org',
  };
}

function pageMetadata(metadata: SentryResponseMetadata, rowCount: number) {
  return { ...metadata, rowCount };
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
    issue: z.infer<typeof Issue>,
    { status, durationMs }: SentryResponseMetadata
  ): Extract<InternalReadProxySentryResult, { status: 'ok'; issue: unknown }> => ({
    status,
    durationMs,
    issue,
  });

  return [
    [
      INTERNAL_READ_PROXY_PATHS.sentryProjectsList,
      route('projects.list', SentryProjectsListRequestSchema, (env, deps, body, waitUntil) =>
        connectSentry(
          env,
          deps,
          waitUntil,
          { segments: [...ORGANIZATION, 'projects'], query: body },
          Projects,
          (projects, metadata) => ({ ...pageMetadata(metadata, projects.length), projects })
        )
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.sentryIssuesList,
      route('issues.list', SentryIssuesListRequestSchema, (env, deps, body, waitUntil) =>
        connectSentry(
          env,
          deps,
          waitUntil,
          { segments: [...ORGANIZATION, 'issues'], query: body },
          Issues,
          (page, metadata) => {
            const issues =
              body.project === undefined
                ? page
                : page.filter(issue => issue.project?.slug === body.project);
            return { ...pageMetadata(metadata, issues.length), issues };
          }
        )
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.sentryIssuesGet,
      route('issue.get', SentryIssuesGetRequestSchema, (env, deps, body, waitUntil) =>
        'shortId' in body
          ? connectSentry(
              env,
              deps,
              waitUntil,
              { segments: [...ORGANIZATION, 'shortids', body.shortId] },
              ShortIdLookup,
              issueResult
            )
          : connectSentry(
              env,
              deps,
              waitUntil,
              { segments: [...ORGANIZATION, 'issues', body.issueId] },
              Issue,
              issueResult
            )
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.sentryIssuesEvents,
      route(
        'issue.events',
        SentryIssuesEventsRequestSchema,
        (env, deps, { issueId, cursor, limit }, waitUntil) =>
          connectSentry(
            env,
            deps,
            waitUntil,
            {
              segments: [...ORGANIZATION, 'issues', issueId, 'events'],
              query: { cursor, per_page: limit },
            },
            Events,
            (events, metadata) => ({ ...pageMetadata(metadata, events.length), events })
          )
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.sentryEventsGet,
      route(
        'event.get',
        SentryEventsGetRequestSchema,
        (env, deps, { project, eventId }, waitUntil) =>
          connectSentry(
            env,
            deps,
            waitUntil,
            { segments: ['projects', SENTRY_ORG, project, 'events', eventId] },
            Event,
            (event, { status, durationMs }) => ({ status, durationMs, event })
          )
      ),
    ],
  ];
}
