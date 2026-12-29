import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { appShellHandoffUrl } from '@/lib/app-shell-handoff';
import { orgAuditLogQueryKey } from '@/lib/hooks/use-org-billing-queries';
import { type IntegrationProvider, providerLabelKey } from '@/lib/integrations/provider-catalog';
import {
  openAuthorizationAndWaitForReturn,
  reportLateLaunchFailure,
} from '@/lib/pr-review/connect-gate-platform';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { isTrialExpiredRefusal, knownServerErrorMessage } from '@/lib/server-error-copy';
import { announceTrialRefusal } from '@/lib/refusal-toast';
import { useBillingAction, useCanManageBilling } from '@/lib/trial-refusal';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { bitbucketInvalidationKeys } from './use-bitbucket';

/**
 * The scope's connections, from the same read the web integrations hub uses:
 * one call covers every platform's status and the account it names.
 */
export function useIntegrationStatuses(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  const input = organizationId ? { organizationId } : {};
  return useQuery({
    ...trpc.platformIntegrations.listSetupStatus.queryOptions(input, { enabled }),
  });
}

/**
 * GitHub connections, read only for the ids a setup-status row cannot carry:
 * disconnecting an organization installation names the connection it removes.
 */
export function useGitHubConnections(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  const input = organizationId ? { organizationId } : {};
  return useQuery({
    ...trpc.githubApps.listIntegrations.queryOptions(input, { enabled }),
  });
}

/**
 * The viewer's personal GitHub identity authorization. It is a distinct
 * connection from a GitHub App installation, so the personal hub reads it only
 * for its own scope and leaves organization hubs untouched.
 */
export function useGitHubIdentityAuthorization(enabled: boolean) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.githubApps.getUserAuthorization.queryOptions(),
    enabled,
  });
}

type GitHubIdentityReconnect = {
  reconnecting: boolean;
  reconnect: () => Promise<void>;
};

/**
 * Reconnects the viewer's personal GitHub identity through the existing
 * browser authorization flow, then refreshes the caller's reads when the
 * browser returns. A failed launch or mutation reports through the same trial
 * refusal path as the other integration taps.
 */
export function useReconnectGitHubIdentity(params: {
  onReturned: () => Promise<void>;
}): GitHubIdentityReconnect {
  const trpc = useTRPC();
  const canManageBilling = useCanManageBilling(undefined);
  const billingAction = useBillingAction(undefined);

  function reportFailure(error: unknown) {
    announceTrialRefusal(
      knownServerErrorMessage(error, canManageBilling) ?? i18n.t('integrations.connectFailed'),
      billingAction,
      isTrialExpiredRefusal(error)
    );
  }

  const launch = useMutation(
    trpc.githubApps.connectUserAuthorization.mutationOptions({
      onSuccess: async ({ authorizationUrl }) => {
        try {
          const wait = await openAuthorizationAndWaitForReturn(authorizationUrl);
          reportLateLaunchFailure(wait, {
            onFailure: () => {
              announcingToast.error(i18n.t('integrations.connectFailed'));
            },
          });
          await params.onReturned();
        } catch (error) {
          reportFailure(error);
        }
      },
      onError: reportFailure,
    })
  );

  return {
    reconnecting: launch.isPending,
    reconnect: async () => {
      try {
        await launch.mutateAsync();
      } catch {
        // `onError` already reported the failure.
      }
    },
  };
}

type DisconnectVariables = {
  provider: IntegrationProvider;
  /** The connection the provider's disconnect procedure removes. */
  integrationId: string | null;
};

async function disconnectIntegration(
  organizationId: string | undefined,
  { provider, integrationId }: DisconnectVariables
): Promise<void> {
  const input = organizationId ? { organizationId } : {};
  switch (provider) {
    case 'github': {
      if (!organizationId) {
        await trpcClient.githubApps.uninstallApp.mutate({});
        return;
      }
      if (!integrationId) {
        throw new Error('A GitHub connection id is required to disconnect an organization install');
      }
      await trpcClient.githubApps.uninstallApp.mutate({ organizationId, integrationId });
      return;
    }
    case 'slack': {
      await trpcClient.slack.uninstallApp.mutate(input);
      return;
    }
    case 'linear': {
      await trpcClient.linear.uninstallApp.mutate(input);
      return;
    }
    case 'discord': {
      await trpcClient.discord.uninstallApp.mutate(input);
      return;
    }
    case 'gitlab': {
      await trpcClient.gitlab.disconnect.mutate(input);
      return;
    }
    case 'bitbucket': {
      if (!organizationId) {
        throw new Error('Bitbucket connects an organization, never a personal account');
      }
      if (!integrationId) {
        throw new Error('A Bitbucket integration id is required to disconnect');
      }
      await trpcClient.organizations.bitbucket.disconnect.mutate({
        organizationId,
        integrationId,
      });
      return;
    }
    default: {
      throw new Error(`Unsupported integration: ${String(provider)}`);
    }
  }
}

/**
 * Disconnects one provider. The server owns the role rules (organization
 * manager or billing authority, per platform), so a rejected action surfaces
 * its own explanation instead of a generic failure.
 */
export function useDisconnectIntegration(organizationId: string | undefined) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const canManageBilling = useCanManageBilling(organizationId);
  const billingAction = useBillingAction(organizationId);
  const input = organizationId ? { organizationId } : {};

  return useMutation({
    mutationFn: (variables: DisconnectVariables) =>
      disconnectIntegration(organizationId, variables),
    onSuccess: async (_result, variables) => {
      announcingToast.success(
        i18n.t('integrations.disconnected', {
          provider: i18n.t(providerLabelKey(variables.provider)),
        })
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: trpc.platformIntegrations.listSetupStatus.queryKey(input),
        }),
        queryClient.invalidateQueries({
          queryKey: trpc.githubApps.listIntegrations.queryKey(input),
        }),
        // Bitbucket's own reads name the connection and the repositories it
        // served, and the code reviewer's readiness follows the same change.
        ...(organizationId
          ? bitbucketInvalidationKeys(trpc, organizationId, { includeSetupStatus: false }).map(
              queryKey => queryClient.invalidateQueries({ queryKey })
            )
          : []),
        // Only the Bitbucket branch writes an organization audit row; the
        // other providers' disconnects record nothing the log pages.
        ...(organizationId && variables.provider === 'bitbucket'
          ? [reconcileFirstPage(queryClient, orgAuditLogQueryKey(organizationId))]
          : []),
      ]);
    },
    onError: (error, variables) => {
      announceTrialRefusal(
        knownServerErrorMessage(error, canManageBilling) ??
          i18n.t('integrations.disconnectFailed', {
            provider: i18n.t(providerLabelKey(variables.provider)),
          }),
        billingAction,
        isTrialExpiredRefusal(error)
      );
    },
  });
}

/**
 * The provider's connect URL. OAuth callbacks land on the web, so every
 * provider is connected there; each destination is an app-shell page, reached
 * through a one-time hand-off token. The mint is the only step that can fail,
 * and its failure is the tap's failure: the caller reports it instead of
 * opening a page that would refuse the reader again.
 *
 * GitHub's connect is the App installation, so it opens the shell's install
 * page; Slack, Linear, Discord and GitLab open their integration page.
 * Bitbucket never reaches this function: its workspace access token is pasted
 * in the app's own connect sheet.
 */
function connectUrl(
  provider: WebConnectProvider,
  organizationId: string | undefined
): Promise<string> {
  if (provider === 'github') {
    return appShellHandoffUrl({
      page: 'github-app',
      ...(organizationId ? { organizationId } : {}),
    });
  }
  return appShellHandoffUrl({
    page: 'integration',
    platform: provider,
    ...(organizationId ? { organizationId } : {}),
  });
}

/** The providers whose connect flow still starts on the web page. */
type WebConnectProvider = Exclude<IntegrationProvider, 'bitbucket'>;

/**
 * The hub's Connect action: the provider whose launch is in flight, and the tap
 * that starts one. Bitbucket is not among them — its workspace access token is
 * pasted in the app's own connect sheet, so it never reaches the browser
 * hand-off.
 */
export type IntegrationConnect = {
  pendingProvider: WebConnectProvider | null;
  connect: (provider: WebConnectProvider) => Promise<void>;
};

/**
 * Opens the web page that owns a provider's connect flow and waits for the
 * return to the app, then refreshes the caller's reads. The browser session is
 * the app's existing hand-off (`connect-gate-platform`): a launch the app never
 * saw still reaches the caller through `reportLateLaunchFailure`. The hub calls
 * it only for the providers that still connect on the web; Bitbucket opens the
 * app's own connect sheet instead.
 */
export function useIntegrationConnect(params: {
  organizationId?: string;
  onReturned: () => Promise<void>;
}): IntegrationConnect {
  const [pendingProvider, setPendingProvider] = useState<WebConnectProvider | null>(null);
  const canManageBilling = useCanManageBilling(params.organizationId);
  const billingAction = useBillingAction(params.organizationId);

  async function connect(provider: WebConnectProvider) {
    setPendingProvider(provider);
    try {
      const url = await connectUrl(provider, params.organizationId);
      const wait = await openAuthorizationAndWaitForReturn(url);
      reportLateLaunchFailure(wait, {
        onFailure: () => {
          announcingToast.error(i18n.t('integrations.connectFailed'));
        },
      });
      await params.onReturned();
    } catch (error) {
      announceTrialRefusal(
        knownServerErrorMessage(error, canManageBilling) ?? i18n.t('integrations.connectFailed'),
        billingAction,
        isTrialExpiredRefusal(error)
      );
    } finally {
      setPendingProvider(null);
    }
  }

  return { pendingProvider, connect };
}
