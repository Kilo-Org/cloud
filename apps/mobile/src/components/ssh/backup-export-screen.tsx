import { useRouter } from 'expo-router';
import { type ReactNode, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { SshBackupLoading } from '@/components/ssh/backup-loading';
import { SshBackupSummary } from '@/components/ssh/backup-summary';
import { SshStorageError } from '@/components/ssh/ssh-storage-error';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Lock, Plus, Server } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { formatNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { trackSshExport } from '@/lib/ssh/analytics';
import { shareSshBackup, sshBackupFailure } from '@/lib/ssh/backup-file';
import { BACKUP_COLLECTIONS } from '@/lib/ssh/backup-payload';
import { SSH_HOST_NEW_ROUTE, SSH_HOSTS_ROUTE } from '@/lib/ssh/routes';
import { requireKeyAccess } from '@/lib/ssh/session/biometric';
import { useSshBackup, useSshExportMinPassphraseChars } from '@/lib/ssh/use-backup';

function passphraseLength(value: string): number {
  return value.match(/[\s\S]/gu)?.length ?? 0;
}

export function SshBackupExportScreen({ dev }: { dev?: string }) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const router = useRouter();
  const backup = useSshBackup();
  const minPassphrase = useSshExportMinPassphraseChars();
  const minPassphraseChars = minPassphrase.data;
  const passphrase = useRef('');
  const confirmation = useRef('');
  const [length, setLength] = useState(0);
  const [confirmed, setConfirmed] = useState(false);
  const [confirmationTouched, setConfirmationTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const data = backup.data;
  const empty =
    data !== undefined && BACKUP_COLLECTIONS.every(collection => data[collection].length === 0);

  async function exportBackup() {
    if (
      backup.data === undefined ||
      busy ||
      minPassphraseChars === undefined ||
      passphraseLength(passphrase.current) < minPassphraseChars ||
      passphrase.current !== confirmation.current
    ) {
      return;
    }
    setBusy(true);
    setFailed(false);
    try {
      if (!(await requireKeyAccess(t('ssh.storage.lockedTitle')))) {
        return;
      }
      const outcome = await shareSshBackup(backup.data, passphrase.current);
      if (outcome === 'cancelled') {
        return;
      }
      trackSshExport('completed', null);
    } catch (error) {
      trackSshExport('failed', sshBackupFailure(error));
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const strengthThresholds =
    minPassphraseChars === undefined
      ? undefined
      : { good: minPassphraseChars, long: minPassphraseChars + 4 };
  let strengthKey = 'ssh.backup.strengthShort';
  let strengthThreshold = strengthThresholds?.good;
  if (strengthThresholds !== undefined) {
    if (length >= strengthThresholds.long) {
      strengthKey = 'ssh.backup.strengthLong';
      strengthThreshold = undefined;
    } else if (length >= strengthThresholds.good) {
      strengthKey = 'ssh.backup.strengthGood';
      strengthThreshold = strengthThresholds.long;
    }
  }
  // Catalogs carry the default core threshold as a numeral; rewrite it so the
  // guidance follows whatever minimum the native core reports.
  const strengthCopy = t(strengthKey);
  const strengthGuidance =
    strengthThreshold === undefined
      ? strengthCopy
      : strengthCopy.replace(/\p{Nd}+/u, formatNumber(strengthThreshold, i18n.language));
  let body: ReactNode = null;
  if (backup.isPending || minPassphrase.isPending || dev === 'loading') {
    body = <SshBackupLoading exporting />;
  } else if (backup.isError || dev === 'error') {
    body = (
      <SshStorageError
        error={backup.error ?? new Error('Backup fixture storage unavailable')}
        onRetry={() => void backup.refetch()}
        isRetrying={backup.isFetching}
      />
    );
  } else if (minPassphrase.isError) {
    body = (
      <QueryError
        title={t('common.somethingWentWrong')}
        message={t('ssh.backup.unavailable')}
        onRetry={() => void minPassphrase.refetch()}
        isRetrying={minPassphrase.isFetching}
      />
    );
  } else if (empty || dev === 'empty') {
    body = (
      <EmptyState
        icon={Server}
        title={t('ssh.backup.empty')}
        action={
          <StateAction
            icon={Plus}
            label={t('ssh.hosts.addHost')}
            onPress={() => {
              router.push(SSH_HOST_NEW_ROUTE);
            }}
          />
        }
      />
    );
  } else {
    body = (
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName="gap-5 px-4 pt-4"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <Text className="text-sm text-muted-foreground">{t('ssh.backup.exportDescription')}</Text>
        <SshBackupSummary backup={backup.data} />
        <View className="gap-1.5">
          <FormField
            label={t('ssh.session.passphrase')}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            disabled={busy}
            onChangeText={value => {
              passphrase.current = value;
              setLength(passphraseLength(value));
              setConfirmed(value === confirmation.current);
            }}
          />
          <Text className="min-h-10 text-sm text-muted-foreground">{strengthGuidance}</Text>
        </View>
        <FormField
          label={t('ssh.backup.confirmPassphrase')}
          error={confirmationTouched && !confirmed ? t('ssh.backup.mismatch') : undefined}
          reserveErrorMessages={[t('ssh.backup.mismatch')]}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          disabled={busy}
          onChangeText={value => {
            confirmation.current = value;
            setConfirmationTouched(value.length > 0);
            setConfirmed(value === passphrase.current);
          }}
        />
        <Button
          className={STATE_ACTION_CLASS}
          disabled={
            busy || minPassphraseChars === undefined || length < minPassphraseChars || !confirmed
          }
          onPress={() => void exportBackup()}
        >
          <View className="h-5 w-5 items-center justify-center">
            {busy ? (
              <ActivityIndicator size="small" />
            ) : (
              <Lock size={16} color={colors.primaryForeground} />
            )}
          </View>
          <Text>{t('ssh.backup.share')}</Text>
        </Button>
        <View className="min-h-12">
          <AccessibleStatus
            message={failed ? t('ssh.backup.unavailable') : null}
            className="text-sm"
          />
        </View>
      </DetailScreenScrollView>
    );
  }
  return (
    <View className="flex-1 bg-background" testID="ssh-backup-export">
      <ScreenHeader title={t('ssh.backup.exportTitle')} backFallback={SSH_HOSTS_ROUTE} />
      {body}
    </View>
  );
}
