import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { rootRouter } from '@/routers/root-router';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  APP_SHELL_PREFIX,
  buildAppShellConnectPath,
  type AppShellPlatform,
} from '@/lib/app-shell/shell-paths';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';
import {
  canManageIntegration,
  type IntegrationDetailPlatform,
} from '@/lib/integrations/integration-detail-config';

export type IntegrationDetailSearchParams = Promise<{
  success?: string;
  error?: string;
  pending_approval?: string;
  org?: string;
  returnTo?: string;
}>;

export type WebIntegrationDetailRenderProps = {
  surface: 'web';
  platform: IntegrationDetailPlatform;
  organizationId?: string;
  role?: OrganizationRole;
  search: Awaited<IntegrationDetailSearchParams>;
};

export type AppShellIntegrationDetailRenderProps = {
  surface: 'app-shell';
  platform: AppShellPlatform;
  organizationId?: string;
  role?: OrganizationRole;
  success: boolean;
  error?: string;
  /** The shell page an install started here returns to. */
  selfPath: string;
};

export type IntegrationDetailRenderProps =
  | WebIntegrationDetailRenderProps
  | AppShellIntegrationDetailRenderProps;

type IntegrationDetailRegistryEntry = {
  render: (props: IntegrationDetailRenderProps) => Promise<ReactNode>;
};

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

/**
 * Every integration platform resolves to its detail component here. The
 * registry adapts full-web search params and app-shell scoping props so both
 * surfaces render the same component with the same management authority.
 */
const integrationDetailRegistry = {
  [PLATFORM.GITHUB]: {
    render: async props => {
      const { GitHubIntegrationDetails } =
        await import('@/components/integrations/GitHubIntegrationDetails');
      if (props.surface === 'app-shell') {
        return (
          <GitHubIntegrationDetails
            organizationId={props.organizationId}
            fromApp
            success={false}
            appReturnPath={props.selfPath}
            installStartPath={`${APP_SHELL_PREFIX}/github-app/start`}
          />
        );
      }
      return (
        <GitHubIntegrationDetails
          organizationId={props.organizationId}
          success={props.search.success === 'installed'}
          userConnectionSuccess={props.search.success === 'user_connected'}
          error={props.search.error}
          pendingApproval={props.search.pending_approval === 'true'}
          existingPendingOrg={props.search.org}
          appReturnPath={
            props.search.returnTo
              ? (validateReturnPath(props.search.returnTo) ?? undefined)
              : undefined
          }
        />
      );
    },
  },
  [PLATFORM.GITLAB]: {
    render: async props => {
      const { GitLabIntegrationDetails } =
        await import('@/components/integrations/GitLabIntegrationDetails');
      if (props.surface === 'app-shell') {
        return (
          <GitLabIntegrationDetails
            organizationId={props.organizationId}
            success={props.success}
            error={props.error}
            // GitLab builds its own query (organization and self-hosted instance)
            // from these props, so the start route is handed over without one.
            connectPath={buildAppShellConnectPath(PLATFORM.GITLAB)}
            shell
            canManage={canManageIntegration(PLATFORM.GITLAB, props.role)}
          />
        );
      }
      return (
        <GitLabIntegrationDetails
          organizationId={props.organizationId}
          success={props.search.success === 'connected'}
          error={props.search.error}
          canManage={canManageIntegration(PLATFORM.GITLAB, props.role)}
        />
      );
    },
  },
  [PLATFORM.BITBUCKET]: {
    render: async props => {
      if (props.surface === 'app-shell') {
        // The shell does not host Bitbucket; its platform guard rejects it.
        notFound();
      }
      if (!props.organizationId) notFound();
      return (
        <PrefetchedBitbucketIntegrationDetails
          organizationId={props.organizationId}
          error={props.search.error}
        />
      );
    },
  },
  [PLATFORM.SLACK]: {
    render: async props => {
      const { SlackIntegrationDetails } =
        await import('@/components/integrations/SlackIntegrationDetails');
      if (props.surface === 'app-shell') {
        return (
          <SlackIntegrationDetails
            organizationId={props.organizationId}
            success={props.success}
            error={props.error}
            canManage={canManageIntegration(PLATFORM.SLACK, props.role)}
            connectPath={buildAppShellConnectPath(PLATFORM.SLACK, {
              organizationId: props.organizationId,
            })}
          />
        );
      }
      return (
        <SlackIntegrationDetails
          organizationId={props.organizationId}
          success={props.search.success === 'installed'}
          error={props.search.error}
          canManage={canManageIntegration(PLATFORM.SLACK, props.role)}
        />
      );
    },
  },
  [PLATFORM.DISCORD]: {
    render: async props => {
      const { DiscordIntegrationDetails } =
        await import('@/components/integrations/DiscordIntegrationDetails');
      if (props.surface === 'app-shell') {
        return (
          <DiscordIntegrationDetails
            organizationId={props.organizationId}
            success={props.success}
            error={props.error}
          />
        );
      }
      return (
        <DiscordIntegrationDetails
          organizationId={props.organizationId}
          success={props.search.success === 'installed'}
          error={props.search.error}
        />
      );
    },
  },
  [PLATFORM.LINEAR]: {
    render: async props => {
      const { LinearIntegrationDetails } =
        await import('@/components/integrations/LinearIntegrationDetails');
      if (props.surface === 'app-shell') {
        return (
          <LinearIntegrationDetails
            organizationId={props.organizationId}
            success={props.success}
            error={props.error}
            canManage={canManageIntegration(PLATFORM.LINEAR, props.role)}
            connectPath={buildAppShellConnectPath(PLATFORM.LINEAR, {
              organizationId: props.organizationId,
            })}
          />
        );
      }
      return (
        <LinearIntegrationDetails
          organizationId={props.organizationId}
          success={props.search.success === 'installed'}
          error={props.search.error}
          canManage={canManageIntegration(PLATFORM.LINEAR, props.role)}
        />
      );
    },
  },
  [PLATFORM.DOLTHUB]: {
    render: async props => {
      if (props.surface === 'app-shell') {
        // The shell does not host DoltHub; its platform guard rejects it.
        notFound();
      }
      const { DoltHubIntegrationDetails } =
        await import('@/components/integrations/DoltHubIntegrationDetails');
      return (
        <DoltHubIntegrationDetails
          organizationId={props.organizationId}
          success={props.search.success === 'installed'}
          error={props.search.error}
          canManage={canManageIntegration(PLATFORM.DOLTHUB, props.role)}
        />
      );
    },
  },
} satisfies Record<IntegrationDetailPlatform, IntegrationDetailRegistryEntry>;

export async function renderIntegrationDetail(
  props: IntegrationDetailRenderProps
): Promise<ReactNode> {
  return integrationDetailRegistry[props.platform].render(props);
}
