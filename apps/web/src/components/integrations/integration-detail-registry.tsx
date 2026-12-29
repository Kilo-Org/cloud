import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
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

/**
 * Every integration platform resolves to its detail component here. The
 * registry adapts full-web search params and app-shell scoping props so both
 * surfaces render the same component with the same management authority.
 */
const integrationDetailRegistry = {
  [PLATFORM.GITHUB]: {
    render: async props => {
      if (props.surface === 'app-shell') {
        const { GitHubIntegrationDetails } =
          await import('@/components/integrations/GitHubIntegrationDetails');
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
      const { PrefetchedGitHubIntegrationDetails } =
        await import('@/components/integrations/PrefetchedGitHubIntegrationDetails');
      return (
        <PrefetchedGitHubIntegrationDetails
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
      if (props.surface === 'app-shell') {
        const { GitLabIntegrationDetails } =
          await import('@/components/integrations/GitLabIntegrationDetails');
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
      const { PrefetchedGitLabIntegrationDetails } =
        await import('@/components/integrations/PrefetchedGitLabIntegrationDetails');
      return (
        <PrefetchedGitLabIntegrationDetails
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
      const { PrefetchedBitbucketIntegrationDetails } =
        await import('@/components/integrations/PrefetchedBitbucketIntegrationDetails');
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
