import { useRouter } from 'expo-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState, StateAction } from '@/components/empty-state';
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
import { currentAuthEpoch, isCurrentAuthEpoch, subscribeAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive, subscribeSignOutActive } from '@/lib/auth/sign-out-state';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { trackSshExport } from '@/lib/ssh/analytics';
import { shareSshBackup, sshBackupFailure } from '@/lib/ssh/backup-file';
import { BACKUP_COLLECTIONS } from '@/lib/ssh/backup-payload';
import { SSH_HOST_NEW_ROUTE, SSH_HOSTS_ROUTE } from '@/lib/ssh/routes';
import { requireKeyAccess } from '@/lib/ssh/session/biometric';
import { useSshBackup } from '@/lib/ssh/use-backup';
import { assertSurfaceFailureHandled, type SurfaceAttempt } from '@/lib/surface-feedback';

type ExportSurfaceFailure =
  | { readonly kind: 'locked'; readonly message: string }
  | { readonly kind: 'unavailable'; readonly message: string };

function exportFailureMessage(failure: ExportSurfaceFailure | null): string | null {
  if (failure === null) {
    return null;
  }
  switch (failure.kind) {
    case 'locked':
    case 'unavailable': {
      return failure.message;
    }
    default: {
      return assertSurfaceFailureHandled(failure);
    }
  }
}

export function SshBackupExportScreen({ dev }: { dev?: string }) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const router = useRouter();
  const backup = useSshBackup();
  const { feedback: exporting, failure, begin } = useSurfaceFeedback<ExportSurfaceFailure>();
  const passphrase = useRef('');
  const confirmation = useRef('');
  const abort = useRef<AbortController | null>(null);
  const [length, setLength] = useState(0);
  const [confirmed, setConfirmed] = useState(false);
  const [confirmationTouched, setConfirmationTouched] = useState(false);
  const busy = exporting.status === 'pending';
  const data = backup.data;
  const empty =
    data !== undefined && BACKUP_COLLECTIONS.every(collection => data[collection].length === 0);

  // Device authentication waits for the app to return to the foreground; a
  // departed screen or an auth transition releases that wait and fences the
  // pending attempt so it cannot share a backup afterward.
  useEffect(() => {
    const unsubscribeSignOut = subscribeSignOutActive(() => {
      if (isSignOutActive()) {
        abort.current?.abort();
      }
    });
    const unsubscribeEpoch = subscribeAuthEpoch(() => {
      abort.current?.abort();
    });
    return () => {
      unsubscribeSignOut();
      unsubscribeEpoch();
      abort.current?.abort();
      abort.current = null;
    };
  }, []);

  function publish(
    attempt: SurfaceAttempt<ExportSurfaceFailure>,
    controller: AbortController,
    epoch: number
  ): boolean {
    if (!attempt.owns()) {
      return false;
    }
    if (controller.signal.aborted || !isCurrentAuthEpoch(epoch) || isSignOutActive()) {
      attempt.abandon();
      return false;
    }
    return true;
  }

  async function exportBackup() {
    if (
      backup.data === undefined ||
      passphrase.current.length < 8 ||
      passphrase.current !== confirmation.current
    ) {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    const epoch = currentAuthEpoch();
    const controller = new AbortController();
    abort.current = controller;
    const payload = backup.data;
    const secret = passphrase.current;
    const signal = controller.signal;
    try {
      const allowed = await requireKeyAccess(t('ssh.session.keyPrompt'), signal);
      if (!publish(attempt, controller, epoch)) {
        return;
      }
      if (!allowed) {
        attempt.fail({ kind: 'locked', message: t('ssh.storage.lockedMessage') });
        trackSshExport('cancelled', null);
        return;
      }
      try {
        await shareSshBackup(payload, secret, { signal });
      } catch (error) {
        if (!publish(attempt, controller, epoch)) {
          return;
        }
        trackSshExport('failed', sshBackupFailure(error));
        attempt.fail({ kind: 'unavailable', message: t('ssh.backup.unavailable') });
        return;
      }
      if (!publish(attempt, controller, epoch)) {
        return;
      }
      trackSshExport('completed', null);
      attempt.succeed();
    } finally {
      if (abort.current === controller) {
        abort.current = null;
      }
    }
  }

  const statusMessage = exportFailureMessage(failure);

  let strengthKey = 'ssh.backup.strengthShort';
  if (length >= 12) {
    strengthKey = 'ssh.backup.strengthLong';
  } else if (length >= 8) {
    strengthKey = 'ssh.backup.strengthGood';
  }
  let body: ReactNode = null;
  if (backup.isPending || dev === 'loading') {
    body = <SshBackupLoading exporting />;
  } else if (backup.isError || dev === 'error') {
    body = (
      <SshStorageError
        error={backup.error ?? new Error('Backup fixture storage unavailable')}
        onRetry={() => void backup.refetch()}
        isRetrying={backup.isFetching}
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
              setLength(value.length);
              setConfirmed(value === confirmation.current);
            }}
          />
          <Text className="min-h-10 text-sm text-muted-foreground">{t(strengthKey)}</Text>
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
          disabled={busy || length < 8 || !confirmed}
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
          <AccessibleStatus message={statusMessage} className="text-sm" />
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
