/* eslint-disable @typescript-eslint/promise-function-async, require-await -- The confirm settles the returned Promise from the dialog's own callback, so the function cannot await anything. */
import { createElement, type ReactNode, useCallback, useEffect, useState } from 'react';

import { DestructiveConfirmDialog } from '@/components/destructive-confirm-dialog';
import { i18n } from '@/i18n';

export type RemoteSessionExitConfirmation = {
  /**
   * Asks the user to confirm the exit. Resolves `true` on Exit session and
   * `false` on Keep session running or a dismissal.
   */
  confirmExit: () => Promise<boolean>;
  /** The confirm node; render it in the host that owns the exit trigger. */
  exitDialog: ReactNode;
};

/**
 * Remote-session exit confirm. The native `Alert.alert` cannot carry the
 * destructive affordance on Android: its `AlertDialog` paints every button
 * with the theme accent, so `style: 'destructive'` never reaches the screen
 * there. This is the in-app `DestructiveConfirmDialog` on both platforms
 * instead — one implementation, with the destructive red fill and a neutral
 * outline.
 *
 * The hook holds the single pending answer in state and returns the node the
 * caller mounts; the node is null while no confirm is pending. A newer call
 * settles the superseded pending call as "keep running", and a host that
 * unmounts with the confirm still open answers the same way a dismissed native
 * alert gave.
 */
export function useRemoteSessionExitConfirmation(): RemoteSessionExitConfirmation {
  const [pending, setPending] = useState<{ settle: (confirmed: boolean) => void } | null>(null);

  useEffect(() => {
    if (!pending) {
      return undefined;
    }
    return () => {
      pending.settle(false);
    };
  }, [pending]);

  const settle = useCallback((confirmed: boolean) => {
    setPending(current => {
      current?.settle(confirmed);
      return null;
    });
  }, []);

  const confirmExit = useCallback(
    (): Promise<boolean> =>
      new Promise<boolean>(resolve => {
        setPending(current => {
          current?.settle(false);
          return { settle: resolve };
        });
      }),
    []
  );

  return {
    confirmExit,
    exitDialog: pending
      ? createElement(DestructiveConfirmDialog, {
          title: i18n.t('agentChat.remoteSession.exitTitle'),
          message: i18n.t('agentChat.remoteSession.exitMessage'),
          confirmLabel: i18n.t('agentChat.remoteSession.exitSession'),
          cancelLabel: i18n.t('agentChat.remoteSession.keepSessionRunning'),
          onConfirm: () => {
            settle(true);
          },
          onCancel: () => {
            settle(false);
          },
        })
      : null,
  };
}
