import {
  INTERNAL_READ_PROXY_PATHS,
  InternalReadProxyCloudflarePprofRequestSchema,
  InternalReadProxyTraceWaterfallRequestSchema,
  type InternalReadProxyOperation,
  type InternalReadProxyPerfProfileRequest,
} from '@kilocode/sts-contracts';
import type { ProxyRoute, ProxyRouteDefinition, RouteAuditMetadata } from '../routes';
import { sha256Hex } from '../token-ledger';
import { utf8ByteLength } from '../upstream';
import { connectCloudflarePprof, connectTraceWaterfall } from './client';

type PerfProfileOperation = InternalReadProxyOperation<'perf-profile'>;

type PerfProfileAuditBody = InternalReadProxyPerfProfileRequest & {
  readonly actorId?: string;
  readonly namespaceId?: string;
};

async function perfProfileAuditMetadata(
  operation: PerfProfileOperation,
  target: string,
  body: PerfProfileAuditBody
): Promise<RouteAuditMetadata> {
  const serialized = JSON.stringify({
    operation,
    repo: body.repo,
    surfaceId: body.surfaceId,
    window: body.window,
    timeoutMs: body.timeoutMs ?? null,
    ...(body.namespaceId === undefined
      ? {}
      : { namespaceId: body.namespaceId, actorId: body.actorId ?? null }),
  });
  return {
    requestSha256: await sha256Hex(serialized),
    requestLength: utf8ByteLength(serialized),
    requestPreview: `${operation} repo=${body.repo} surface=${body.surfaceId} window=${body.window}`,
    target,
  };
}

export function perfProfileRoutes(
  defineRoute: <Body>(route: ProxyRouteDefinition<'perf-profile', Body>) => ProxyRoute
): [string, ProxyRoute][] {
  return [
    [
      INTERNAL_READ_PROXY_PATHS.cloudflarePprof,
      defineRoute({
        service: 'perf-profile',
        allowWorkload: true,
        operation: 'cloudflare.pprof',
        bodySchema: InternalReadProxyCloudflarePprofRequestSchema,
        invalidBodyMessage: 'invalid Cloudflare pprof body',
        buildAuditMetadata: body =>
          perfProfileAuditMetadata('cloudflare.pprof', 'cloudflare-pprof', body),
        connect: (env, deps, body, waitUntil) => connectCloudflarePprof(env, deps, waitUntil, body),
      }),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.tracesWaterfall,
      defineRoute({
        service: 'perf-profile',
        allowWorkload: true,
        operation: 'traces.waterfall',
        bodySchema: InternalReadProxyTraceWaterfallRequestSchema,
        invalidBodyMessage: 'invalid trace waterfall body',
        buildAuditMetadata: body =>
          perfProfileAuditMetadata('traces.waterfall', 'sentry-traces', body),
        connect: (env, deps, body, waitUntil) => connectTraceWaterfall(env, deps, waitUntil, body),
      }),
    ],
  ];
}
