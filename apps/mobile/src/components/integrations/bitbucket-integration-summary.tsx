import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import {
  bitbucketAdditionalPermissions,
  bitbucketConnectionStatusKey,
  type BitbucketIntegrationStatus,
  bitbucketReadOnlyNoticeKey,
  bitbucketRecoveryGuidance,
  bitbucketWorkspaceSelectionGuidance,
} from '@/lib/integrations/bitbucket-details';

const NOTICE_BOX_CLASS = {
  warning: 'gap-1 rounded-xl border border-warn-tile-border bg-warn-tile-bg p-4',
  error: 'gap-1 rounded-xl border border-destructive bg-background p-4',
} as const;
const NOTICE_TITLE_CLASS = {
  warning: 'text-base font-medium text-warn',
  error: 'text-base font-medium text-destructive',
} as const;

export function BitbucketNotice({
  tone = 'warning',
  title,
  description,
}: Readonly<{
  tone?: keyof typeof NOTICE_BOX_CLASS;
  title: string;
  description: string;
}>) {
  return (
    <View className={NOTICE_BOX_CLASS[tone]}>
      <Text className={NOTICE_TITLE_CLASS[tone]}>{title}</Text>
      <Text className="text-sm text-foreground">{description}</Text>
    </View>
  );
}

export function BitbucketStatusCard({
  status,
  statusRefetchFailed,
}: Readonly<{
  status: BitbucketIntegrationStatus;
  statusRefetchFailed: boolean;
}>) {
  const { t } = useTranslation();
  const permissions = bitbucketAdditionalPermissions(status);
  const guidance =
    status.status === 'reconnect_required'
      ? bitbucketRecoveryGuidance({
          method: status.method,
          recoveryAction: status.recoveryAction,
          invalidationReason: status.invalidationReason,
          canManage: status.canManage,
        })
      : null;
  const connected = status.status === 'connected';
  return (
    <Card>
      <View className="flex-row items-start justify-between gap-3">
        <View className="min-w-0 flex-1 gap-1">
          <Text className="text-base font-medium">{t('integrations.bitbucket.title')}</Text>
          <Text variant="muted" className="text-sm">
            {t(
              status.method === 'oauth'
                ? 'integrations.bitbucket.cardDescriptionOAuth'
                : 'integrations.bitbucket.cardDescriptionToken'
            )}
          </Text>
        </View>
        <View
          className={
            connected
              ? 'rounded-full border border-good-tile-border bg-good-tile-bg px-2 py-0.5'
              : 'rounded-full border border-warn-tile-border bg-warn-tile-bg px-2 py-0.5'
          }
        >
          <Text
            className={
              connected ? 'text-xs font-medium text-good' : 'text-xs font-medium text-warn'
            }
          >
            {t(bitbucketConnectionStatusKey(status.status))}
          </Text>
        </View>
      </View>
      {statusRefetchFailed ? (
        <BitbucketNotice
          title={t('integrations.bitbucket.statusRefetchFailedTitle')}
          description={t('integrations.bitbucket.statusRefetchFailedDescription')}
        />
      ) : null}
      {permissions.length > 0 ? (
        <BitbucketNotice
          title={t('integrations.bitbucket.additionalPermissionsTitle')}
          description={t('integrations.bitbucket.additionalPermissionsDescription', {
            scopes: permissions.join(t('common.listJoiner')),
          })}
        />
      ) : null}
      {guidance === null ? null : (
        <BitbucketNotice
          tone="error"
          title={t('integrations.bitbucket.reconnectTitle')}
          description={
            guidance.actionKey === null
              ? t(guidance.problemKey)
              : [t(guidance.problemKey), t(guidance.actionKey)].join(' ')
          }
        />
      )}
    </Card>
  );
}

export function BitbucketWorkspaceSelectionNotice({
  status,
}: Readonly<{ status: BitbucketIntegrationStatus }>) {
  const { t } = useTranslation();
  const guidance = bitbucketWorkspaceSelectionGuidance({
    canManage: status.canManage,
    canSelectWorkspace: 'canSelectWorkspace' in status && status.canSelectWorkspace,
    availableWorkspaceCount:
      'availableWorkspaces' in status ? status.availableWorkspaces.length : 0,
  });
  return <BitbucketNotice title={t(guidance.titleKey)} description={t(guidance.descriptionKey)} />;
}

export function BitbucketReadOnlyNotice({
  status,
}: Readonly<{ status: BitbucketIntegrationStatus }>) {
  const { t } = useTranslation();
  return (
    <Card>
      <Text className="text-base font-medium">{t('integrations.bitbucket.readOnlyTitle')}</Text>
      <Text variant="muted" className="text-sm">
        {t(bitbucketReadOnlyNoticeKey(status))}
      </Text>
    </Card>
  );
}
