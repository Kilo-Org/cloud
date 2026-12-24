import { Portal } from '@rn-primitives/portal';
import { useEffect } from 'react';

import { DestructiveConfirmDialog } from '@/components/destructive-confirm-dialog';
import { i18n } from '@/i18n';
import {
  answerAppActionConfirm,
  forgetAppActionConfirm,
  settleAllAppActionConfirms,
  useAppActionConfirmRequest,
} from '@/lib/app-actions/confirm-app-action-start';

/**
 * Draws the confirmation a `StartAgent` request waits on. Mounted once at the
 * app root so a request from a native entry point has a surface regardless of
 * the screen in front.
 *
 * The request's lock gate belongs to the store (`confirm-app-action-start`):
 * when the app lock closes while the dialog is open, the request is marked
 * dismissed and the dialog goes out through its own sheet dismissal. The
 * title and message are cleared for that dismissal, so the prompt, repository
 * and session text leave the screen with the lock rather than staying above
 * it while the sheet animates closed.
 */
export function AppActionConfirmHost() {
  const request = useAppActionConfirmRequest();

  useEffect(
    () => () => {
      settleAllAppActionConfirms(false);
    },
    []
  );

  if (request === undefined) {
    return null;
  }

  return (
    <Portal name="app-action-confirm">
      <DestructiveConfirmDialog
        // A fresh dialog per request: the sheet of an answered request is
        // already dismissing, so the next request would update it behind a
        // closed sheet.
        key={request.id}
        title={request.dismissed ? '' : request.title}
        message={request.dismissed ? '' : request.message}
        confirmLabel={i18n.t('common.continue')}
        cancelLabel={i18n.t('common.cancel')}
        dismissRequested={request.dismissed}
        onConfirm={() => {
          answerAppActionConfirm(request.id, true);
        }}
        onCancel={() => {
          if (request.dismissed) {
            // The dismissal report for a request nothing waits on: the entry
            // only has to leave so a queued request can be drawn.
            forgetAppActionConfirm(request.id);
            return;
          }
          answerAppActionConfirm(request.id, false);
        }}
      />
    </Portal>
  );
}
