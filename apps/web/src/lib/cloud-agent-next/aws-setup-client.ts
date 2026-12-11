import 'server-only';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import { UpstreamApiError } from '@kilocode/web-shared/lib/trpc/transport';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { AWS_SETUP_ERRORS, type AwsSetupErrorCode } from '@kilocode/worker-utils/aws-onboarding';
import type { AwsSetupRequest } from '@kilocode/worker-utils/aws-onboarding-api';
import { STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP } from '@kilocode/sts-contracts';
import { CLOUD_AGENT_NEXT_CANONICAL_URL } from './sender-auth';

function knownError(code: string): code is AwsSetupErrorCode {
  return Object.hasOwn(AWS_SETUP_ERRORS, code);
}

/**
 * The route's credential: the confirmed Vercel production deployment is pinned to its one scoped
 * STS token, whatever any switch says, and never reads the shared secret. Every other deployment
 * keeps the shared secret, unchanged.
 */
async function awsSetupHeaders(base: string): Promise<Record<string, string>> {
  // Confirmed Vercel production always resolves `sts` inside `resolveServiceSenderAuth`, whatever
  // this caller passes, and a production token goes to the canonical origin only.
  const sender = resolveServiceSenderAuth({
    auth: 'legacy',
    url: base,
    productionOrigin: CLOUD_AGENT_NEXT_CANONICAL_URL,
    runtime: process.env,
  });
  return serviceSenderHeaders({
    sender,
    variable: 'CLOUD_AGENT_NEXT_API_URL',
    label: 'Cloud Agent Next AWS setup sender',
    request: STS_CLOUD_AGENT_NEXT_BYOC_AWS_SETUP,
    authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
    async legacyHeaders() {
      const secret = await readInternalApiSecret();
      if (!secret) throw new Error('AWS setup service unavailable');
      return { 'x-internal-api-key': secret };
    },
  });
}

/** Call only with ownership from auth context and ciphertext loaded from that owner's row. */
export async function awsSetupRequest<T>(
  input: AwsSetupRequest,
  schema: z.ZodType<T>,
  options: { markRetryableOutage?: boolean } = {}
): Promise<T> {
  try {
    const base = getEnvVariable('CLOUD_AGENT_NEXT_API_URL');
    if (!base) throw new Error('AWS setup service unavailable');
    const headers = await awsSetupHeaders(base);
    const response = await fetch(`${base}/internal/byoc/aws/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(55_000),
      cache: 'no-store',
      redirect: 'manual',
    });
    if (!response.body) throw new Error('AWS setup response is empty');
    const result = await readBoundedStream(response.body, 128 * 1024);
    if (!result.ok) throw new Error('AWS setup response is too large');
    const body: unknown = JSON.parse(new TextDecoder().decode(result.bytes));
    if (!response.ok) {
      const error = z.object({ error: z.string() }).safeParse(body);
      if (error.success && knownError(error.data.error)) {
        const retryableOutage =
          options.markRetryableOutage === true && error.data.error === 'byoc_aws_setup_unavailable';
        throw new TRPCError({
          // Kilo's own setup outage is worth another request; every other code names a stack,
          // role or trust-policy problem the customer must fix first.
          code:
            error.data.error === 'byoc_aws_setup_unavailable'
              ? 'SERVICE_UNAVAILABLE'
              : 'PRECONDITION_FAILED',
          message: AWS_SETUP_ERRORS[error.data.error],
          // Only a pending-draft check asks for this marker. Other actions keep the base error,
          // so the browser shows their failure at once instead of polling it away.
          ...(retryableOutage ? { cause: new UpstreamApiError(error.data.error) } : {}),
        });
      }
      throw new Error('AWS setup request failed');
    }
    return schema.parse(body);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: AWS_SETUP_ERRORS.byoc_aws_setup_unavailable,
    });
  }
}
