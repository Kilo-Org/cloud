import type { z } from 'zod';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { O11Y_SERVICE_URL, STS_URL } from '@kilocode/web-shared/lib/config.server';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { stsIssuerOfDeployment } from '@kilocode/web-shared/lib/sts-deployment';
import {
  o11yStsEnvironmentOf,
  o11yStsOriginOf,
  type O11yStsEnvironment,
} from '@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics-sender';
import type { VercelRuntime } from '@kilocode/web-shared/lib/service-sender-auth';
import type { O11yAlertingMethod, O11yAlertingToken } from './o11y-alerting-sts';

/** The client of o11y's `/alerting/*` admin routes, for the admin alerts router. */

export class O11yRequestError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * The o11y alerting client's credential: an STS service token in `Authorization: Bearer`, scoped to
 * the method (`o11y-alerting-sts.ts`), only to o11y's production origin. A process outside Vercel
 * (local development) sends only to o11y's local origin, minting from the issuer its own `STS_URL`
 * names.
 *
 * An `O11Y_SERVICE_URL` that is not o11y's origin refuses every request with an error the admin
 * page shows. o11y refuses the retired shared secret.
 */
type O11yAlertingRefusal = 'sts_production_only' | 'origin_mismatch';

export type O11yAlertingSender =
  | { kind: 'sts'; environment: O11yStsEnvironment }
  | { kind: 'refused'; reason: O11yAlertingRefusal };

export function resolveO11yAlertingSender(config: {
  serviceUrl: string;
  runtime: VercelRuntime;
}): O11yAlertingSender {
  const environment = o11yStsEnvironmentOf(config.runtime);
  if (environment === null) return { kind: 'refused', reason: 'sts_production_only' };
  const origin = URL.canParse(config.serviceUrl) ? new URL(config.serviceUrl).origin : null;
  if (origin === null || origin !== o11yStsOriginOf(environment, config.runtime)) {
    return { kind: 'refused', reason: 'origin_mismatch' };
  }
  return { kind: 'sts', environment };
}

const REFUSAL_MESSAGES: Readonly<Record<O11yAlertingRefusal, string>> = {
  sts_production_only: 'o11y alerting is for Vercel production only',
  origin_mismatch: "O11Y_SERVICE_URL is not o11y's origin for STS",
};

const sender = resolveO11yAlertingSender({
  serviceUrl: O11Y_SERVICE_URL,
  runtime: process.env,
});

/** The credential header of one request; throws `O11yRequestError` rather than send without one. */
async function credentialHeaders(
  method: O11yAlertingMethod,
  signal?: AbortSignal
): Promise<Record<string, string>> {
  switch (sender.kind) {
    case 'refused':
      console.error('o11y alerting: invalid sender configuration; request refused', {
        reason: sender.reason,
      });
      throw new O11yRequestError(REFUSAL_MESSAGES[sender.reason], 500);
    case 'sts': {
      let read: O11yAlertingToken;
      try {
        // Loaded only for an STS send, so a refusing deployment never evaluates the token client
        // or the Vercel OIDC exchange.
        const { o11yAlertingToken } = await import('./o11y-alerting-sts');
        // o11y's local origin verifies the issuer this deployment names (`sts-local`'s loopback
        // one on a local run); a deployment that names none mints from its environment's. A set
        // `STS_URL` that names no issuer for this deployment is stale: fail closed.
        const deploymentIssuer = stsIssuerOfDeployment(process.env, STS_URL);
        if (STS_URL !== '' && deploymentIssuer === null)
          throw new Error('STS_URL does not match this deployment STS issuer');
        read = await o11yAlertingToken(
          deploymentIssuer ?? STS_ISSUERS[sender.environment],
          method,
          signal
        );
      } catch (error) {
        read = {
          kind: 'failed',
          failure: { errorName: error instanceof Error ? error.name : typeof error },
        };
      }
      if (read.kind === 'deadline') {
        throw new O11yRequestError('o11y alerting deadline exceeded', 504);
      }
      if (read.kind === 'failed') {
        console.error('o11y alerting: no STS token; request refused', read.failure);
        throw new O11yRequestError('No STS service token for o11y alerting; try again', 503);
      }
      return { Authorization: providerApiKeyHeaderValue(read.token, 'bearer') };
    }
  }
}

function getO11yUrl(pathname: string, searchParams?: URLSearchParams): string {
  if (!O11Y_SERVICE_URL) {
    throw new Error('O11Y_SERVICE_URL is not configured');
  }
  const url = new URL(pathname, O11Y_SERVICE_URL);
  if (searchParams) {
    url.search = searchParams.toString();
  }
  return url.toString();
}

type FetchO11yJsonParams<T> = {
  path: string;
  schema: z.ZodSchema<T>;
  method?: O11yAlertingMethod;
  body?: unknown;
  searchParams?: URLSearchParams;
  signal?: AbortSignal;
  errorMessage: string;
  parseErrorMessage: string;
};

export async function fetchO11yJson<T>({
  path,
  schema,
  method = 'GET',
  body,
  searchParams,
  signal,
  errorMessage,
  parseErrorMessage,
}: FetchO11yJsonParams<T>): Promise<T> {
  const url = getO11yUrl(path, searchParams);
  const response = await fetch(url, {
    method,
    signal,
    cache: 'no-store',
    headers: {
      ...(await credentialHeaders(method, signal)),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    // The credential is for this origin only; a redirect never carries it elsewhere.
    redirect: 'error',
  }).catch(() => {
    throw new O11yRequestError('o11y alerting request failed', 502);
  });

  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new O11yRequestError(errorMessage, response.status);
  }

  const data: unknown = await response.json().catch(() => {
    throw new O11yRequestError(parseErrorMessage, 502);
  });
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new O11yRequestError(parseErrorMessage, 502);
  }

  return parsed.data;
}
