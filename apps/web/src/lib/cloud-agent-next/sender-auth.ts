import 'server-only';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { isConfirmedProductionRuntime } from '@kilocode/web-shared/lib/config.server';
import {
  ServiceSenderCredentialError,
  isWebStsWorkload,
  type ServiceSenderAuth,
  serviceSenderCredentialError,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import { isLocalStsIssuer, isOutsideVercel } from '@kilocode/web-shared/lib/sts-deployment';
import {
  CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN,
  STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
  STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP,
  STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
} from '@kilocode/sts-contracts';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import {
  BALANCE_BYPASS_AUTHORIZATION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  ServiceFetchTimeoutError,
  fetchWithinBudget,
  readJsonWithinBudget,
  withinBudget,
} from '@/lib/bounded-service-fetch';

type CloudAgentScope = { audience: 'cloud-agent-next'; scope: `cloud-agent-next:${string}` };
type ResolvedSender = 'legacy' | 'sts' | 'local-sts';

export const CLOUD_AGENT_NEXT_CANONICAL_URL = CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN;

const localWorkerOrigin = resourceOriginOf('development', 'cloud-agent-next');
const localWorkerPort = localWorkerOrigin === null ? null : Number(new URL(localWorkerOrigin).port);

function resolveSender(url: string, route: 'trpc' | 'internal'): ResolvedSender {
  const production = isConfirmedProductionRuntime();
  if (production) {
    if (!isWebStsWorkload() || url !== CLOUD_AGENT_NEXT_CANONICAL_URL) {
      throw new Error(
        'Cloud Agent Next STS requires the production Web workload and canonical URL'
      );
    }
    return 'sts';
  }
  // The local profile admits STS on tRPC, but internal HTTP still requires the shared key.
  if (
    route === 'trpc' &&
    isOutsideVercel(process.env) &&
    // Exactly the receiver's local issuer: the isolated dev-stack STS whose local `web` workload
    // identity holds the prepare grant. Any other loopback STS URL is a different issuer the
    // receiver does not recognize.
    isLocalStsIssuer(getEnvVariable('STS_URL'))
  ) {
    const offset = Number(process.env.KILO_PORT_OFFSET ?? 0);
    const port = localWorkerPort === null ? 0 : localWorkerPort + offset;
    if (
      !isWebStsWorkload() ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      port <= 0 ||
      port > 65_535 ||
      (url !== `http://localhost:${port}` && url !== `http://127.0.0.1:${port}`)
    ) {
      throw new Error('Cloud Agent Next STS requires the Web workload and canonical local URL');
    }
    return 'local-sts';
  }
  return 'legacy';
}

const productionSender: ServiceSenderAuth = { kind: 'sts', environment: 'production' };

/**
 * The local mints whose dispatch path classifies a failed read as a retryable credential
 * failure: the procedures whose sender failure the Cloud Agent client answers as retryable.
 * Every other caller keeps the scope-specific base error.
 */
const CLASSIFIED_LOCAL_MINT_PROCEDURES: ReadonlySet<string> = new Set([
  'sendMessageV2',
  'prepareSession',
  'initiateFromKilocodeSessionV2',
]);

async function legacyHeaders() {
  return { 'x-internal-api-key': await readInternalApiSecret() };
}

async function mint(
  request: CloudAgentScope,
  resolved: ResolvedSender,
  procedure?: string
): Promise<string> {
  // Unlike a failed read, a budget timeout is classified only on the send path; every other
  // caller keeps the budget error.
  const retryableTimeout = procedure === 'sendMessageV2';
  try {
    if (resolved === 'local-sts') {
      // Dynamic on purpose: a legacy deployment never loads the token client. A development read
      // mints only from the loopback issuer `STS_URL` names, never from production.
      const { stsCallerToken, stsTokenFailure } =
        await import('@kilocode/web-shared/lib/sts-service-tokens');
      const token = await withinBudget(
        stsCallerToken('development', request).catch((error: unknown) => {
          // Only a dispatch path maps this as a retryable credential failure; every other
          // caller keeps the scope-specific base error it had before the switch.
          if (procedure !== undefined && CLASSIFIED_LOCAL_MINT_PROCEDURES.has(procedure)) {
            throw serviceSenderCredentialError(stsTokenFailure(error));
          }
          throw new Error(`No STS service token for ${request.scope}; try again`);
        }),
        CONTROL_PLANE_UPSTREAM_BUDGET_MS
      );
      return `Bearer ${token}`;
    }
    const { Authorization } = await withinBudget(
      serviceSenderHeaders({
        sender: productionSender,
        variable: 'CLOUD_AGENT_NEXT_API_URL',
        label: 'Cloud Agent Next sender',
        request,
      }),
      CONTROL_PLANE_UPSTREAM_BUDGET_MS
    );
    return Authorization;
  } catch (error) {
    // The mint spent the whole control-plane budget, so there is no credential and the request
    // was never sent. A send can retry it; every other caller keeps the budget error.
    if (retryableTimeout && error instanceof ServiceFetchTimeoutError) {
      throw new ServiceSenderCredentialError({ kind: 'unavailable', reason: 'timeout' });
    }
    throw error;
  }
}

export async function cloudAgentTrpcHeaders(
  url: string,
  procedure: string,
  skipBalanceCheck: boolean,
  delegatedAuthority: boolean,
  autoInitiate = false
): Promise<Record<string, string>> {
  const resolved = resolveSender(url, 'trpc');
  if (resolved === 'legacy') {
    return skipBalanceCheck
      ? { 'x-skip-balance-check': 'true', ...(await legacyHeaders()) }
      : legacyHeaders();
  }
  const action =
    procedure === 'prepareSession'
      ? STS_CLOUD_AGENT_NEXT_SESSION_PREPARE
      : procedure === 'cleanupSession'
        ? STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP
        : undefined;
  const bypass =
    skipBalanceCheck &&
    (delegatedAuthority
      ? procedure === 'prepareSession'
      : procedure === 'initiateFromKilocodeSessionV2' ||
        procedure === 'sendMessageV2' ||
        (procedure === 'prepareSession' && autoInitiate));
  const [actionCredential, bypassCredential] = await Promise.all([
    action && mint(action, resolved, procedure),
    bypass ? mint(STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS, resolved, procedure) : undefined,
  ]);
  return {
    ...(actionCredential && { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: actionCredential }),
    ...(bypassCredential && {
      'x-skip-balance-check': 'true',
      [BALANCE_BYPASS_AUTHORIZATION_HEADER]: bypassCredential,
    }),
  };
}

export function cloudAgentTrpcFetch(url: string, input: RequestInfo | URL, init?: RequestInit) {
  return fetch(
    input,
    resolveSender(url, 'trpc') !== 'legacy' ? { ...init, redirect: 'error' } : init
  );
}

export async function cloudAgentInternalAuth(
  url: string,
  scope: CloudAgentScope,
  json = false
): Promise<{ headers: Record<string, string>; redirect?: 'error' }> {
  const contentHeaders: Record<string, string> = json ? { 'content-type': 'application/json' } : {};
  const resolved = resolveSender(url, 'internal');
  if (resolved === 'legacy') {
    return { headers: { ...contentHeaders, ...(await legacyHeaders()) } };
  }
  return {
    headers: {
      ...contentHeaders,
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await mint(scope, resolved),
    },
    redirect: 'error',
  };
}

export async function readCloudAgentBillingJson(
  baseUrl: string,
  path: string,
  scope: CloudAgentScope
): Promise<unknown> {
  const url = `${baseUrl}${path}`;
  const resolved = resolveSender(baseUrl, 'internal');
  const sts = resolved !== 'legacy';
  const budget = CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  const deadline = sts ? performance.now() + budget : 0;
  const auth = sts
    ? { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await mint(scope, resolved) }
    : await legacyHeaders();

  let response: Response;
  if (sts) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new ServiceFetchTimeoutError(budget);
    response = await fetchWithinBudget(
      url,
      { headers: auth, cache: 'no-store', redirect: 'error' },
      { budgetMs: remaining }
    );
  } else {
    response = await fetchWithinBudget(url, { headers: auth, cache: 'no-store' });
  }

  if (!response.ok) {
    if (sts) void response.body?.cancel().catch(() => undefined);
    throw new Error('Cloud Agent billing status is unavailable');
  }
  if (!sts) return response.json();

  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    void response.body?.cancel().catch(() => undefined);
    throw new ServiceFetchTimeoutError(remaining, budget, 'response_body');
  }
  return readJsonWithinBudget(response, remaining, budget);
}
