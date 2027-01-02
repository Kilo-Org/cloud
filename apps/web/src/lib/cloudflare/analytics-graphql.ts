import 'server-only';

import * as z from 'zod';

import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';

const CLOUDFLARE_ANALYTICS_GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
export const DEFAULT_CLOUDFLARE_ANALYTICS_TIMEOUT_MS = 10_000;

type CloudflareAnalyticsErrorClass = new (code: string, message: string) => Error;

const CloudflareDatasetSettingsSchema = z.object({
  enabled: z.boolean(),
  availableFields: z.array(z.string()),
  maxPageSize: z.number().int().positive(),
  maxNumberOfFields: z.number().int().positive(),
  notOlderThan: z.number().int().nonnegative(),
  maxDuration: z.number().int().positive(),
});

export type CloudflareDatasetSettings = z.infer<typeof CloudflareDatasetSettingsSchema>;

export const CloudflareGraphqlErrorsSchema = z
  .array(
    z
      .object({
        message: z.string().optional(),
        path: z.array(z.union([z.string(), z.number()])).optional(),
      })
      .passthrough()
  )
  .nullish();

export function cloudflareSettingsResponseSchema<K extends string>(datasetKey: K) {
  const settingsSchema = CloudflareDatasetSettingsSchema.optional();
  return z.object({
    data: z
      .object({
        viewer: z
          .object({
            accounts: z
              .array(
                z.object({
                  settings: z
                    .object({ [datasetKey]: settingsSchema } as Record<K, typeof settingsSchema>)
                    .optional(),
                })
              )
              .optional(),
          })
          .optional(),
      })
      .nullish(),
    errors: CloudflareGraphqlErrorsSchema,
  });
}

export function cloudflareSettingsQuery(datasetKey: string, operationName: string): string {
  return `
query ${operationName}($accountTag: String!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      settings {
        ${datasetKey} {
          enabled
          availableFields
          maxPageSize
          maxNumberOfFields
          notOlderThan
          maxDuration
        }
      }
    }
  }
}`;
}

type CloudflareAnalyticsResponseSizeLimit = {
  maxBytes: number;
  code: string;
  message: string;
};

type CloudflareAnalyticsRetainedSizeLimit = {
  retainedBytes: { value: number };
  maxBytes: number;
  code: string;
  message: string;
};

export async function postCloudflareAnalyticsGraphql(args: {
  fetchImpl: typeof fetch;
  token: string;
  timeoutMs: number;
  query: string;
  variables: Record<string, unknown>;
  ErrorClass: CloudflareAnalyticsErrorClass;
  responseSizeLimit: CloudflareAnalyticsResponseSizeLimit;
  retainedSizeLimit?: CloudflareAnalyticsRetainedSizeLimit;
}): Promise<unknown> {
  // Error messages must never include the bearer token, response body, or request headers.
  let response: Response;
  try {
    response = await args.fetchImpl(CLOUDFLARE_ANALYTICS_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        authorization: providerApiKeyHeaderValue(args.token, 'bearer'),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ query: args.query, variables: args.variables }),
      signal: AbortSignal.timeout(args.timeoutMs),
    });
  } catch (error) {
    const timedOut =
      (error instanceof Error || error instanceof DOMException) &&
      (error.name === 'AbortError' || error.name === 'TimeoutError');
    throw new args.ErrorClass(
      timedOut ? 'timeout' : 'network_error',
      timedOut
        ? `Cloudflare Analytics request timed out after ${args.timeoutMs}ms.`
        : 'Cloudflare Analytics request failed before receiving a response.'
    );
  }

  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new args.ErrorClass(
      'http_error',
      `Cloudflare Analytics returned HTTP ${response.status}. Verify the token scope and retry.`
    );
  }
  const { maxBytes } = args.responseSizeLimit;
  if (Number(response.headers.get('content-length')) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new args.ErrorClass(args.responseSizeLimit.code, args.responseSizeLimit.message);
  }
  const read = response.body
    ? await readBoundedBody(response.body, maxBytes)
    : { ok: true as const, bytes: new Uint8Array(0) };
  if (!read.ok) {
    if (read.reason === 'too_large') {
      throw new args.ErrorClass(args.responseSizeLimit.code, args.responseSizeLimit.message);
    }
    throw new args.ErrorClass('network_error', 'Cloudflare Analytics response could not be read.');
  }
  if (args.retainedSizeLimit) {
    args.retainedSizeLimit.retainedBytes.value += read.bytes.byteLength;
    if (args.retainedSizeLimit.retainedBytes.value > args.retainedSizeLimit.maxBytes) {
      throw new args.ErrorClass(args.retainedSizeLimit.code, args.retainedSizeLimit.message);
    }
  }

  try {
    return JSON.parse(new TextDecoder().decode(read.bytes)) as unknown;
  } catch {
    throw new args.ErrorClass('invalid_json', 'Cloudflare Analytics returned a non-JSON response.');
  }
}
