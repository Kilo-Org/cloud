import {
  INTERNAL_READ_PROXY_PATHS,
  PylonCursorSchema,
  PylonIssuesGetRequestSchema,
  PylonIssuesMessagesRequestSchema,
  PylonIssuesSearchRequestSchema,
  type InternalReadProxyOperation,
  type PylonIssuesGetRequest,
  type PylonIssuesMessagesRequest,
  type PylonIssuesSearchRequest,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { ProxyRoute, ProxyRouteDefinition, RouteAuditMetadata } from '../routes';
import { sha256Hex } from '../token-ledger';
import { utf8ByteLength } from '../upstream';
import {
  PYLON_ISSUE_UPSTREAM_MAX_BYTES,
  PYLON_MESSAGES_UPSTREAM_MAX_BYTES,
  PYLON_SEARCH_UPSTREAM_MAX_BYTES,
  connectPylon,
} from './client';
import { projectPylonIssue, projectPylonIssues, projectPylonMessages } from './project';

type PylonOperation = InternalReadProxyOperation<'pylon'>;

const IssueResponseSchema = z.object({
  data: z.unknown(),
});

const PageResponseSchema = z.object({
  data: z.array(z.unknown()),
  pagination: z
    .object({ cursor: z.string().nullish(), has_next_page: z.boolean().nullish() })
    .nullish(),
});
type PageResponse = z.infer<typeof PageResponseSchema>;

/**
 * The next page's cursor, `null` on the last page, and `undefined` when Pylon promises another
 * page with an unusable cursor, or returns a cursor without saying whether another page exists:
 * the route fails closed instead of silently ending paging.
 */
function nextPageCursor(pagination: PageResponse['pagination']): string | null | undefined {
  if (pagination === null || pagination === undefined) return null;
  if (pagination.has_next_page === true) return PylonCursorSchema.safeParse(pagination.cursor).data;
  if (pagination.has_next_page === false) return null;
  return pagination.cursor ? undefined : null;
}

/** Request fields bound by the audit hash; the preview carries only non-identifying values. */
async function pylonAuditMetadata(
  operation: PylonOperation,
  preview: string[],
  request: unknown
): Promise<RouteAuditMetadata> {
  const serialized = JSON.stringify({ operation, request });
  return {
    requestSha256: await sha256Hex(serialized),
    requestLength: utf8ByteLength(serialized),
    requestPreview: [operation, ...preview].join(' '),
    target: 'pylon',
  };
}

function searchPreview(body: PylonIssuesSearchRequest): string[] {
  const preview = [`timeField=${body.timeField}`, `limit=${body.limit}`];
  // The opaque cursor stays out of audit text; the request hash still binds it.
  if (body.cursor !== undefined) preview.push('cursor=?');
  return preview;
}

function safeAuditIssueId(issueId: string): string {
  // The schema admits only UUIDs and issue numbers; anything else is never recorded raw.
  return /^[0-9a-f-]{1,36}$/i.test(issueId) ? issueId : '?';
}

function issuePreview(body: PylonIssuesGetRequest): string[] {
  return [`issueId=${safeAuditIssueId(body.issueId)}`];
}

function messagesPreview(body: PylonIssuesMessagesRequest): string[] {
  const preview = [`issueId=${safeAuditIssueId(body.issueId)}`, `limit=${body.limit}`];
  if (body.cursor !== undefined) preview.push('cursor=?');
  return preview;
}

export function pylonRoutes(
  defineRoute: <Body>(route: ProxyRouteDefinition<'pylon', Body>) => ProxyRoute
): [string, ProxyRoute][] {
  return [
    [
      INTERNAL_READ_PROXY_PATHS.pylonIssuesSearch,
      defineRoute({
        service: 'pylon',
        allowWorkload: true,
        operation: 'issues.search',
        bodySchema: PylonIssuesSearchRequestSchema,
        invalidBodyMessage: 'invalid Pylon issues.search body',
        buildAuditMetadata: body => pylonAuditMetadata('issues.search', searchPreview(body), body),
        connect: (env, deps, body, waitUntil) =>
          connectPylon(
            env,
            deps,
            waitUntil,
            {
              method: 'POST',
              path: '/issues/search',
              body: {
                filter: {
                  operator: 'and',
                  subfilters: [
                    { field: body.timeField, operator: 'time_is_after', value: body.startTime },
                    { field: body.timeField, operator: 'time_is_before', value: body.endTime },
                  ],
                },
                limit: body.limit,
                ...(body.cursor === undefined ? {} : { cursor: body.cursor }),
              },
            },
            PYLON_SEARCH_UPSTREAM_MAX_BYTES,
            (value, durationMs) => {
              const parsed = PageResponseSchema.safeParse(value);
              if (!parsed.success) return null;
              const nextCursor = nextPageCursor(parsed.data.pagination);
              if (nextCursor === undefined) return null;
              const issues = projectPylonIssues(parsed.data.data, body.limit);
              if (issues === null) return null;
              return {
                result: { status: 'ok', durationMs, nextCursor, issues },
                rowCount: issues.length,
              };
            }
          ),
      }),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.pylonIssuesGet,
      defineRoute({
        service: 'pylon',
        allowWorkload: true,
        operation: 'issues.get',
        bodySchema: PylonIssuesGetRequestSchema,
        invalidBodyMessage: 'invalid Pylon issues.get body',
        buildAuditMetadata: body => pylonAuditMetadata('issues.get', issuePreview(body), body),
        connect: (env, deps, body, waitUntil) =>
          connectPylon(
            env,
            deps,
            waitUntil,
            {
              method: 'GET',
              path: `/issues/${encodeURIComponent(body.issueId)}`,
            },
            PYLON_ISSUE_UPSTREAM_MAX_BYTES,
            (value, durationMs) => {
              const parsed = IssueResponseSchema.safeParse(value);
              if (!parsed.success) return null;
              const issue = projectPylonIssue(parsed.data.data);
              if (issue === null) return null;
              return {
                result: { status: 'ok', durationMs, issue },
                rowCount: 1,
              };
            }
          ),
      }),
    ],

    [
      INTERNAL_READ_PROXY_PATHS.pylonIssuesMessages,
      defineRoute({
        service: 'pylon',
        allowWorkload: true,
        operation: 'issues.messages',
        bodySchema: PylonIssuesMessagesRequestSchema,
        invalidBodyMessage: 'invalid Pylon issues.messages body',
        buildAuditMetadata: body =>
          pylonAuditMetadata('issues.messages', messagesPreview(body), body),
        connect: (env, deps, body, waitUntil) =>
          connectPylon(
            env,
            deps,
            waitUntil,
            {
              method: 'GET',
              path: `/issues/${encodeURIComponent(body.issueId)}/messages`,
              query: {
                limit: String(body.limit),
                ...(body.cursor === undefined ? {} : { cursor: body.cursor }),
              },
            },
            PYLON_MESSAGES_UPSTREAM_MAX_BYTES,
            (value, durationMs) => {
              const parsed = PageResponseSchema.safeParse(value);
              if (!parsed.success) return null;
              const nextCursor = nextPageCursor(parsed.data.pagination);
              if (nextCursor === undefined) return null;
              const messages = projectPylonMessages(parsed.data.data, body.limit);
              if (messages === null) return null;
              return {
                result: { status: 'ok', durationMs, nextCursor, messages },
                rowCount: messages.length,
              };
            }
          ),
      }),
    ],
  ];
}
