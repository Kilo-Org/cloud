import {
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  INTERNAL_READ_PROXY_PATHS,
  POSTHOG_MAX_OFFSET,
  PosthogFlagsDependentsRequestSchema,
  PosthogFlagsGetRequestSchema,
  PosthogFlagsListRequestSchema,
  PosthogFlagsScheduledChangesRequestSchema,
  PosthogFlagsStatusRequestSchema,
  type InternalReadProxyOperation,
  type PosthogFlagProjection,
} from '@kilocode/sts-contracts';
import type { z } from 'zod';
import type { ProxyRoute, ProxyRouteDefinition } from '../routes';
import { sha256Hex } from '../token-ledger';
import { createMemoizedRedactor, redactSensitive, utf8ByteLength } from '../upstream';
import { connectPosthog, withPosthogSession } from './client';
import {
  PosthogUpstreamDependentsSchema,
  PosthogUpstreamFlagStatusSchema,
  PosthogUpstreamScheduledChangesSchema,
  createPosthogUpstreamFlagListSchema,
  createPosthogUpstreamFlagSchema,
  matchesProjectedFlagSearch,
} from './project';

type PosthogOperation = InternalReadProxyOperation<'posthog'>;
type AuditFields = {
  flagId?: number;
  active?: string;
  search?: string;
  limit?: number;
  offset?: number;
};

const DEFAULT_LIST_LIMIT = 100;
const SEARCH_SCAN_PAGE_SIZE = 100;
const MAX_SEARCH_SCAN_FLAGS = POSTHOG_MAX_OFFSET;
const MAX_SEARCH_SCAN_PAGES = MAX_SEARCH_SCAN_FLAGS / SEARCH_SCAN_PAGE_SIZE;

async function posthogAuditMetadata(operation: PosthogOperation, body: AuditFields) {
  const preview: string[] = [operation];
  if (body.flagId !== undefined) preview.push(`flagId=${body.flagId}`);
  if (body.active !== undefined) preview.push(`active=${body.active}`);
  if (body.limit !== undefined) preview.push(`limit=${body.limit}`);
  if (body.offset !== undefined) preview.push(`offset=${body.offset}`);
  // Free-text search is never recorded raw; the request hash still binds the exact value.
  if (body.search !== undefined) preview.push('search=?');
  const request = JSON.stringify({ operation, ...body });
  return {
    requestSha256: await sha256Hex(request),
    requestLength: utf8ByteLength(request),
    requestPreview: preview.join(' '),
    target: body.flagId === undefined ? 'flags' : `flag.${body.flagId}`,
  };
}

export function posthogRoutes(
  defineRoute: <Body>(route: ProxyRouteDefinition<'posthog', Body>) => ProxyRoute
): [string, ProxyRoute][] {
  const route = <Body extends AuditFields>(
    operation: PosthogOperation,
    bodySchema: z.ZodType<Body>,
    connect: ProxyRouteDefinition<'posthog', Body>['connect']
  ) =>
    defineRoute({
      service: 'posthog',
      operation,
      bodySchema,
      invalidBodyMessage: `invalid PostHog ${operation} body`,
      buildAuditMetadata: body => posthogAuditMetadata(operation, body),
      connect,
    });

  return [
    [
      INTERNAL_READ_PROXY_PATHS.posthogFlagsList,
      route('flags.list', PosthogFlagsListRequestSchema, (env, deps, body, waitUntil) => {
        const limit = body.limit ?? DEFAULT_LIST_LIMIT;
        const offset = body.offset ?? 0;
        if (body.search === undefined) {
          return connectPosthog(
            env,
            deps,
            waitUntil,
            {
              segments: ['feature_flags'],
              query: { limit, offset, active: body.active },
            },
            createPosthogUpstreamFlagListSchema(createMemoizedRedactor(redactSensitive)),
            ({ count, results }, durationMs) => {
              const end = offset + results.length;
              return {
                result: {
                  status: 'ok',
                  durationMs,
                  count,
                  // An empty page cannot advance: repeating its offset would loop forever.
                  nextOffset:
                    results.length > 0 && end < count && end <= POSTHOG_MAX_OFFSET ? end : null,
                  flags: results,
                },
                rowCount: Math.min(results.length, INTERNAL_READ_PROXY_MAX_RESULT_ROWS),
              };
            }
          );
        }
        const search = body.search;
        return withPosthogSession(env, deps, waitUntil, async session => {
          // One bounded memo spans every scanned page in this session.
          const flagListSchema = createPosthogUpstreamFlagListSchema(
            createMemoizedRedactor(redactSensitive)
          );
          const seen = new Set<number>();
          let count = 0;
          const windowEnd = offset + limit;
          const flags: PosthogFlagProjection[] = [];
          let upstreamOffset = 0;
          let pages = 0;
          while (true) {
            if (pages >= MAX_SEARCH_SCAN_PAGES) {
              return { error: { status: 'response_too_large' } };
            }
            // Search is evaluated only after projection; the raw caller string never reaches PostHog.
            const page = await session.fetchProjected(
              {
                segments: ['feature_flags'],
                query: {
                  limit: SEARCH_SCAN_PAGE_SIZE,
                  offset: upstreamOffset,
                  active: body.active,
                },
              },
              flagListSchema
            );
            if (!page.ok) return { error: page.error };
            pages += 1;
            const { count: upstreamCount, results } = page.data;
            if (upstreamCount > MAX_SEARCH_SCAN_FLAGS) {
              return { error: { status: 'response_too_large' } };
            }
            for (const flag of results) {
              if (seen.has(flag.id)) continue;
              seen.add(flag.id);
              if (!matchesProjectedFlagSearch(flag, search)) continue;
              if (count >= offset && count < windowEnd) flags.push(flag);
              count += 1;
            }
            upstreamOffset += results.length;
            if (results.length === 0 || upstreamOffset >= upstreamCount) break;
          }
          const end = offset + flags.length;
          return {
            result: {
              status: 'ok',
              durationMs: session.elapsedMs(),
              count,
              nextOffset: flags.length > 0 && end < count && end <= POSTHOG_MAX_OFFSET ? end : null,
              flags,
            },
            rowCount: Math.min(flags.length, INTERNAL_READ_PROXY_MAX_RESULT_ROWS),
          };
        });
      }),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.posthogFlagsGet,
      route('flags.get', PosthogFlagsGetRequestSchema, (env, deps, { flagId }, waitUntil) =>
        connectPosthog(
          env,
          deps,
          waitUntil,
          { segments: ['feature_flags', String(flagId)] },
          createPosthogUpstreamFlagSchema(createMemoizedRedactor(redactSensitive)),
          (flag, durationMs) => ({ result: { status: 'ok', durationMs, flag } })
        )
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.posthogFlagsStatus,
      route('flags.status', PosthogFlagsStatusRequestSchema, (env, deps, { flagId }, waitUntil) =>
        connectPosthog(
          env,
          deps,
          waitUntil,
          { segments: ['feature_flags', String(flagId), 'status'] },
          PosthogUpstreamFlagStatusSchema,
          (flagStatus, durationMs) => ({ result: { status: 'ok', durationMs, flagStatus } })
        )
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.posthogFlagsDependents,
      route(
        'flags.dependents',
        PosthogFlagsDependentsRequestSchema,
        (env, deps, { flagId }, waitUntil) =>
          connectPosthog(
            env,
            deps,
            waitUntil,
            { segments: ['feature_flags', String(flagId), 'dependent_flags'] },
            PosthogUpstreamDependentsSchema,
            (dependents, durationMs) => ({
              result: { status: 'ok', durationMs, dependents },
              rowCount: Math.min(dependents.length, INTERNAL_READ_PROXY_MAX_RESULT_ROWS),
            })
          )
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.posthogFlagsScheduledChanges,
      route(
        'flags.scheduled_changes',
        PosthogFlagsScheduledChangesRequestSchema,
        (env, deps, { flagId }, waitUntil) =>
          connectPosthog(
            env,
            deps,
            waitUntil,
            {
              segments: ['scheduled_changes'],
              query: { model_name: 'FeatureFlag', record_id: flagId },
            },
            PosthogUpstreamScheduledChangesSchema,
            (scheduledChanges, durationMs) => ({
              result: { status: 'ok', durationMs, scheduledChanges },
              rowCount: Math.min(scheduledChanges.length, INTERNAL_READ_PROXY_MAX_RESULT_ROWS),
            })
          )
      ),
    ],
  ];
}
