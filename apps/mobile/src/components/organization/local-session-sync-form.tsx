import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import { useSaveOrgLocalSessionSync } from '@/lib/hooks/use-org-settings-queries';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import {
  localSessionSyncAccess,
  readLocalSessionSyncPolicy,
  unreadableLocalSessionSyncGuidance,
} from '@/lib/organization/local-session-sync';
import { type SettingsSaveFailure } from '@/lib/organization/settings-save';
import { knownServerErrorMessage } from '@/lib/server-error-copy';

type LocalSessionSyncFormProps = Readonly<{
  organizationId: string;
  localSessionSync: unknown;
  canManage: boolean;
  isTrialExpiredForEnforcement: boolean;
}>;

/**
 * The organization's local session sync policy: a switch for an owner or admin
 * whose organization is not trial-locked, read-only copy for everyone else,
 * and explicit repair actions when the stored value is unreadable. The switch
 * writes at once, and the last attempt's outcome paints inline through one
 * attempt-scoped feedback store so a stale rejection cannot outlive a newer
 * save.
 */
export function LocalSessionSyncForm({
  organizationId,
  localSessionSync,
  canManage,
  isTrialExpiredForEnforcement,
}: LocalSessionSyncFormProps) {
  const { t } = useTranslation();
  const save = useSaveOrgLocalSessionSync(organizationId, canManage);
  const { feedback, begin } = useSurfaceFeedback<SettingsSaveFailure>();
  const policy = readLocalSessionSyncPolicy(localSessionSync);
  const access = localSessionSyncAccess({ canManage, isTrialExpiredForEnforcement });
  const editable = access === 'editable';
  const unreadable = policy.kind === 'unreadable';
  const saving = feedback.status === 'pending';

  const submit = async (next: 'allow' | 'deny') => {
    if (!editable || saving) {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    try {
      await save.mutateAsync({ organizationId, localSessionSync: next });
      attempt.succeed();
    } catch (error) {
      attempt.fail({
        kind: 'save-failed',
        message:
          knownServerErrorMessage(error, canManage, 'absent') ??
          t('organizationGuardrails.statusFailed'),
      });
    }
  };

  let statusMessage: string | null = null;
  let statusTone: 'error' | 'status' = 'status';
  if (feedback.status === 'pending') {
    statusMessage = t('organizationGuardrails.statusSaving');
  } else if (feedback.status === 'succeeded') {
    statusMessage = t('organizationGuardrails.statusSaved');
  } else if (feedback.status === 'failed') {
    statusMessage = feedback.failure.message;
    statusTone = 'error';
  } else if (access === 'readonly') {
    statusMessage = t('organizationLocalSessionSync.readOnlyStatus');
  } else if (access === 'trial-locked') {
    statusMessage = t('organization.hub.planEnded');
  }

  return (
    <View className="gap-6">
      {unreadable ? (
        <Card className="gap-3 border border-destructive">
          <Text className="text-sm font-medium text-foreground">
            {t('organizationLocalSessionSync.unreadableTitle')}
          </Text>
          <AccessibleStatus
            message={unreadableLocalSessionSyncGuidance(access)}
            tone="error"
            className="text-sm"
          />
          {editable ? (
            <View className="flex-row gap-3">
              <Button
                variant="outline"
                className="flex-1"
                disabled={saving}
                onPress={() => {
                  void submit('deny');
                }}
              >
                <Text>{t('organizationLocalSessionSync.repairKeepOff')}</Text>
              </Button>
              <Button
                variant="secondary"
                className="flex-1"
                disabled={saving}
                onPress={() => {
                  void submit('allow');
                }}
              >
                <Text>{t('organizationLocalSessionSync.repairAllow')}</Text>
              </Button>
            </View>
          ) : null}
        </Card>
      ) : null}
      <RowGroup>
        <PreferenceRow
          title={t('organizationLocalSessionSync.toggleLabel')}
          subtitle={t('organizationLocalSessionSync.toggleHelp')}
          value={policy.kind === 'allow'}
          disabled={!editable || unreadable || saving}
          busy={saving}
          onValueChange={next => {
            void submit(next ? 'allow' : 'deny');
          }}
        />
      </RowGroup>
      <View className="min-h-5 justify-center">
        <AccessibleStatus message={statusMessage} tone={statusTone} className="text-sm" />
      </View>
    </View>
  );
}
