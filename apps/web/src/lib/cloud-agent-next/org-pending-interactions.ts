import 'server-only';
import { createTRPCUntypedClient, httpLink, TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import {
  STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD,
  STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT,
} from '@kilocode/sts-contracts';
import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_ENDPOINTS,
  UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH,
  UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH,
  SelectedOrganizationCurrentResponseSchema,
  resourceOriginOf,
  type OrgPendingInteractionsGrant,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { queryOrgPendingInteractionsTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { stsEnvironmentOfRuntime } from '@kilocode/web-shared/lib/sts-deployment';
import { stsCallerToken, stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS, untilAborted } from '@/lib/bounded-service-fetch';

export async function queryOrgPendingInteractions(
  { environment, ...grant }: OrgPendingInteractionsGrant & { environment: UtsEnvironment },
  userId: string,
  headers: Headers | undefined,
  input: { organizationId: string; cloudAgentSessionId: string }
): Promise<unknown> {
  const authorization = headers?.get('authorization');
  if (
    !authorization ||
    userId !== grant.subject ||
    input.organizationId.toLowerCase() !== grant.organizationId
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }
  const unavailable = () =>
    new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Pending interactions are temporarily unavailable',
    });
  const worker = resourceOriginOf(environment, 'cloud-agent-next');
  const senderEnvironment = stsEnvironmentOfRuntime(process.env);
  const local = environment === 'development' && senderEnvironment === 'development';
  const production =
    environment === 'production' &&
    senderEnvironment === 'production' &&
    (process.env.KILO_STS_WORKLOAD ?? 'web') === 'web';
  if (worker === null || (!local && !production)) throw unavailable();
  const signal = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  try {
    const mint = (
      scope:
        | typeof STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT
        | typeof STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD
    ) => (local ? stsCallerToken('development', scope) : stsServiceToken('production', scope));
    const issuer = UTS_ENDPOINTS[environment].issuer;
    const path =
      grant.scope === KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE
        ? UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH
        : UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH;
    // Both credentials are independent; start the forward mint beside the lookup mint so they
    // share one round-trip, but settle the forward mint into a value immediately: its failure
    // must never preempt the UTS `current` check or the database lookup below, and never surface
    // as an unhandled rejection while those run.
    const forwardResultPromise = mint(STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD).then(
      token => ({ ok: true as const, token }),
      (error: unknown) => ({ ok: false as const, error })
    );
    // The session ownership read is independent of the UTS `current` grant check. Start it
    // beside the mint and settle it into a result so a database rejection neither triggers an
    // unhandled rejection nor preempts the UTS `current` outcome below.
    const sessionResultPromise = untilAborted(
      queryOrgPendingInteractionsTarget(db, {
        kiloUserId: userId,
        cloudAgentSessionId: input.cloudAgentSessionId,
        organizationId: grant.organizationId,
      }),
      signal
    ).then(
      session => ({ ok: true as const, session }),
      (error: unknown) => ({ ok: false as const, error })
    );
    const lookupProof = await untilAborted(
      mint(STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT),
      signal
    );
    const response = await fetch(`${issuer}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${lookupProof}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(grant),
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    const { current } = SelectedOrganizationCurrentResponseSchema.parse(await response.json());
    if (!current) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Organization sign-in is no longer current',
      });
    }
    const sessionResult = await sessionResultPromise;
    if (!sessionResult.ok) throw sessionResult.error;
    const session = sessionResult.session;
    if (!session) throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
    const forwardResult = await untilAborted(forwardResultPromise, signal);
    if (!forwardResult.ok) throw forwardResult.error;
    const forwardProof = forwardResult.token;
    const workerClient = createTRPCUntypedClient({
      links: [
        httpLink({
          url: `${worker}/trpc`,
          headers: {
            Authorization: authorization,
            [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${forwardProof}`,
            'x-kilocode-organizationid': grant.organizationId,
          },
          fetch: (url, init) => {
            signal.throwIfAborted();
            return fetch(url, { ...init, redirect: 'error', cache: 'no-store' });
          },
        }),
      ],
    });
    return await workerClient.query(
      'getPendingInteractions',
      {
        cloudAgentSessionId: input.cloudAgentSessionId,
        organizationId: grant.organizationId,
        expectedKiloSessionId: session.kiloSessionId,
        expectedWorktreeId: session.worktreeId,
      },
      { signal }
    );
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (error instanceof TRPCClientError) {
      const { code } = readCloudAgentErrorFields(error);
      if (code === 'UNAUTHORIZED') {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Credential is no longer current' });
      }
      if (code === 'FORBIDDEN') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
      }
    }
    throw unavailable();
  }
}
