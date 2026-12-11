import { Buffer } from 'node:buffer';
import {
  INTERNAL_READ_PROXY_PATHS,
  InternalReadProxyR2GetRequestSchema,
  InternalReadProxyR2HeadRequestSchema,
  InternalReadProxyR2ListRequestSchema,
  type InternalReadProxyR2Bucket,
  type InternalReadProxyOperation,
} from '@kilocode/sts-contracts';
import type { ProxyRoute, ProxyRouteDefinition, RouteResult } from '../routes';
import { sha256Hex } from '../token-ledger';
import { redactSensitive } from '../upstream';
import { connectR2, type R2Client } from './client';

type R2Body = { bucket: InternalReadProxyR2Bucket; key?: string; prefix?: string };

function r2Definition<Body extends R2Body>(
  operation: InternalReadProxyOperation<'r2'>,
  bodySchema: ProxyRouteDefinition<'r2', Body>['bodySchema'],
  execute: (client: R2Client, body: Body, deadlineMs: number) => Promise<RouteResult>
): ProxyRouteDefinition<'r2', Body> {
  return {
    service: 'r2',
    operation,
    bodySchema,
    invalidBodyMessage: `invalid R2 ${operation} body`,
    async buildAuditMetadata(body) {
      const serialized = JSON.stringify(body);
      const preview = redactSensitive(body.key ?? body.prefix ?? '').slice(0, 256);
      return {
        requestSha256: await sha256Hex(serialized),
        requestLength: Buffer.byteLength(serialized),
        requestPreview: `${operation} ${body.bucket} ${preview}`.trimEnd(),
        target: body.bucket,
      };
    },
    async connect(env, deps, body, waitUntil, authToken) {
      const client = await connectR2(
        env,
        deps.fetch ?? fetch,
        body.bucket,
        authToken.allowedBuckets,
        { waitUntil }
      );
      if ('status' in client) return client;
      return async ({ hardDeadlineMs }) => {
        const result = await execute(client, body, hardDeadlineMs);
        return { result, bytesOut: Buffer.byteLength(JSON.stringify(result)) };
      };
    },
  };
}

export function r2Routes(
  defineRoute: <Body>(route: ProxyRouteDefinition<'r2', Body>) => ProxyRoute
): [string, ProxyRoute][] {
  return [
    [
      INTERNAL_READ_PROXY_PATHS.r2List,
      defineRoute(
        r2Definition('list', InternalReadProxyR2ListRequestSchema, (client, body, deadline) =>
          client.list(body, deadline)
        )
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.r2Head,
      defineRoute(
        r2Definition('head', InternalReadProxyR2HeadRequestSchema, (client, body, deadline) =>
          client.head(body, deadline)
        )
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.r2Get,
      defineRoute(
        r2Definition('get', InternalReadProxyR2GetRequestSchema, (client, body, deadline) =>
          client.get(body, deadline)
        )
      ),
    ],
  ];
}
