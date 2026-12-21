import 'server-only';

import { Suspense, type ReactNode } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  canManageOrganization,
  canManageOrganizationBilling,
} from '@kilocode/app-shared/organizations';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { PageLayout } from '@/components/PageLayout';
import { SetPageTitle } from '@/components/SetPageTitle';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';

export type IntegrationDetailSearchParams = Promise<{
  success?: string;
  error?: string;
  pending_approval?: string;
  org?: string;
  returnTo?: string;
}>;

type DetailRenderProps = {
  organizationId?: string;
  role?: OrganizationRole;
  search: Awaited<IntegrationDetailSearchParams>;
};

type IntegrationDetailRegistryEntry = {
  title: string;
  userSubtitle: string;
  organizationSubtitle: (organizationName: string) => string;
  render: (props: DetailRenderProps) => Promise<ReactNode>;
};

const integrationDetailRegistry = {
  [PLATFORM.GITHUB]: {
    title: 'GitHub Integration',
    userSubtitle: 'Set up personal repository access and optional Cloud Agent attribution',
    organizationSubtitle: organizationName =>
      `Connect the GitHub organizations whose repositories ${organizationName} can use.`,
    render: async ({ organizationId, search }) => {
      const { GitHubIntegrationDetails } =
        await import('@/components/integrations/GitHubIntegrationDetails');
      return (
        <GitHubIntegrationDetails
          organizationId={organizationId}
          success={search.success === 'installed'}
          userConnectionSuccess={search.success === 'user_connected'}
          error={search.error}
          pendingApproval={search.pending_approval === 'true'}
          existingPendingOrg={search.org}
          appReturnPath={
            search.returnTo ? (validateReturnPath(search.returnTo) ?? undefined) : undefined
          }
        />
      );
    },
  },
  [PLATFORM.GITLAB]: {
    title: 'GitLab Integration',
    userSubtitle: 'Manage your personal GitLab integration',
    organizationSubtitle: organizationName =>
      `Manage GitLab OAuth integration for ${organizationName}`,
    render: async ({ organizationId, role, search }) => {
      const { GitLabIntegrationDetails } =
        await import('@/components/integrations/GitLabIntegrationDetails');
      return (
        <GitLabIntegrationDetails
          organizationId={organizationId}
          success={search.success === 'connected'}
          error={search.error}
          // An organization render names the viewer's role, and the controls
          // appear for a role that may manage billing. The personal page has no
          // organization to govern, so it keeps its own controls.
          canManage={
            organizationId === undefined || (role != null && canManageOrganizationBilling(role))
          }
        />
      );
    },
  },
  [PLATFORM.BITBUCKET]: {
    title: 'Bitbucket Integration',
    userSubtitle: 'Bitbucket Cloud integrations are available to organizations only',
    organizationSubtitle: organizationName =>
      `Manage the Bitbucket Cloud integration for ${organizationName}`,
    render: async ({ organizationId, search }) => {
      if (!organizationId) notFound();
      return (
        <PrefetchedBitbucketIntegrationDetails
          organizationId={organizationId}
          error={search.error}
        />
      );
    },
  },
  [PLATFORM.SLACK]: {
    title: 'Slack Integration',
    userSubtitle: 'Connect your Slack workspace to receive notifications',
    organizationSubtitle: organizationName => `Manage Slack integration for ${organizationName}`,
    render: async ({ organizationId, search, role }) => {
      const { SlackIntegrationDetails } =
        await import('@/components/integrations/SlackIntegrationDetails');
      return (
        <SlackIntegrationDetails
          organizationId={organizationId}
          success={search.success === 'installed'}
          error={search.error}
          canManage={!role || role === 'owner' || role === 'admin'}
        />
      );
    },
  },
  [PLATFORM.DISCORD]: {
    title: 'Discord Integration',
    userSubtitle: 'Connect your Discord server to interact with Kilo',
    organizationSubtitle: organizationName => `Manage Discord integration for ${organizationName}`,
    render: async ({ organizationId, search }) => {
      const { DiscordIntegrationDetails } =
        await import('@/components/integrations/DiscordIntegrationDetails');
      return (
        <DiscordIntegrationDetails
          organizationId={organizationId}
          success={search.success === 'installed'}
          error={search.error}
        />
      );
    },
  },
  [PLATFORM.LINEAR]: {
    title: 'Linear Integration',
    userSubtitle: 'Connect your Linear workspace so Kilo can respond to @-mentions on issues',
    organizationSubtitle: organizationName => `Manage Linear integration for ${organizationName}`,
    render: async ({ organizationId, search, role }) => {
      const { LinearIntegrationDetails } =
        await import('@/components/integrations/LinearIntegrationDetails');
      return (
        <LinearIntegrationDetails
          organizationId={organizationId}
          success={search.success === 'installed'}
          error={search.error}
          canManage={!role || canManageOrganization(role)}
        />
      );
    },
  },
  [PLATFORM.DOLTHUB]: {
    title: 'DoltHub Integration',
    userSubtitle: 'Connect your DoltHub account to query versioned data',
    organizationSubtitle: organizationName => `Manage DoltHub integration for ${organizationName}`,
    render: async ({ organizationId, search, role }) => {
      const { DoltHubIntegrationDetails } =
        await import('@/components/integrations/DoltHubIntegrationDetails');
      return (
        <DoltHubIntegrationDetails
          organizationId={organizationId}
          success={search.success === 'installed'}
          error={search.error}
          canManage={!role || canManageOrganizationBilling(role)}
        />
      );
    },
  },
} satisfies Record<string, IntegrationDetailRegistryEntry>;

type IntegrationDetailPlatform = keyof typeof integrationDetailRegistry;

/** A slow backend must not hold the page; the client fetches what the server did not. */
const BITBUCKET_STATUS_PREFETCH_TIMEOUT_MS = 1500;

export async function PrefetchedBitbucketIntegrationDetails({
  organizationId,
  error,
}: {
  organizationId: string;
  error?: string;
}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const deadlineAt = Date.now() + BITBUCKET_STATUS_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext();
      if (Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      await queryClient.query(
        trpc.organizations.bitbucket.getStatus.queryOptions({ organizationId })
      );
    })();
    await Promise.race([
      prefetch,
      new Promise(resolve => {
        timeout = setTimeout(resolve, BITBUCKET_STATUS_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } catch (prefetchError) {
    // Prefetch failures are non-fatal: the client query still fetches and retries.
    Sentry.captureException(prefetchError);
  } finally {
    clearTimeout(timeout);
  }

  const { BitbucketIntegrationDetails } =
    await import('@/components/integrations/BitbucketIntegrationDetails');
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <BitbucketIntegrationDetails organizationId={organizationId} error={error} />
    </HydrationBoundary>
  );
}

const integrationDetailPlatformSet: ReadonlySet<string> = new Set(
  Object.keys(integrationDetailRegistry)
);

function isIntegrationDetailPlatform(platform: string): platform is IntegrationDetailPlatform {
  return integrationDetailPlatformSet.has(platform);
}

function getIntegrationDetailPlatform(platform: string): IntegrationDetailPlatform {
  if (!isIntegrationDetailPlatform(platform)) {
    notFound();
  }

  return platform;
}

function getIntegrationDetailEntry(
  platform: IntegrationDetailPlatform
): IntegrationDetailRegistryEntry {
  return integrationDetailRegistry[platform];
}

function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Button asChild variant="ghost" size="sm" className="gap-2">
      <Link href={href}>
        <ArrowLeft className="size-4" />
        {label}
      </Link>
    </Button>
  );
}

function IntegrationDetailsFallback() {
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="animate-pulse space-y-4">
          <div className="bg-muted h-20 rounded" />
          <div className="bg-muted h-32 rounded" />
        </div>
      </CardContent>
    </Card>
  );
}

async function PlatformIntegrationDetails({
  platform,
  organizationId,
  role,
  search,
}: DetailRenderProps & { platform: IntegrationDetailPlatform }) {
  return getIntegrationDetailEntry(platform).render({ organizationId, role, search });
}

function SuspendedIntegrationDetails(
  props: DetailRenderProps & { platform: IntegrationDetailPlatform }
) {
  return (
    <Suspense fallback={<IntegrationDetailsFallback />}>
      <PlatformIntegrationDetails {...props} />
    </Suspense>
  );
}

export async function UserIntegrationDetailPage({
  platform,
  searchParams,
}: {
  platform: string;
  searchParams: IntegrationDetailSearchParams;
}) {
  const detailPlatform = getIntegrationDetailPlatform(platform);
  if (detailPlatform === PLATFORM.BITBUCKET) notFound();
  const entry = getIntegrationDetailEntry(detailPlatform);
  await getUserFromAuthOrRedirect('/users/sign_in');
  const search = await searchParams;
  const returnTo = search.returnTo ? validateReturnPath(search.returnTo) : null;

  return (
    <PageLayout
      title={entry.title}
      subtitle={entry.userSubtitle}
      headerActions={
        <BackLink
          href={returnTo ?? '/integrations'}
          label={returnTo ? 'Return to setup' : 'Back to Integrations'}
        />
      }
    >
      <SuspendedIntegrationDetails
        platform={detailPlatform}
        search={{ ...search, returnTo: returnTo ?? undefined }}
      />
    </PageLayout>
  );
}

export async function OrganizationIntegrationDetailPage({
  params,
  platform,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  platform: string;
  searchParams: IntegrationDetailSearchParams;
}) {
  const detailPlatform = getIntegrationDetailPlatform(platform);
  const entry = getIntegrationDetailEntry(detailPlatform);
  const search = await searchParams;
  const returnTo = search.returnTo ? validateReturnPath(search.returnTo) : null;

  return (
    <OrganizationByPageLayout
      params={params}
      render={({ role, organization }) => (
        <>
          <div className="space-y-4">
            <BackLink
              href={returnTo ?? `/organizations/${organization.id}/integrations`}
              label={returnTo ? 'Return to setup' : 'Back to Integrations'}
            />
            <SetPageTitle title={entry.title} />
            <p className="text-muted-foreground">{entry.organizationSubtitle(organization.name)}</p>
          </div>

          <SuspendedIntegrationDetails
            platform={detailPlatform}
            organizationId={organization.id}
            role={role}
            search={{ ...search, returnTo: returnTo ?? undefined }}
          />
        </>
      )}
    />
  );
}
