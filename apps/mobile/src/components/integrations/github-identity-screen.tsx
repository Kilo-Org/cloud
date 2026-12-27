/* eslint-disable max-lines -- the screen keeps its failure copy mapping, the four state arms, and the mutation/query wiring together. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type TFunction } from 'i18next';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { ConfigureRow } from '@/components/ui/configure-row';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { GitBranch, UserRound } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { CREDENTIAL_INPUT_PROPS } from '@/lib/byok/credential-input-props';
import { formatDate } from '@/lib/format';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { launchConnectGateBrowser } from '@/lib/pr-review/connect-gate-platform';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { readTrpcErrorField, trpcErrorVariant } from '@/lib/trpc-error';
import { parseTimestamp } from '@/lib/utils';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type GitHubIdentityStatus = RouterOutputs['githubApps']['getUserAuthorization'];

type GitHubIdentityFailure = {
  readonly kind:
    | 'connect-failed'
    | 'connect-open-failed'
    | 'disconnect-failed'
    | 'connection-conflict'
    | 'token-invalid'
    | 'token-request-invalid'
    | 'token-rate-limited'
    | 'another-account'
    | 'disconnect-first'
    | 'token-failed';
  readonly message: string;
};

function tokenFailureFor(error: unknown, t: TFunction): GitHubIdentityFailure {
  const reason = readTrpcErrorField(error, 'message');
  if (reason === 'invalid_token') {
    return { kind: 'token-invalid', message: t('githubIdentity.tokenInvalid') };
  }
  if (reason === 'invalid_github_token_request') {
    return { kind: 'token-request-invalid', message: t('githubIdentity.tokenRequestInvalid') };
  }
  if (reason === 'rate_limited') {
    return { kind: 'token-rate-limited', message: t('githubIdentity.tokenRateLimited') };
  }
  if (reason === 'connection_conflict') {
    return { kind: 'connection-conflict', message: t('githubIdentity.connectionConflict') };
  }
  if (reason === 'already_connected_to_another_account') {
    return { kind: 'another-account', message: t('githubIdentity.anotherAccount') };
  }
  if (reason === 'disconnect_existing_identity_first') {
    return { kind: 'disconnect-first', message: t('githubIdentity.disconnectFirst') };
  }
  return { kind: 'token-failed', message: t('githubIdentity.tokenFailed') };
}

function disconnectFailureFor(error: unknown, t: TFunction): GitHubIdentityFailure {
  if (readTrpcErrorField(error, 'message') === 'connection_conflict') {
    return { kind: 'connection-conflict', message: t('githubIdentity.connectionConflict') };
  }
  return { kind: 'disconnect-failed', message: t('githubIdentity.disconnectFailed') };
}

type GitHubIdentityViewProps = Readonly<{
  identity: GitHubIdentityStatus | null;
  isLoading: boolean;
  isError: boolean;
  errorVariant: QueryErrorVariant;
  isRetrying: boolean;
  onRetry: () => void;
  connecting: boolean;
  disconnecting: boolean;
  tokenFormOpen: boolean;
  tokenSubmitting: boolean;
  tokenReady: boolean;
  actionFailure: GitHubIdentityFailure | null;
  tokenFailure: GitHubIdentityFailure | null;
  onConnect: () => void;
  onDisconnect: () => void;
  onOpenTokenForm: () => void;
  onCancelTokenForm: () => void;
  onSubmitToken: () => void;
  onTokenChange: (value: string) => void;
  dialog?: ReactNode;
}>;

/** The four states of the personal GitHub identity screen, with no data layer. */
export function GitHubIdentityView({
  identity,
  isLoading,
  isError,
  errorVariant,
  isRetrying,
  onRetry,
  connecting,
  disconnecting,
  tokenFormOpen,
  tokenSubmitting,
  tokenReady,
  actionFailure,
  tokenFailure,
  onConnect,
  onDisconnect,
  onOpenTokenForm,
  onCancelTokenForm,
  onSubmitToken,
  onTokenChange,
  dialog,
}: GitHubIdentityViewProps) {
  const { t, i18n } = useTranslation();
  const busy = connecting || disconnecting || tokenSubmitting;
  const failure = actionFailure ?? tokenFailure;

  let content: ReactNode = null;
  if (isLoading) {
    content = (
      <Section>
        <RowGroup leadingTile>
          <RowSkeleton tile subtitle />
        </RowGroup>
        <View className="gap-2">
          <Skeleton className="h-11 w-full rounded-md" />
          <Skeleton className="h-11 w-full rounded-md" />
        </View>
      </Section>
    );
  } else if (isError) {
    content = (
      <QueryError
        variant={errorVariant}
        placement="top"
        title={t('prReview.connect.checkFailedTitle')}
        message={t('prReview.connect.checkFailedMessage')}
        onRetry={onRetry}
        isRetrying={isRetrying}
      />
    );
  } else if (identity !== null) {
    const provided = identity.credentialSource === 'provided_token';
    let credentialSummary = t('codeReviewer.providerConnect.githubApp');
    if (provided) {
      credentialSummary = identity.expiresAt
        ? t('githubIdentity.providedTokenExpires', {
            date: formatDate(parseTimestamp(identity.expiresAt), i18n.language, {
              dateStyle: 'medium',
            }),
          })
        : t('githubIdentity.providedTokenNoExpiry');
    }
    const tokenActionLabel = provided
      ? t('githubIdentity.replaceToken')
      : t('githubIdentity.provideToken');
    const accountTitle = identity.githubLogin ? `@${identity.githubLogin}` : t('common.github');
    const revoked = identity.revoked ? (
      <AccessibleStatus
        message={t('githubIdentity.revokedNotice')}
        tone="error"
        className="text-sm"
      />
    ) : null;
    const actions = (
      <>
        <View className="gap-2">
          {!tokenFormOpen ? (
            <Button
              variant="outline"
              disabled={busy}
              onPress={onOpenTokenForm}
              accessibilityLabel={tokenActionLabel}
            >
              <Text>{tokenActionLabel}</Text>
            </Button>
          ) : null}
          {identity.authorizationId !== null ? (
            <Button
              variant="outline-destructive"
              loading={disconnecting}
              disabled={busy}
              onPress={onDisconnect}
              accessibilityLabel={t('integrations.disconnect')}
            >
              <Text>{t('integrations.disconnect')}</Text>
            </Button>
          ) : null}
        </View>
        {tokenFormOpen ? (
          <View className="gap-3">
            <FormField
              label={t('githubIdentity.tokenLabel')}
              required
              secureTextEntry
              {...CREDENTIAL_INPUT_PROPS}
              maxLength={10_000}
              disabled={busy}
              onChangeText={onTokenChange}
            />
            <Text variant="caption">{t('githubIdentity.tokenHelp')}</Text>
            <View className="flex-row flex-wrap gap-2">
              <Button
                loading={tokenSubmitting}
                disabled={busy || !tokenReady}
                onPress={onSubmitToken}
                accessibilityLabel={t('githubIdentity.connectToken')}
              >
                <Text>{t('githubIdentity.connectToken')}</Text>
              </Button>
              <Button
                variant="outline"
                disabled={busy}
                onPress={onCancelTokenForm}
                accessibilityLabel={t('common.cancel')}
              >
                <Text>{t('common.cancel')}</Text>
              </Button>
            </View>
          </View>
        ) : null}
        <AccessibleStatus message={failure?.message ?? null} className="text-sm" />
      </>
    );

    content = identity.connected ? (
      <Section>
        {revoked}
        <RowGroup leadingTile>
          <ConfigureRow
            icon={UserRound}
            title={accountTitle}
            subtitle={credentialSummary}
            subtitleNumberOfLines={2}
          />
        </RowGroup>
        {provided ? (
          <Text variant="muted" className="text-sm">
            {t('githubIdentity.providedTokenNote')}
          </Text>
        ) : null}
        {actions}
      </Section>
    ) : (
      <Section>
        {revoked}
        <EmptyState
          placement="top"
          align="start"
          icon={UserRound}
          title={t('common.notConnected')}
          action={
            <StateAction
              label={t('common.connectGithub')}
              icon={GitBranch}
              onPress={onConnect}
              loading={connecting}
              disabled={disconnecting || tokenSubmitting}
            />
          }
        />
        {actions}
      </Section>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('githubIdentity.title')} backFallback={PROFILE_TAB_HREF} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <Text variant="muted">{t('githubIdentity.description')}</Text>
        {content}
      </TabScreenScrollView>
      {dialog}
    </View>
  );
}

/** The personal GitHub identity screen: read status, authorize, disconnect or paste a token. */
export function GitHubIdentityScreen() {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirmDialog();
  const tokenRef = useRef('');
  const connectAbort = useRef<AbortController | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [tokenFormOpen, setTokenFormOpen] = useState(false);
  const [tokenReady, setTokenReady] = useState(false);
  const [actionFailure, setActionFailure] = useState<GitHubIdentityFailure | null>(null);
  const tokenFeedback = useSurfaceFeedback<GitHubIdentityFailure>();
  const status = useQuery(trpc.githubApps.getUserAuthorization.queryOptions());
  const queryKey = trpc.githubApps.getUserAuthorization.queryKey();
  useRouteForegroundRefresh([[['githubApps', 'getUserAuthorization']]]);
  const invalidate = useCallback(
    () => queryClient.invalidateQueries({ queryKey }),
    [queryClient, queryKey]
  );

  useEffect(
    () => () => {
      tokenRef.current = '';
      connectAbort.current?.abort();
    },
    []
  );

  const connect = useMutation(
    trpc.githubApps.connectUserAuthorization.mutationOptions({
      networkMode: 'always',
      onError: () => {
        const next: GitHubIdentityFailure = {
          kind: 'connect-failed',
          message: t('githubIdentity.connectFailed'),
        };
        setActionFailure(next);
        announcingToast.error(next.message);
        void invalidate();
      },
    })
  );

  const disconnect = useMutation(
    trpc.githubApps.disconnectUserAuthorization.mutationOptions({
      networkMode: 'always',
      onSuccess: () => {
        setActionFailure(null);
        void invalidate();
        announcingToast.success(t('githubIdentity.disconnectedToast'));
      },
      onError: error => {
        const next = disconnectFailureFor(error, t);
        setActionFailure(next);
        announcingToast.error(next.message);
        void invalidate();
      },
    })
  );

  async function handleConnect() {
    connectAbort.current?.abort();
    const controller = new AbortController();
    connectAbort.current = controller;
    setConnecting(true);
    setActionFailure(null);
    tokenFeedback.clearWhere(() => true);
    try {
      const result = await connect.mutateAsync();
      if (controller.signal.aborted) {
        return;
      }
      await launchConnectGateBrowser(result.authorizationUrl, {
        signal: controller.signal,
        onOpenFailure: () => {
          const next: GitHubIdentityFailure = {
            kind: 'connect-open-failed',
            message: t('githubIdentity.connectOpenFailed'),
          };
          setActionFailure(next);
          announcingToast.error(next.message);
        },
        onReturn: async () => {
          try {
            await invalidate();
          } catch {
            // The status read owns its own error state.
          }
        },
      });
    } catch {
      // The mutation's onError publishes the failure.
    } finally {
      if (!controller.signal.aborted) {
        setConnecting(false);
      }
    }
  }

  function requestDisconnect() {
    const identity = status.data;
    if (
      identity?.authorizationId == null ||
      connecting ||
      disconnect.isPending ||
      tokenFeedback.feedback.status === 'pending'
    ) {
      return;
    }
    const expected = {
      authorizationId: identity.authorizationId,
      credentialVersion: identity.credentialVersion,
    };
    const provided = identity.credentialSource === 'provided_token';
    confirm({
      title: t('githubIdentity.disconnectConfirmTitle'),
      message: provided
        ? t('githubIdentity.disconnectConfirmProvidedMessage')
        : t('githubIdentity.disconnectConfirmAppMessage'),
      confirmLabel: t('integrations.disconnect'),
      onConfirm: () => {
        setActionFailure(null);
        tokenFeedback.clearWhere(() => true);
        disconnect.mutate(expected);
      },
    });
  }

  function openTokenForm() {
    setActionFailure(null);
    tokenFeedback.clearWhere(() => true);
    setTokenFormOpen(true);
  }

  function cancelTokenForm() {
    tokenRef.current = '';
    setTokenReady(false);
    tokenFeedback.clearWhere(() => true);
    setTokenFormOpen(false);
  }

  function handleTokenChange(value: string) {
    tokenRef.current = value;
    setTokenReady(value.length > 0);
    tokenFeedback.clearWhere(() => true);
  }

  function submitToken() {
    const identity = status.data;
    if (
      identity === undefined ||
      !tokenReady ||
      connecting ||
      disconnect.isPending ||
      tokenFeedback.feedback.status === 'pending'
    ) {
      return;
    }
    const token = tokenRef.current;
    if (token === '') {
      return;
    }
    const attempt = tokenFeedback.begin();
    if (attempt === null) {
      return;
    }
    const epoch = currentAuthEpoch();
    const expected = {
      authorizationId: identity.authorizationId,
      credentialVersion: identity.credentialVersion,
    };
    setActionFailure(null);
    void (async () => {
      try {
        await trpcClient.githubApps.provideUserToken.mutate(
          { token, expected },
          { context: { skipBatch: true } }
        );
        if (!attempt.owns() || !isCurrentAuthEpoch(epoch)) {
          return;
        }
        tokenRef.current = '';
        setTokenReady(false);
        setTokenFormOpen(false);
        attempt.abandon();
        void invalidate();
        announcingToast.success(t('githubIdentity.connectedToast'));
      } catch (error) {
        if (!attempt.owns() || !isCurrentAuthEpoch(epoch)) {
          return;
        }
        const next = tokenFailureFor(error, t);
        attempt.fail(next);
        void invalidate();
        announcingToast.error(next.message);
      }
    })();
  }

  return (
    <GitHubIdentityView
      identity={status.data ?? null}
      isLoading={status.isPending}
      isError={status.isError}
      errorVariant={status.isError ? trpcErrorVariant(status.error) : 'neutral'}
      isRetrying={status.isFetching}
      onRetry={() => void status.refetch()}
      connecting={connecting}
      disconnecting={disconnect.isPending}
      tokenFormOpen={tokenFormOpen}
      tokenSubmitting={tokenFeedback.feedback.status === 'pending'}
      tokenReady={tokenReady}
      actionFailure={actionFailure}
      tokenFailure={tokenFeedback.failure}
      onConnect={() => void handleConnect()}
      onDisconnect={requestDisconnect}
      onOpenTokenForm={openTokenForm}
      onCancelTokenForm={cancelTokenForm}
      onSubmitToken={submitToken}
      onTokenChange={handleTokenChange}
      dialog={dialog}
    />
  );
}
