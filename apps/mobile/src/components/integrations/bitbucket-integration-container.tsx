import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { BitbucketIntegrationView } from '@/components/integrations/bitbucket-integration-view';
import { useConfirmDialog } from '@/components/ui/dialog';
import { bitbucketConnectHref } from '@/lib/bitbucket-connect-navigation';
import { bitbucketConnectionFailure, type BitbucketFailure } from '@/lib/code-reviewer-bitbucket';
import { openExternalUrl } from '@/lib/external-link';
import {
  useBitbucketIntegrationStatus,
  useRefreshBitbucketRepositories,
} from '@/lib/hooks/use-bitbucket';
import { useDisconnectIntegration } from '@/lib/hooks/use-integrations';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import {
  type BitbucketIntegrationViewState,
  bitbucketRefreshFeedback,
  type BitbucketRefreshFeedback,
} from '@/lib/integrations/bitbucket-details';
import { isPermissionDeniedError, trpcErrorVariant } from '@/lib/trpc-error';

const REVOKE_WORKSPACE_TOKEN_URL =
  'https://support.atlassian.com/bitbucket-cloud/docs/revoke-a-workspace-access-token/';

export function ScopedBitbucketIntegrationScreen({
  scope,
  organizationName,
}: Readonly<{ scope: string; organizationName: string }>) {
  const { t } = useTranslation();
  const pushOnce = useSinglePushRoute();
  const statusQuery = useBitbucketIntegrationStatus(scope);
  const disconnect = useDisconnectIntegration(scope);
  const refresh = useRefreshBitbucketRepositories(scope);
  const { confirm, dialog } = useConfirmDialog();
  const { feedback, failure, begin } = useSurfaceFeedback<BitbucketFailure>();
  const [refreshFeedback, setRefreshFeedback] = useState<BitbucketRefreshFeedback | null>(null);
  useRouteForegroundRefresh([['organizations', 'bitbucket', 'getStatus']]);
  const lastValidatedAt = statusQuery.data?.lastValidatedAt ?? null;
  const previousValidation = useRef(lastValidatedAt);
  useEffect(() => {
    if (previousValidation.current === lastValidatedAt) {
      return;
    }
    previousValidation.current = lastValidatedAt;
    setRefreshFeedback(null);
  }, [lastValidatedAt]);

  const statusData = statusQuery.data;
  const isFetching = statusQuery.isFetching;
  let state: BitbucketIntegrationViewState = { kind: 'loading' };
  if (statusQuery.isPending) {
    state = { kind: 'loading' };
  } else if (statusQuery.isError && statusData == null) {
    state = {
      kind: 'error',
      permissionDenied: isPermissionDeniedError(statusQuery.error),
      variant: trpcErrorVariant(statusQuery.error),
      isRetrying: isFetching,
    };
  } else if (statusData == null) {
    state = {
      kind: 'error',
      permissionDenied: false,
      variant: 'server',
      isRetrying: isFetching,
    };
  } else {
    state = {
      kind: 'ready',
      status: statusData,
      statusRefetchFailed: statusQuery.isRefetchError,
      refreshing: feedback.status === 'pending',
      refreshFeedback,
      refreshFailureMessage: failure?.message ?? null,
    };
  }

  const openConnect = () => {
    pushOnce(bitbucketConnectHref(scope));
  };

  const refreshRepositories = (integrationId: string) => {
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    setRefreshFeedback(null);
    void (async () => {
      try {
        const result = await refresh.mutateAsync({ integrationId });
        if (!attempt.owns()) {
          return;
        }
        const next = bitbucketRefreshFeedback(result.status);
        if (next === null) {
          setRefreshFeedback(null);
          attempt.abandon();
        } else {
          setRefreshFeedback(next);
          attempt.succeed();
        }
      } catch (error) {
        if (attempt.owns()) {
          attempt.fail(bitbucketConnectionFailure(error, t, 'replace-token', organizationName));
        }
      }
    })();
  };

  const requestDisconnect = () => {
    if (statusData == null) {
      return;
    }
    const integrationId = statusData.integrationId;
    if (integrationId == null) {
      return;
    }
    confirm({
      title: t('integrations.bitbucket.disconnectTitle'),
      message: t(
        statusData.method === 'oauth'
          ? 'integrations.bitbucket.disconnectMessageOAuth'
          : 'integrations.bitbucket.disconnectMessageToken'
      ),
      confirmLabel: t('integrations.bitbucket.disconnect'),
      cancelLabel: t('integrations.bitbucket.keepConnected'),
      onConfirm: () => {
        disconnect.mutate({ provider: 'bitbucket', integrationId });
      },
    });
  };

  return (
    <>
      <BitbucketIntegrationView
        organizationName={organizationName}
        state={state}
        onRetry={() => {
          void statusQuery.refetch();
        }}
        onConnect={openConnect}
        onReplaceToken={openConnect}
        onRefreshRepositories={() => {
          const integrationId = statusQuery.data?.integrationId;
          if (integrationId != null) {
            refreshRepositories(integrationId);
          }
        }}
        onDisconnect={requestDisconnect}
        onRevokeToken={() => {
          void openExternalUrl(REVOKE_WORKSPACE_TOKEN_URL, {
            label: t('integrations.bitbucket.revokeToken'),
          });
        }}
      />
      {dialog}
    </>
  );
}
