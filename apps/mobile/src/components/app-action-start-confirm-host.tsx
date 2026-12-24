import { Portal } from '@rn-primitives/portal';
import { useEffect, useSyncExternalStore } from 'react';

import { DestructiveConfirmDialog } from '@/components/destructive-confirm-dialog';
import { i18n } from '@/i18n';
import {
  answerAppActionStartConfirm,
  cancelPendingAppActionStartConfirms,
  setAppActionStartConfirmHostMounted,
  settleAllAppActionStartConfirms,
  startConfirmationCopy,
  useAppActionStartConfirmRequest,
} from '@/lib/app-actions/start-confirm';
import { getAppLockStatus, subscribeAppLockStatus } from '@/lib/app-lock-state';

/**
 * Draws the confirmation an externally requested `StartAgent` waits on.
 * Mounted once at the app root so a request that arrives before any screen,
 * or while a native sheet is presented, has a surface to answer it.
 *
 * The dialog is a native sheet, so it stacks above form-sheet routes, and it
 * is rendered through the app-root portal so the modal veil does not hide it.
 * The host tracks the app lock: when the app leaves `unlocked`, the surface is
 * asked to dismiss and every waiting confirmation resolves false, so the
 * prompt, repository, and session id never stay readable over the lock scene.
 */
export function AppActionStartConfirmHost() {
  const request = useAppActionStartConfirmRequest();
  const lockStatus = useSyncExternalStore(
    subscribeAppLockStatus,
    getAppLockStatus,
    getAppLockStatus
  );

  useEffect(() => {
    setAppActionStartConfirmHostMounted(true);
    return () => {
      setAppActionStartConfirmHostMounted(false);
      settleAllAppActionStartConfirms(false);
    };
  }, []);

  useEffect(() => {
    if (lockStatus !== 'unlocked') {
      cancelPendingAppActionStartConfirms();
    }
  }, [lockStatus]);

  if (request === undefined) {
    return null;
  }

  const copy = startConfirmationCopy(request.input);
  return (
    <Portal name="app-action-start-confirm">
      <DestructiveConfirmDialog
        key={request.id}
        title={copy.title}
        message={copy.message}
        confirmLabel={i18n.t('common.continue')}
        confirmVariant="default"
        cancelLabel={i18n.t('common.cancel')}
        dismissRequested={request.dismissed || lockStatus !== 'unlocked'}
        onConfirm={() => {
          answerAppActionStartConfirm(request.id, true);
        }}
        onCancel={() => {
          answerAppActionStartConfirm(request.id, false);
        }}
      />
    </Portal>
  );
}
