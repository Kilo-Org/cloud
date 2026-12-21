import {
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  INTERNAL_READ_PROXY_PATHS,
  PosthogFlagsDependentsRequestSchema,
  PosthogFlagsGetRequestSchema,
  PosthogFlagsListRequestSchema,
  PosthogFlagsScheduledChangesRequestSchema,
  PosthogFlagsStatusRequestSchema,
  type InternalReadProxyOperation,
} from '@kilocode/sts-contracts';
import type { z } from 'zod';
import type { ProxyRoute, ProxyRouteDefinition } from '../routes';
import { sha256Hex } from '../token-ledger';
import { utf8ByteLength } from '../upstream';
import { connectPosthog } from './client';
import {
  PosthogUpstreamDependentsSchema,
  PosthogUpstreamFlagListSchema,
  PosthogUpstreamFlagSchema,
  PosthogUpstreamFlagStatusSchema,
  PosthogUpstreamScheduledChangesSchema,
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
        return connectPosthog(
          env,
          deps,
          waitUntil,
          {
            segments: ['feature_flags'],
            query: { limit, offset, active: body.active, search: body.search },
          },
          PosthogUpstreamFlagListSchema,
          ({ count, results }, durationMs) => {
            const end = offset + results.length;
            return {
              result: {
                status: 'ok',
                durationMs,
                count,
                // An empty page cannot advance: repeating its offset would loop forever.
                nextOffset: results.length > 0 && end < count && end <= 10_000 ? end : null,
                flags: results,
              },
              rowCount: Math.min(results.length, INTERNAL_READ_PROXY_MAX_RESULT_ROWS),
            };
          }
        );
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
          PosthogUpstreamFlagSchema,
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
