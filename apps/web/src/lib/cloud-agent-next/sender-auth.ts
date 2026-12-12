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
import { isLocalStsIssuer } from '@kilocode/web-shared/lib/sts-deployment';
import {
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
type SenderSwitch = 'CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH' | 'CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH';
type ResolvedSender = 'legacy' | 'sts' | 'local-sts';

export const CLOUD_AGENT_NEXT_CANONICAL_URL = 'https://cloud-agent-next.kilosessions.ai';

const localWorkerOrigin = resourceOriginOf('development', 'cloud-agent-next');

/** The confirmed production deployment sends only scoped STS, so its switch is pinned there. */
function resolveSender(variable: SenderSwitch, url: string): ResolvedSender {
  const production = isConfirmedProductionRuntime();
  const mode = production ? 'sts' : getEnvVariable(variable);
  if (mode === '' || mode === 'legacy') return 'legacy';
  if (mode !== 'sts') throw new Error(`${variable} must be legacy or sts`);
  if (!isWebStsWorkload()) {
    throw new Error(`${variable}=sts requires the production web workload`);
  }
  if (production && url === CLOUD_AGENT_NEXT_CANONICAL_URL) return 'sts';
  // Local development: the receiver requires Web STS there too, so allow the
  // exact pinned loopback Worker with the pinned local STS issuer, and
  // nothing else. Local means outside Vercel with both Vercel env labels
  // unset, matching the Web receiver's own local-deployment gate.
  if (
    process.env.VERCEL === undefined &&
    process.env.VERCEL_ENV === undefined &&
    process.env.VERCEL_TARGET_ENV === undefined &&
    localWorkerOrigin !== null &&
    url === localWorkerOrigin &&
    // Exactly the receiver's local issuer: the isolated dev-stack STS whose local `web` workload
    // identity holds the prepare grant. Any other loopback STS URL is a different issuer the
    // receiver does not recognize.
    isLocalStsIssuer(getEnvVariable('STS_URL'))
  ) {
    return 'local-sts';
  }
  throw new Error(
    production
      ? `${variable}=sts requires the canonical Cloud Agent Next URL`
      : `${variable}=sts requires the production web workload`
  );
}

const productionSender: ServiceSenderAuth = { kind: 'sts', environment: 'production' };

/**
 * The local mints whose dispatch path classifies a failed read as a retryable credential
 * failure: the procedures whose sender failure the Cloud Agent client answers as retryable.
 * Every other caller keeps the scope-specific base error it had before the switch.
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
  variable: SenderSwitch,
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
        variable,
        label: 'Cloud Agent Next sender',
        request,
        legacyHeaders,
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

const TRPC_SWITCH = 'CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH';
const INTERNAL_SWITCH = 'CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH';

export async function cloudAgentTrpcHeaders(
  url: string,
  procedure: string,
  skipBalanceCheck: boolean,
  delegatedAuthority: boolean
): Promise<Record<string, string>> {
  const resolved = resolveSender(TRPC_SWITCH, url);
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
      : procedure === 'initiateFromKilocodeSessionV2' || procedure === 'sendMessageV2');
  const [actionCredential, bypassCredential] = await Promise.all([
    action && mint(TRPC_SWITCH, action, resolved, procedure),
    bypass
      ? mint(TRPC_SWITCH, STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS, resolved, procedure)
      : undefined,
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
    resolveSender(TRPC_SWITCH, url) !== 'legacy' ? { ...init, redirect: 'error' } : init
  );
}

export async function cloudAgentInternalAuth(
  url: string,
  scope: CloudAgentScope,
  json = false
): Promise<{ headers: Record<string, string>; redirect?: 'error' }> {
  const contentHeaders: Record<string, string> = json ? { 'content-type': 'application/json' } : {};
  const resolved = resolveSender(INTERNAL_SWITCH, url);
  if (resolved === 'legacy') {
    return { headers: { ...contentHeaders, ...(await legacyHeaders()) } };
  }
  return {
    headers: {
      ...contentHeaders,
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await mint(INTERNAL_SWITCH, scope, resolved),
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
  const resolved = resolveSender(INTERNAL_SWITCH, baseUrl);
  const sts = resolved !== 'legacy';
  const budget = CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  const deadline = sts ? performance.now() + budget : 0;
  const auth = sts
    ? { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await mint(INTERNAL_SWITCH, scope, resolved) }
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
