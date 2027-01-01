import { Suspense, type ComponentProps } from 'react';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import {
  DEFAULT_SERVER_PREFETCH_TIMEOUT_MS,
  runBoundedServerPrefetch,
} from '@/lib/trpc/server-prefetch';
import { OrganizationDashboard } from '@/components/organizations/OrganizationDashboard';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import type { InitialSsoConfig } from '@/components/organizations/SSOSignupCard';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  TOPUP_AMOUNT_QUERY_STRING_KEY,
  TOPUP_TRANSACTION_QUERY_STRING_KEY,
} from '@kilocode/web-shared/lib/organizations/constants';
import { isKiloEncryptEnabled } from '@kilocode/app-shared/organizations';
import { isLocalSessionSyncPolicyAvailable } from '@/lib/organizations/local-session-sync-policy';
import { readOrganizationSsoStatus } from '@/lib/organizations/sso-status';

type InitialSsoConfigResult = InitialSsoConfig | undefined;

async function loadInitialSsoConfig(organizationId: string): Promise<InitialSsoConfigResult> {
  try {
    const read = await readOrganizationSsoStatus(organizationId);
    return read === false ? false : { kind: 'status' as const, ...read.status };
  } catch {
    // Fall back to the client read. On failure, shell mode renders a retryable
    // error card, while the dashboard hides the card so the page stays usable.
    return undefined;
  }
}

function startBoundedInitialSsoConfigLoad(organizationId: string): Promise<InitialSsoConfigResult> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<InitialSsoConfigResult>(resolve => {
    timeout = setTimeout(() => resolve(undefined), DEFAULT_SERVER_PREFETCH_TIMEOUT_MS);
  });
  return Promise.race([loadInitialSsoConfig(organizationId), deadline]).finally(() => {
    if (timeout !== undefined) clearTimeout(timeout);
  });
}

function startOrganizationMembersPrefetch({
  organizationId,
  plan,
  parentOrganizationId,
  isSupport,
}: {
  organizationId: string;
  plan: ComponentProps<typeof OrganizationDashboard>['plan'];
  parentOrganizationId: string | null;
  isSupport: boolean;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  let ssoConfigPromise: Promise<InitialSsoConfigResult> | undefined;
  const prefetch = runBoundedServerPrefetch({
    queryClient,
    reportErrorsAfterTimeout: true,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      // getServerComponentAuth is request-cached, so this reuses the identity
      // already resolved by the layout instead of authenticating again.
      const auth = await getServerComponentAuth();
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });

      const shouldPrefetchSso = !isSupport && plan === 'enterprise';
      const isRootOrganization = parentOrganizationId === null;
      // Root organizations cannot inherit an SSO policy, so the WorkOS status
      // read starts alongside the members query. Child organizations wait for
      // the members result to confirm whether they inherit their parent's SSO.
      // The SSO read is exposed as a separate promise so it never gates the
      // dashboard render; the SSO card awaits it in its own Suspense boundary.
      if (shouldPrefetchSso && isRootOrganization) {
        ssoConfigPromise = startBoundedInitialSsoConfigLoad(organizationId);
      }

      const members = await queryClient.query(
        trpc.organizations.withMembers.queryOptions(
          { organizationId },
          { trpc: { context: { skipBatch: true } } }
        )
      );
      if (isTimedOut() || Date.now() >= deadlineAt) return;

      if (shouldPrefetchSso && !isRootOrganization) {
        if (members?.effectiveSsoPolicy?.source !== 'direct_parent') {
          ssoConfigPromise = startBoundedInitialSsoConfigLoad(organizationId);
        }
      }
    },
  });
  return { queryClient, prefetch, getSsoConfigPromise: () => ssoConfigPromise };
}

function OrganizationDashboardLoading() {
  return <div className="h-full w-full" aria-busy="true" />;
}

async function OrganizationDashboardContent({
  queryClient,
  prefetch,
  getSsoConfigPromise,
  organizationId,
  role,
  topupAmount,
  topupTransactionId,
  isGuardrailsEnabled,
  showLocalSessionSync,
  plan,
  parentOrganizationId,
}: {
  queryClient: QueryClient;
  prefetch: Promise<void>;
  getSsoConfigPromise: () => Promise<InitialSsoConfigResult> | undefined;
  organizationId: string;
  role: OrganizationRole;
  topupAmount: number;
  topupTransactionId?: string;
  isGuardrailsEnabled: boolean;
  showLocalSessionSync: boolean;
  plan?: ComponentProps<typeof OrganizationDashboard>['plan'];
  parentOrganizationId?: string | null;
}) {
  await prefetch;
  const ssoConfigPromise = getSsoConfigPromise();
  const state = dehydrate(queryClient);
  // The request-local client only existed to seed the prefetched queries.
  queryClient.clear();
  return (
    <HydrationBoundary state={state}>
      <OrganizationDashboard
        organizationId={organizationId}
        role={role}
        topupAmount={topupAmount}
        topupTransactionId={topupTransactionId}
        isGuardrailsEnabled={isGuardrailsEnabled}
        showLocalSessionSync={showLocalSessionSync}
        plan={plan}
        parentOrganizationId={parentOrganizationId}
        ssoConfigPromise={ssoConfigPromise}
      />
    </HydrationBoundary>
  );
}

export default async function OrganizationByIdPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string>>;
}) {
  const search = new URLSearchParams(await searchParams);
  const topupAmount = Number.parseFloat(search.get(TOPUP_AMOUNT_QUERY_STRING_KEY) || '0') || 0;
  const topupTransactionId = search.get(TOPUP_TRANSACTION_QUERY_STRING_KEY) || undefined;
  const showLocalSessionSync = isLocalSessionSyncPolicyAvailable();

  return (
    <OrganizationByPageLayout
      params={params}
      supportRead="/organizations/[id]"
      render={({ role, organization, isSupport }) => {
        const { queryClient, prefetch, getSsoConfigPromise } = startOrganizationMembersPrefetch({
          organizationId: organization.id,
          plan: organization.plan,
          parentOrganizationId: organization.parent_organization_id,
          isSupport,
        });
        return (
          <Suspense fallback={<OrganizationDashboardLoading />}>
            <OrganizationDashboardContent
              queryClient={queryClient}
              prefetch={prefetch}
              getSsoConfigPromise={getSsoConfigPromise}
              organizationId={organization.id}
              role={role}
              topupAmount={topupAmount}
              topupTransactionId={topupTransactionId}
              isGuardrailsEnabled={isKiloEncryptEnabled(organization.settings)}
              showLocalSessionSync={showLocalSessionSync}
              plan={organization.plan}
              parentOrganizationId={organization.parent_organization_id}
            />
          </Suspense>
        );
      }}
    />
  );
}
