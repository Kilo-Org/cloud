import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { IconButton } from '@/components/ui/icon-button';
import { Loader2, X } from '@/components/ui/icons';
import { SpinningIcon } from '@/components/ui/spinning-icon';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  markGitHubIdentityHintDismissed,
  useGitHubIdentityHintDismissed,
} from '@/lib/hooks/use-github-identity-hint-dismissed';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { launchConnectGateBrowser } from '@/lib/pr-review/connect-gate-platform';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { useTRPC } from '@/lib/trpc';

import { type RepositoryPlatform } from './new-session-repository-state';

type GitHubUserAuthorization = {
  connected: boolean;
  revoked: boolean;
};

type GitHubIdentityHintEligibility = {
  selectedRepo: string;
  selectedPlatform: RepositoryPlatform | null;
  settled: boolean;
  isCloneEntry: boolean;
  hasDismissedLoaded: boolean;
  isDismissed: boolean;
  authorization: GitHubUserAuthorization | undefined;
  isLoading: boolean;
  isError: boolean;
};

/**
 * Whether the GitHub identity hint should paint. The hint is hidden for every
 * transient or ineligible state: an unsettled repository region, a clone entry,
 * another provider, a dismissal still loading or persisted, an unreadable or
 * in-flight authorization read, an already connected identity, or a revoked one.
 */
export function shouldShowGitHubIdentityHint({
  selectedRepo,
  selectedPlatform,
  settled,
  isCloneEntry,
  hasDismissedLoaded,
  isDismissed,
  authorization,
  isLoading,
  isError,
}: GitHubIdentityHintEligibility): boolean {
  if (
    !settled ||
    isCloneEntry ||
    selectedRepo === '' ||
    selectedPlatform !== 'github' ||
    !hasDismissedLoaded ||
    isDismissed ||
    authorization === undefined ||
    isLoading ||
    isError ||
    authorization.connected ||
    authorization.revoked
  ) {
    return false;
  }
  return true;
}

/**
 * The shared card body for the GitHub identity hint. Exported so the
 * development fixture can paint the same layout without a backend.
 */
export function GitHubIdentityHintCard({
  connecting,
  onConnect,
  onDismiss,
}: Readonly<{
  connecting: boolean;
  onConnect: () => void;
  onDismiss: () => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  return (
    <Card>
      <View className="flex-row items-center justify-between gap-2">
        <Text className="flex-1">{t('agentChat.newSession.githubIdentityHintBody')}</Text>
        <IconButton
          accessibilityLabel={t('agentChat.newSession.githubIdentityHintDismiss')}
          onPress={onDismiss}
        >
          <X size={18} color={colors.foreground} />
        </IconButton>
      </View>
      <View className="flex-row">
        <Button
          variant="outline"
          size="sm"
          disabled={connecting}
          accessibilityState={{ busy: connecting }}
          onPress={onConnect}
        >
          {connecting ? (
            <View className="flex-row items-center gap-1.5">
              <SpinningIcon icon={Loader2} size={16} color={colors.foreground} />
              <Text>{t('agentChat.sessionConnection.connecting')}</Text>
            </View>
          ) : (
            t('agentChat.newSession.githubIdentityHintConnect')
          )}
        </Button>
      </View>
    </Card>
  );
}

type NewSessionGitHubIdentityHintProps = {
  selectedRepo: string;
  selectedPlatform: RepositoryPlatform | null;
  settled: boolean;
  isCloneEntry: boolean;
};

export function NewSessionGitHubIdentityHint({
  selectedRepo,
  selectedPlatform,
  settled,
  isCloneEntry,
}: Readonly<NewSessionGitHubIdentityHintProps>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { isDismissed, hasLoaded } = useGitHubIdentityHintDismissed();
  const queryEnabled =
    !isCloneEntry &&
    settled &&
    selectedRepo !== '' &&
    selectedPlatform === 'github' &&
    hasLoaded &&
    !isDismissed;
  const authorization = useQuery({
    ...trpc.githubApps.getUserAuthorization.queryOptions(),
    enabled: queryEnabled,
  });
  const connect = useMutation(
    trpc.githubApps.connectUserAuthorization.mutationOptions({
      onError: error => {
        announcingToast.error(knownServerErrorMessage(error) ?? t('common.somethingWentWrong'));
      },
    })
  );
  const [connecting, setConnecting] = useState(false);
  const connectAbort = useRef<AbortController | null>(null);
  useEffect(() => () => connectAbort.current?.abort(), []);

  const visible = shouldShowGitHubIdentityHint({
    selectedRepo,
    selectedPlatform,
    settled,
    isCloneEntry,
    hasDismissedLoaded: hasLoaded,
    isDismissed,
    authorization: authorization.data,
    isLoading: authorization.isLoading,
    isError: authorization.isError,
  });

  if (!visible) {
    return null;
  }

  const handleConnect = async () => {
    connectAbort.current?.abort();
    const controller = new AbortController();
    connectAbort.current = controller;
    setConnecting(true);
    try {
      const result = await connect.mutateAsync();
      await launchConnectGateBrowser(result.authorizationUrl, {
        signal: controller.signal,
        onOpenFailure: () => {
          void announcingToast.error(t('authErrors.couldNotOpenBrowser'));
        },
        onReturn: () => {
          void authorization
            .refetch()
            .then(() =>
              queryClient.invalidateQueries({
                queryKey: trpc.githubApps.getUserAuthorization.queryKey(),
              })
            )
            .catch(() => undefined);
          return Promise.resolve();
        },
      });
    } catch {
      // The mutation's onError already surfaced the failure.
    } finally {
      if (!controller.signal.aborted) {
        setConnecting(false);
      }
    }
  };

  return (
    <GitHubIdentityHintCard
      connecting={connecting}
      onConnect={() => void handleConnect()}
      onDismiss={markGitHubIdentityHintDismissed}
    />
  );
}
