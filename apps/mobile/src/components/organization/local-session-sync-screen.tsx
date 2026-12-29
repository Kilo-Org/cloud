import {
  canManageOrganization,
  type OrganizationLocalSessionSyncPolicy,
} from '@kilocode/app-shared/organizations';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useSaveOrgLocalSessionSync } from '@/lib/hooks/use-org-settings-queries';
import {
  isMoneyRole,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import {
  localSessionSyncCardValues,
  unreadableLocalSessionSyncMessage,
} from '@/lib/organization/local-session-sync';
import { knownServerErrorMessage } from '@/lib/server-error-copy';

const TITLE_KEY = 'organization.localSessionSync.title';

/** The loading shape the loaded local session sync form replaces without moving. */
export function LocalSessionSyncLoadingBody() {
  return (
    <View className="gap-6">
      <Skeleton className="h-4 w-64 max-w-full rounded bg-muted-soft" />
      <RowGroup>
        <RowSkeleton trailing="switch" />
      </RowGroup>
      <View className="gap-1.5">
        <Skeleton className="h-3.5 w-full rounded bg-muted-soft" />
        <Skeleton className="h-3.5 w-3/4 rounded bg-muted-soft" />
      </View>
      <Skeleton className="h-5 w-32 rounded bg-muted-soft" />
    </View>
  );
}

type LocalSessionSyncViewProps = Readonly<{
  value: unknown;
  readonly?: boolean;
  isTrialReadOnly?: boolean;
  canManageBilling?: boolean;
  onSave: (policy: OrganizationLocalSessionSyncPolicy) => Promise<void> | void;
}>;

/** The local session sync policy control, with its repair actions and feedback. */
export function LocalSessionSyncView({
  value,
  readonly = false,
  isTrialReadOnly = false,
  canManageBilling = false,
  onSave,
}: LocalSessionSyncViewProps) {
  const { t } = useTranslation();
  const { enabled, unreadable } = localSessionSyncCardValues(value);
  const canRepair = !readonly && !isTrialReadOnly;
  const controlsDisabled = !canRepair || unreadable;
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function savePolicy(policy: OrganizationLocalSessionSyncPolicy) {
    if (!canRepair || saving) {
      return;
    }
    setSaving(true);
    setErrorMessage(null);
    setSaved(false);
    try {
      await onSave(policy);
      setSaved(true);
    } catch (error) {
      setErrorMessage(
        knownServerErrorMessage(error, canManageBilling, 'absent') ??
          t('organizationGuardrails.statusFailed')
      );
    } finally {
      setSaving(false);
    }
  }

  let statusMessage: string | null = null;
  if (errorMessage !== null) {
    statusMessage = errorMessage;
  } else if (saving) {
    statusMessage = t('organizationGuardrails.statusSaving');
  } else if (saved) {
    statusMessage = t('organizationGuardrails.statusSaved');
  }

  return (
    <View className="gap-6">
      {unreadable ? (
        <Card className="gap-2 border border-destructive">
          <Text variant="heading" className="text-destructive">
            {t('organization.localSessionSync.unreadableTitle')}
          </Text>
          <AccessibleStatus
            message={unreadableLocalSessionSyncMessage({ readonly, isTrialReadOnly })}
            tone="status"
            className="text-sm"
          />
          {canRepair ? (
            <View className="flex-row flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={saving}
                onPress={() => {
                  void savePolicy('deny');
                }}
              >
                <Text>{t('organization.localSessionSync.keepOff')}</Text>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={saving}
                onPress={() => {
                  void savePolicy('allow');
                }}
              >
                <Text>{t('organization.localSessionSync.allow')}</Text>
              </Button>
            </View>
          ) : null}
        </Card>
      ) : null}

      <RowGroup>
        <PreferenceRow
          title={t('organization.localSessionSync.switchTitle')}
          value={enabled}
          disabled={controlsDisabled || saving}
          onValueChange={checked => {
            void savePolicy(checked ? 'allow' : 'deny');
          }}
        />
      </RowGroup>

      <Text variant="caption">{t('organization.localSessionSync.help')}</Text>

      <View className="min-h-5 justify-center">
        <AccessibleStatus
          message={statusMessage}
          tone={errorMessage === null ? 'status' : 'error'}
          className="text-sm"
        />
      </View>

      {!canRepair ? (
        <Text variant="caption">
          {readonly ? t('organization.localSessionSync.readonly') : t('organization.hub.planEnded')}
        </Text>
      ) : null}
    </View>
  );
}

function LocalSessionSyncForm({
  organizationId,
  value,
  readonly,
  isTrialReadOnly,
  canManageBilling,
}: Readonly<{
  organizationId: string;
  value: unknown;
  readonly: boolean;
  isTrialReadOnly: boolean;
  canManageBilling: boolean;
}>) {
  const save = useSaveOrgLocalSessionSync(organizationId, canManageBilling);
  return (
    <LocalSessionSyncView
      value={value}
      readonly={readonly}
      isTrialReadOnly={isTrialReadOnly}
      canManageBilling={canManageBilling}
      onSave={async policy => {
        await save.mutateAsync({ organizationId, localSessionSync: policy });
      }}
    />
  );
}

/** The organization's local session sync policy, natively, for every member. */
export function OrganizationLocalSessionSyncScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const membership = useOrgWithMembers(organizationId);

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t(TITLE_KEY)} reserveSubtitle={isResolving} />;
  }

  const header = (
    <ScreenHeader
      title={t(TITLE_KEY)}
      subtitle={org.organizationName}
      backFallback={ORGANIZATION_HUB_PATH}
    />
  );

  if (membership.data == null) {
    if (membership.isError) {
      return (
        <View className="flex-1 bg-background">
          {header}
          <QueryError
            className="bg-background"
            message={t('organization.localSessionSync.loadError')}
            onRetry={() => void membership.refetch()}
            isRetrying={membership.isFetching}
          />
        </View>
      );
    }
    return (
      <View className="flex-1 bg-background">
        {header}
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <LocalSessionSyncLoadingBody />
        </TabScreenScrollView>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      {header}
      <TabScreenScrollView
        automaticallyAdjustKeyboardInsets
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <LocalSessionSyncForm
          key={organizationId}
          organizationId={organizationId}
          value={membership.data.settings.localSessionSync}
          readonly={!canManageOrganization(role)}
          isTrialReadOnly={org.isTrialExpiredForEnforcement}
          canManageBilling={isMoneyRole(role)}
        />
      </TabScreenScrollView>
    </View>
  );
}
