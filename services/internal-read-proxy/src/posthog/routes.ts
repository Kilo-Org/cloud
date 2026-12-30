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
  type InternalReadProxyServiceError,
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
export const MAX_SEARCH_SCAN_CONCURRENCY = 4;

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
      allowWorkload: true,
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
          const collect = (pageFlags: readonly PosthogFlagProjection[]) => {
            for (const flag of pageFlags) {
              if (seen.has(flag.id)) continue;
              seen.add(flag.id);
              if (!matchesProjectedFlagSearch(flag, search)) continue;
              if (count >= offset && count < windowEnd) flags.push(flag);
              count += 1;
            }
          };
          const pageRequest = (pageOffset: number) => ({
            segments: ['feature_flags'],
            query: {
              limit: SEARCH_SCAN_PAGE_SIZE,
              offset: pageOffset,
              active: body.active,
            },
          });
          // Search is evaluated only after projection; the raw caller string never reaches PostHog.
          const firstPage = await session.fetchProjected(pageRequest(0), flagListSchema);
          if (!firstPage.ok) return { error: firstPage.error };
          const upstreamCount = firstPage.data.count;
          if (upstreamCount > MAX_SEARCH_SCAN_FLAGS) {
            return { error: { status: 'response_too_large' } };
          }
          collect(firstPage.data.results);
          const firstPageSize = firstPage.data.results.length;
          if (firstPageSize !== 0 && firstPageSize < upstreamCount) {
            const serialScan = async (
              startOffset: number,
              pagesUsed: number
            ): Promise<InternalReadProxyServiceError | undefined> => {
              let upstreamOffset = startOffset;
              let pages = pagesUsed;
              while (true) {
                if (pages >= MAX_SEARCH_SCAN_PAGES) {
                  return { status: 'response_too_large' };
                }
                const page = await session.fetchProjected(
                  pageRequest(upstreamOffset),
                  flagListSchema
                );
                if (!page.ok) return page.error;
                pages += 1;
                if (page.data.count > MAX_SEARCH_SCAN_FLAGS) {
                  return { status: 'response_too_large' };
                }
                collect(page.data.results);
                upstreamOffset += page.data.results.length;
                if (page.data.results.length === 0 || upstreamOffset >= page.data.count) break;
              }
              return undefined;
            };
            if (firstPageSize === SEARCH_SCAN_PAGE_SIZE) {
              const totalPages = Math.min(
                MAX_SEARCH_SCAN_PAGES,
                Math.ceil(upstreamCount / SEARCH_SCAN_PAGE_SIZE)
              );
              const pageResults = new Array<readonly PosthogFlagProjection[]>(totalPages);
              pageResults[0] = firstPage.data.results;
              const controller = new AbortController();
              const abortFromSession = () => controller.abort();
              if (session.signal.aborted) controller.abort();
              else session.signal.addEventListener('abort', abortFromSession, { once: true });
              let fatalError: InternalReadProxyServiceError | undefined;
              let nextPageIndex = 1;
              const scanPage = async () => {
                while (!fatalError && !controller.signal.aborted) {
                  const pageIndex = nextPageIndex;
                  nextPageIndex += 1;
                  if (pageIndex >= totalPages) return;
                  const page = await session.fetchProjected(
                    pageRequest(pageIndex * SEARCH_SCAN_PAGE_SIZE),
                    flagListSchema,
                    controller.signal
                  );
                  if (!page.ok) {
                    if (!fatalError) {
                      fatalError = page.error;
                      controller.abort();
                    }
                    return;
                  }
                  if (page.data.count > MAX_SEARCH_SCAN_FLAGS) {
                    if (!fatalError) {
                      fatalError = { status: 'response_too_large' };
                      controller.abort();
                    }
                    return;
                  }
                  pageResults[pageIndex] = page.data.results;
                }
              };
              try {
                const workerCount = Math.min(MAX_SEARCH_SCAN_CONCURRENCY, totalPages - 1);
                await Promise.all(Array.from({ length: workerCount }, () => scanPage()));
                if (fatalError) return { error: fatalError };
                if (session.signal.aborted) return { error: { status: 'timeout' } };
              } finally {
                session.signal.removeEventListener('abort', abortFromSession);
              }
              // Parallel pages are requested at fixed offsets, which assumes every
              // non-final page is full. If one is short, later fixed offsets skip the
              // gap, so stop trusting them and finish serially from the actual offset.
              let shortPageIndex = -1;
              for (let pageIndex = 0; pageIndex < totalPages - 1; pageIndex += 1) {
                if (pageResults[pageIndex].length !== SEARCH_SCAN_PAGE_SIZE) {
                  shortPageIndex = pageIndex;
                  break;
                }
              }
              const collectUntil = shortPageIndex === -1 ? totalPages : shortPageIndex + 1;
              for (let pageIndex = 1; pageIndex < collectUntil; pageIndex += 1) {
                collect(pageResults[pageIndex]);
              }
              if (shortPageIndex !== -1) {
                const shortPage = pageResults[shortPageIndex];
                const serialError = await serialScan(
                  shortPageIndex * SEARCH_SCAN_PAGE_SIZE + shortPage.length,
                  totalPages
                );
                if (serialError) return { error: serialError };
              }
            } else {
              const serialError = await serialScan(firstPageSize, 1);
              if (serialError) return { error: serialError };
            }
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
