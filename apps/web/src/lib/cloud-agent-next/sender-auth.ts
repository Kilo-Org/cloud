import 'server-only';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import {
  type ServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import {
  STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
  STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP,
  STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
} from '@kilocode/sts-contracts';
import {
  BALANCE_BYPASS_AUTHORIZATION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS, withinBudget } from '@/lib/bounded-service-fetch';

type CloudAgentScope = { audience: 'cloud-agent-next'; scope: `cloud-agent-next:${string}` };
type SenderSwitch = 'CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH' | 'CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH';

function resolveSender(variable: SenderSwitch, url: string) {
  const mode = getEnvVariable(variable);
  if (mode === '' || mode === 'legacy') return 'legacy';
  if (mode !== 'sts') throw new Error(`${variable} must be legacy or sts`);
  if (
    process.env.VERCEL_ENV !== 'production' ||
    process.env.VERCEL_TARGET_ENV !== 'production' ||
    (process.env.KILO_STS_WORKLOAD ?? 'web') !== 'web'
  ) {
    throw new Error(`${variable}=sts requires the production web workload`);
  }
  if (url !== 'https://cloud-agent-next.kilosessions.ai') {
    throw new Error(`${variable}=sts requires the canonical Cloud Agent Next URL`);
  }
  return 'sts';
}

const productionSender: ServiceSenderAuth = { kind: 'sts', environment: 'production' };

async function legacyHeaders() {
  return { 'x-internal-api-key': await readInternalApiSecret() };
}

async function mint(variable: SenderSwitch, request: CloudAgentScope): Promise<string> {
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
}

const TRPC_SWITCH = 'CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH';
const INTERNAL_SWITCH = 'CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH';

const balanceProcedures: Readonly<Record<string, true>> = {
  prepareSession: true,
  initiateFromKilocodeSessionV2: true,
  sendMessageV2: true,
};

export async function cloudAgentTrpcHeaders(
  url: string,
  procedure: string,
  skipBalanceCheck: boolean
): Promise<Record<string, string>> {
  if (resolveSender(TRPC_SWITCH, url) === 'legacy') {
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
  const bypass = skipBalanceCheck && Object.hasOwn(balanceProcedures, procedure);
  const [actionCredential, bypassCredential] = await Promise.all([
    action && mint(TRPC_SWITCH, action),
    bypass ? mint(TRPC_SWITCH, STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS) : undefined,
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
    resolveSender(TRPC_SWITCH, url) === 'sts' ? { ...init, redirect: 'error' } : init
  );
}

export async function cloudAgentInternalAuth(
  url: string,
  scope: CloudAgentScope,
  json = false
): Promise<{ headers: Record<string, string>; redirect?: 'error' }> {
  const contentHeaders: Record<string, string> = json ? { 'content-type': 'application/json' } : {};
  if (resolveSender(INTERNAL_SWITCH, url) === 'legacy') {
    return { headers: { ...contentHeaders, ...(await legacyHeaders()) } };
  }
  return {
    headers: {
      ...contentHeaders,
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await mint(INTERNAL_SWITCH, scope),
    },
    redirect: 'error',
  };
}
