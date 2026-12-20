/* eslint-disable max-lines -- the screen owns its loading skeleton, failure switch, and actions together. */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type TextInput, View } from 'react-native';

import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { Clock, KeyRound, UserRound } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { CREDENTIAL_INPUT_PROPS } from '@/lib/byok/credential-input-props';
import { formatDate } from '@/lib/format';
import { useGitHubIdentity } from '@/lib/hooks/use-github-identity';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import {
  type GitHubIdentityFailure,
  githubIdentityFailure,
  githubIdentityPrecondition,
  providedTokenExpiryDate,
} from '@/lib/integrations/github-identity';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { launchConnectGateBrowser } from '@/lib/pr-review/connect-gate-platform';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { assertSurfaceFailureHandled } from '@/lib/surface-feedback';
import { trpcErrorVariant } from '@/lib/trpc-error';

function GitHubIdentityFailureStatus({
  failure,
}: Readonly<{ failure: GitHubIdentityFailure | null }>) {
  if (failure === null) {
    return null;
  }
  switch (failure.kind) {
    case 'invalid-token':
    case 'invalid-request':
    case 'rate-limited':
    case 'connection-conflict':
    case 'already-connected':
    case 'disconnect-existing-first':
    case 'token-rejected': {
      return <AccessibleStatus message={failure.message} className="text-sm" />;
    }
    default: {
      return assertSurfaceFailureHandled(failure.kind);
    }
  }
}

/**
 * The person's own GitHub identity: inspect its status, start GitHub OAuth,
 * provide or replace a personal access token, and disconnect with a
 * destructive confirmation.
 */
export function GitHubIdentityScreen({
  initialTokenFormOpen = false,
}: Readonly<{ initialTokenFormOpen?: boolean }>) {
  const { t, i18n } = useTranslation();
  const { query, connect, disconnect, provideToken, refresh } = useGitHubIdentity();
  const { confirm, dialog } = useConfirmDialog();
  const tokenSave = useSurfaceFeedback<GitHubIdentityFailure>();
  const connectAction = useSurfaceFeedback<GitHubIdentityFailure>();
  const [tokenFormOpen, setTokenFormOpen] = useState(initialTokenFormOpen);
  const tokenValueRef = useRef('');
  const tokenFieldRef = useRef<TextInput>(null);
  const connectAbort = useRef<AbortController | null>(null);

  useRouteForegroundRefresh([[['githubApps', 'getUserAuthorization']]]);
  useEffect(
    () => () => {
      connectAbort.current?.abort();
      tokenValueRef.current = '';
      tokenFieldRef.current?.clear();
    },
    []
  );

  if (query.isPending) {
    return <GitHubIdentitySkeleton />;
  }

  if (query.isError && query.data == null) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('integrations.githubIdentity.title')}
          backFallback={PROFILE_TAB_HREF}
        />
        <QueryError
          className="bg-background"
          variant={trpcErrorVariant(query.error)}
          title={t('integrations.githubIdentity.couldNotLoad')}
          onRetry={() => void query.refetch()}
          isRetrying={query.isFetching}
        />
      </View>
    );
  }

  const identity = query.data;

  const provided = identity.credentialSource === 'provided_token';
  const expiry = provided ? providedTokenExpiryDate(identity.expiresAt) : null;
  const expiryLabel =
    expiry === null
      ? t('integrations.githubIdentity.expiryUnknown')
      : formatDate(expiry, i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
  const hasDetails =
    identity.githubLogin !== null ||
    identity.credentialSource !== null ||
    identity.expiresAt !== null;
  const tokenPending = tokenSave.feedback.status === 'pending';
  const connectPending = connectAction.feedback.status === 'pending';
  const busy = tokenPending || connectPending || disconnect.isPending;

  let statusTitle = t('integrations.githubIdentity.notConnectedTitle');
  let statusDescription = t('integrations.githubIdentity.notConnectedDescription');
  if (identity.revoked) {
    statusTitle = t('integrations.githubIdentity.revokedTitle');
    statusDescription = t('integrations.githubIdentity.revokedDescription');
  } else if (identity.connected) {
    statusTitle = t('common.connected');
    statusDescription = t('integrations.githubIdentity.connectedDescription');
  }

  const clearToken = () => {
    tokenValueRef.current = '';
    tokenFieldRef.current?.clear();
  };

  const openTokenForm = () => {
    tokenSave.clearWhere(() => true);
    setTokenFormOpen(true);
  };

  const cancelTokenForm = () => {
    clearToken();
    tokenSave.clearWhere(() => true);
    setTokenFormOpen(false);
  };

  const submitToken = async () => {
    const attempt = tokenSave.begin();
    if (!attempt) {
      return;
    }
    const expected = githubIdentityPrecondition(identity);
    if (expected === null) {
      attempt.abandon();
      return;
    }
    try {
      await provideToken(tokenValueRef.current, expected);
    } catch (error) {
      if (!attempt.owns()) {
        return;
      }
      attempt.fail(githubIdentityFailure(error));
      await refresh().catch(() => undefined);
      return;
    }
    if (!attempt.owns()) {
      return;
    }
    clearToken();
    setTokenFormOpen(false);
    announcingToast.success(t('integrations.githubIdentity.tokenConnected'));
    attempt.abandon();
    await refresh().catch(() => undefined);
  };

  const handleConnect = async () => {
    const attempt = connectAction.begin();
    if (!attempt) {
      return;
    }
    connectAbort.current?.abort();
    const controller = new AbortController();
    connectAbort.current = controller;
    try {
      const result = await connect.mutateAsync();
      if (!attempt.owns()) {
        return;
      }
      await launchConnectGateBrowser(result.authorizationUrl, {
        signal: controller.signal,
        onOpenFailure: () => {
          if (!controller.signal.aborted) {
            announcingToast.error(t('authErrors.couldNotOpenBrowser'));
          }
        },
        onReturn: async () => {
          await refresh();
        },
      });
    } catch {
      // The mutation hook has already reported the refusal.
    } finally {
      if (connectAbort.current === controller) {
        connectAbort.current = null;
      }
      attempt.abandon();
    }
  };

  const requestDisconnect = () => {
    const expected = githubIdentityPrecondition(identity);
    if (expected?.authorizationId == null) {
      return;
    }
    confirm({
      title: t('integrations.githubIdentity.disconnectTitle'),
      message: provided
        ? t('integrations.githubIdentity.disconnectProvidedMessage')
        : t('integrations.githubIdentity.disconnectGithubAppMessage'),
      confirmLabel: t('integrations.disconnect'),
      onConfirm: () => {
        disconnect.mutate(expected);
      },
    });
  };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('integrations.githubIdentity.title')}
        backFallback={PROFILE_TAB_HREF}
      />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <Section>
          <Text variant="muted">{t('integrations.githubIdentity.description')}</Text>
          <Card>
            <View className="gap-1">
              <Text className="text-base font-semibold">{statusTitle}</Text>
              <Text variant="muted">{statusDescription}</Text>
            </View>
          </Card>
          {hasDetails ? (
            <RowGroup>
              {identity.githubLogin !== null ? (
                <KvRow
                  icon={UserRound}
                  label={t('preferences.account')}
                  value={`@${identity.githubLogin}`}
                  valueFace="text"
                />
              ) : null}
              {identity.credentialSource !== null ? (
                <KvRow
                  icon={KeyRound}
                  label={t('integrations.githubIdentity.credentialLabel')}
                  value={
                    provided
                      ? t('integrations.githubIdentity.providedToken')
                      : t('codeReviewer.providerConnect.githubApp')
                  }
                  valueFace="text"
                />
              ) : null}
              {provided ? (
                <KvRow
                  icon={Clock}
                  label={t('integrations.githubIdentity.expiresLabel')}
                  value={expiryLabel}
                  valueFace="text"
                />
              ) : null}
            </RowGroup>
          ) : null}
          {provided ? (
            <Text variant="caption">{t('integrations.githubIdentity.providedTokenNote')}</Text>
          ) : null}
          <View className="flex-row flex-wrap gap-3">
            {!identity.connected ? (
              <Button
                className={STATE_ACTION_CLASS}
                disabled={busy}
                loading={connectPending}
                onPress={() => void handleConnect()}
              >
                <Text>
                  {connectPending
                    ? t('integrations.githubIdentity.connecting')
                    : t('integrations.githubIdentity.connectGithub')}
                </Text>
              </Button>
            ) : null}
            {!tokenFormOpen ? (
              <Button
                variant="outline"
                className={STATE_ACTION_CLASS}
                disabled={busy}
                onPress={openTokenForm}
              >
                <Text>
                  {provided
                    ? t('integrations.githubIdentity.replaceToken')
                    : t('integrations.githubIdentity.provideToken')}
                </Text>
              </Button>
            ) : null}
            {identity.authorizationId !== null ? (
              <Button
                variant="outline-destructive"
                className={STATE_ACTION_CLASS}
                disabled={busy}
                loading={disconnect.isPending}
                onPress={requestDisconnect}
              >
                <Text>{t('integrations.disconnect')}</Text>
              </Button>
            ) : null}
          </View>
        </Section>
        {tokenFormOpen ? (
          <Card>
            <FormField
              ref={tokenFieldRef}
              label={t('integrations.githubIdentity.tokenLabel')}
              required
              {...CREDENTIAL_INPUT_PROPS}
              secureTextEntry
              maxLength={10_000}
              disabled={busy}
              onChangeText={value => {
                tokenValueRef.current = value;
              }}
            />
            <Text variant="caption">{t('integrations.githubIdentity.tokenHelp')}</Text>
            <View className="flex-row flex-wrap gap-3">
              <Button
                className={STATE_ACTION_CLASS}
                disabled={busy}
                loading={tokenPending}
                onPress={() => void submitToken()}
              >
                <Text>
                  {tokenPending
                    ? t('integrations.githubIdentity.validating')
                    : t('integrations.githubIdentity.connectToken')}
                </Text>
              </Button>
              <Button
                variant="outline"
                className={STATE_ACTION_CLASS}
                disabled={busy}
                onPress={cancelTokenForm}
              >
                <Text>{t('common.cancel')}</Text>
              </Button>
            </View>
            <GitHubIdentityFailureStatus failure={tokenSave.failure} />
          </Card>
        ) : null}
      </TabScreenScrollView>
      {dialog}
    </View>
  );
}

function GitHubIdentitySkeleton() {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('integrations.githubIdentity.title')}
        backFallback={PROFILE_TAB_HREF}
      />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Section>
          <Skeleton className="h-4 w-full rounded" />
          <Skeleton className="h-4 w-2/3 rounded" />
          <Card>
            <View className="gap-1">
              <Skeleton className="h-4 w-32 rounded" />
              <Skeleton className="h-4 w-full rounded" />
              <Skeleton className="h-4 w-2/3 rounded" />
            </View>
          </Card>
          <RowGroup>
            <RowSkeleton subtitle />
            <RowSkeleton subtitle />
          </RowGroup>
          <Skeleton className="h-11 w-40 rounded-md" />
        </Section>
      </TabScreenScrollView>
    </View>
  );
}
