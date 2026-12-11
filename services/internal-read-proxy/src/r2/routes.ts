import { Buffer } from 'node:buffer';
import {
  INTERNAL_READ_PROXY_PATHS,
  INTERNAL_READ_PROXY_R2_DEFAULT_GET_LENGTH,
  InternalReadProxyR2GetRequestSchema,
  InternalReadProxyR2HeadRequestSchema,
  InternalReadProxyR2ListRequestSchema,
  type InternalReadProxyR2Bucket,
  type InternalReadProxyOperation,
} from '@kilocode/sts-contracts';
import type { ProxyRoute, ProxyRouteDefinition, RouteResult } from '../routes';
import { sha256Hex } from '../token-ledger';
import { DEFAULT_R2_LIST_LIMIT, MAX_R2_LIST_BYTES, connectR2, type R2Client } from './client';

function r2Definition<Body extends { bucket: InternalReadProxyR2Bucket }>(
  operation: InternalReadProxyOperation<'r2'>,
  bodySchema: ProxyRouteDefinition<'r2', Body>['bodySchema'],
  audit: (body: Body) => {
    fields?: Record<string, unknown>;
    preview?: string;
  },
  execute: (client: R2Client, body: Body, deadlineMs: number) => Promise<RouteResult>
): ProxyRouteDefinition<'r2', Body> {
  return {
    service: 'r2',
    operation,
    bodySchema,
    invalidBodyMessage: `invalid R2 ${operation} body`,
    async buildAuditMetadata(body) {
      const { bucket } = body;
      const { fields, preview } = audit(body);
      const serialized = JSON.stringify({ operation, bucket, ...fields });
      return {
        requestSha256: await sha256Hex(serialized),
        requestLength: Buffer.byteLength(serialized),
        requestPreview: `r2.${operation} bucket=${bucket}${preview ?? ''}`,
        target: bucket,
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
        const bytesOut = Buffer.byteLength(JSON.stringify(result));
        if (operation === 'list' && bytesOut > MAX_R2_LIST_BYTES) {
          const error = { status: 'response_too_large' } as const;
          return { result: error, bytesOut: Buffer.byteLength(JSON.stringify(error)) };
        }
        return { result, bytesOut };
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
        r2Definition(
          'list',
          InternalReadProxyR2ListRequestSchema,
          body => {
            const maxKeys = body.limit ?? DEFAULT_R2_LIST_LIMIT;
            return {
              fields: {
                maxKeys,
                prefix: body.prefix,
                delimiter: body.delimiter,
                cursor: body.cursor,
                hasPrefix: body.prefix !== undefined,
                hasCursor: body.cursor !== undefined,
              },
              preview: ` maxKeys=${maxKeys}`,
            };
          },
          (client, body, deadline) => client.list(body, deadline)
        )
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.r2Head,
      defineRoute(
        r2Definition(
          'head',
          InternalReadProxyR2HeadRequestSchema,
          body => ({ fields: { key: body.key } }),
          (client, body, deadline) => client.head(body, deadline)
        )
      ),
    ],
    [
      INTERNAL_READ_PROXY_PATHS.r2Get,
      defineRoute(
        r2Definition(
          'get',
          InternalReadProxyR2GetRequestSchema,
          body => {
            const offset = body.offset ?? 0;
            const length = body.length ?? INTERNAL_READ_PROXY_R2_DEFAULT_GET_LENGTH;
            return {
              fields: { key: body.key, offset, length },
              preview: ` offset=${offset} length=${length}`,
            };
          },
          (client, body, deadline) => client.get(body, deadline)
        )
      ),
    ],
  ];
}
