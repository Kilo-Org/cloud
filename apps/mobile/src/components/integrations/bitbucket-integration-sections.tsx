import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { KvRow } from '@/components/ui/kv-row';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import {
  type BitbucketIntegrationStatus,
  bitbucketMethodLabelKey,
  type BitbucketRefreshFeedback,
  canDisconnectBitbucket,
  canRefreshBitbucketRepositories,
  canReplaceBitbucketToken,
} from '@/lib/integrations/bitbucket-details';
import { parseTimestamp, timeAgo } from '@/lib/utils';

import { BitbucketNotice } from './bitbucket-integration-summary';

export function BitbucketWorkspaceSection({
  status,
  now,
}: Readonly<{ status: BitbucketIntegrationStatus; now: number }>) {
  const { t } = useTranslation();
  const validationTime =
    status.lastValidatedAt === null
      ? t('integrations.bitbucket.notRecorded')
      : timeAgo(parseTimestamp(status.lastValidatedAt), undefined, now);
  const authorizingNickname = 'authorizingNickname' in status ? status.authorizingNickname : null;
  return (
    <Section label={t('integrations.bitbucket.workspaceStatus')}>
      <RowGroup>
        <KvRow
          label={t('integrations.bitbucket.methodLabel')}
          value={t(bitbucketMethodLabelKey(status.method))}
          valueFace="text"
        />
        {status.method === 'oauth' ? (
          <KvRow
            label={t('integrations.bitbucket.authorizedAccount')}
            value={authorizingNickname ?? t('integrations.bitbucket.notAvailable')}
          />
        ) : null}
        <KvRow
          label={t('integrations.bitbucket.displayName')}
          value={status.workspace?.displayName ?? t('integrations.bitbucket.notAvailable')}
          valueFace="text"
        />
        <KvRow
          label={t('integrations.bitbucket.canonicalSlug')}
          value={status.workspace?.slug ?? t('integrations.bitbucket.notAvailable')}
        />
        <KvRow
          label={t('integrations.bitbucket.workspaceUuid')}
          value={status.workspace?.uuid ?? t('integrations.bitbucket.notAvailable')}
        />
        {status.method === 'workspace_access_token' ? (
          <KvRow
            label={t('integrations.bitbucket.lastValidation')}
            value={validationTime}
            valueFace="text"
          />
        ) : null}
      </RowGroup>
    </Section>
  );
}

export function BitbucketRepositoryCacheSection({
  status,
  now,
  refreshing,
  refreshFeedback,
  refreshFailureMessage,
  onRefresh,
}: Readonly<{
  status: BitbucketIntegrationStatus;
  now: number;
  refreshing: boolean;
  refreshFeedback: BitbucketRefreshFeedback | null;
  refreshFailureMessage: string | null;
  onRefresh: () => void;
}>) {
  const { t } = useTranslation();
  const cache = status.repositoryCache;
  const syncTime =
    cache.syncedAt === null
      ? t('integrations.bitbucket.notYetSynced')
      : timeAgo(parseTimestamp(cache.syncedAt), undefined, now);
  const canRefresh = canRefreshBitbucketRepositories(status);
  let cacheBody: ReactNode = null;
  if (cache.status === 'uninitialized') {
    cacheBody = (
      <Text variant="muted" className="text-sm">
        {t(
          status.canManage
            ? 'integrations.bitbucket.cacheUninitializedManager'
            : 'integrations.bitbucket.cacheUninitializedReadOnly'
        )}
      </Text>
    );
  } else if (cache.repositories.length === 0) {
    cacheBody = (
      <Text variant="muted" className="text-sm">
        {t('integrations.bitbucket.cacheEmpty')}
      </Text>
    );
  } else {
    cacheBody = (
      <RowGroup>
        {cache.repositories.map(repository => (
          <RowFrame
            key={repository.id}
            trailing={{
              kind: 'badge',
              label: t(
                repository.private
                  ? 'integrations.bitbucket.private'
                  : 'integrations.bitbucket.public'
              ),
            }}
          >
            <Text variant="mono" className="text-sm">
              {repository.fullName}
            </Text>
          </RowFrame>
        ))}
      </RowGroup>
    );
  }
  return (
    <Section label={t('integrations.bitbucket.repositoryCache')}>
      <Text variant="muted" className="text-xs">
        {t('integrations.bitbucket.lastSync', { time: syncTime })}
      </Text>
      {status.canManage ? (
        <Button
          variant="outline"
          loading={refreshing}
          disabled={refreshing || !canRefresh}
          onPress={onRefresh}
        >
          <Text>
            {refreshing
              ? t('integrations.bitbucket.refreshingRepositories')
              : t('agentChat.newSession.refreshRepositories')}
          </Text>
        </Button>
      ) : null}
      {refreshFeedback === null ? null : (
        <BitbucketNotice
          tone={refreshFeedback.tone}
          title={t(refreshFeedback.titleKey)}
          description={t(refreshFeedback.descriptionKey)}
        />
      )}
      {refreshFailureMessage === null ? null : (
        <BitbucketNotice
          tone="error"
          title={t('integrations.bitbucket.refresh.failedTitle')}
          description={refreshFailureMessage}
        />
      )}
      {cacheBody}
    </Section>
  );
}

export function BitbucketControlsSection({
  status,
  onReplaceToken,
  onDisconnect,
  onRevokeToken,
}: Readonly<{
  status: BitbucketIntegrationStatus;
  onReplaceToken: () => void;
  onDisconnect: () => void;
  onRevokeToken: () => void;
}>) {
  const { t } = useTranslation();
  if (!canDisconnectBitbucket(status)) {
    return null;
  }
  let controlsDescription = t('integrations.bitbucket.controlsDescriptionToken');
  if (status.method === 'oauth') {
    controlsDescription = t('integrations.bitbucket.controlsDescriptionOAuth');
  } else if (status.recoveryAction === 'disconnect_and_connect') {
    controlsDescription = t('integrations.bitbucket.controlsDescriptionDisconnectAndConnect');
  }
  return (
    <Section label={t('integrations.bitbucket.controls')}>
      <Card>
        <Text variant="muted" className="text-sm">
          {controlsDescription}
        </Text>
        <View className="gap-3">
          {canReplaceBitbucketToken(status) ? (
            <Button variant="outline" onPress={onReplaceToken}>
              <Text>{t('integrations.bitbucket.replaceToken')}</Text>
            </Button>
          ) : null}
          <Button variant="destructive" onPress={onDisconnect}>
            <Text>{t('integrations.bitbucket.disconnect')}</Text>
          </Button>
          {status.method === 'workspace_access_token' ? (
            <Button variant="link" onPress={onRevokeToken}>
              <Text>{t('integrations.bitbucket.revokeToken')}</Text>
            </Button>
          ) : null}
        </View>
      </Card>
    </Section>
  );
}
