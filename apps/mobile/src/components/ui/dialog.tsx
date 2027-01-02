import { Content, Portal, Root } from '@rn-primitives/dialog';
import { useCallback, useEffect, useState } from 'react';
import { Keyboard, Pressable, View } from 'react-native';

import { DestructiveConfirmDialog } from '@/components/destructive-confirm-dialog';
import { useAppUnlocked } from '@/lib/app-unlock-status-context';
import { useModalSurfaceHold } from '@/lib/modal-surface-veil';
import { cn } from '@/lib/utils';

/**
 * The app's dialog surfaces. This file is the only place that imports
 * `@rn-primitives/dialog`; everything else imports from here. See the "Unified
 * Elements" table in `apps/mobile/AGENTS.md`.
 *
 * DialogCard renders through a portal and cannot paint above a native sheet.
 * useConfirmDialog presents DestructiveConfirmDialog as a native sheet, so a
 * confirmation reached from a formSheet or SessionPageSheet remains visible.
 */

type DialogCardProps = {
  /** Dismiss the card. A backdrop tap and Android Back both route here. */
  onClose: () => void;
  /** Where the card sits in the window. Defaults to the centre. */
  placement?: 'top' | 'centred';
  children: React.ReactNode;
};

/** Hides dormant portal content without unmounting it, so drafts survive. */
const HIDDEN_CONTENT_STYLE = { opacity: 0 } as const;

/**
 * A form in a card, over a dimmed app. Dismissing is the caller's, and the card
 * hosts arbitrary content: use this for a dialog that is not a confirm — a
 * rename field, a rating form.
 *
 * `@rn-primitives/dialog` owns Android Back, the accessibility escape and the
 * accessibility focus. It does not own the backdrop, so this card draws its own
 * pressable backdrop: a tap outside dismisses, the way the RN `Modal` it
 * replaced did.
 */
export function DialogCard({
  onClose,
  placement = 'centred',
  children,
}: Readonly<DialogCardProps>) {
  const appUnlocked = useAppUnlocked();
  // DialogCard renders through the app-root PortalHost, outside the scene
  // wrapper that App Lock hides. Keep the portal mounted but hidden while
  // locked: unmounting it would drop drafts held in uncontrolled fields inside
  // the children, while hiding it keeps the unlock screen interactive and the
  // modal veil released.
  return (
    <PresentedDialogCard onClose={onClose} placement={placement} appUnlocked={appUnlocked}>
      {children}
    </PresentedDialogCard>
  );
}

function PresentedDialogCard({
  onClose,
  placement = 'centred',
  appUnlocked,
  children,
}: Readonly<DialogCardProps & { appUnlocked: boolean }>) {
  // A portal card renders inside the app window, so the screen it covers must be
  // taken out of the app's own tree by the root: Android ignores
  // `accessibilityViewIsModal`, which is set on the card's content below. Hold
  // the veil only while presented: the lock screen lives in the covered tree.
  useModalSurfaceHold(appUnlocked);
  // Keep mounted fields from staying first responder while hidden: a focused
  // input can otherwise keep or raise the keyboard over the unlock screen and
  // still receive typing or a submit key. Children stay mounted so drafts hold.
  useEffect(() => {
    if (!appUnlocked) {
      Keyboard.dismiss();
    }
  }, [appUnlocked]);
  return (
    <Root
      open
      onOpenChange={open => {
        if (!open && appUnlocked) {
          onClose();
        }
      }}
    >
      <Portal>
        <Content
          accessibilityViewIsModal={appUnlocked}
          accessibilityElementsHidden={!appUnlocked}
          importantForAccessibility={appUnlocked ? 'auto' : 'no-hide-descendants'}
          pointerEvents={appUnlocked ? 'auto' : 'none'}
          style={appUnlocked ? undefined : HIDDEN_CONTENT_STYLE}
          className={cn(
            'absolute inset-0 px-6',
            placement === 'top' ? 'justify-start pt-[25%]' : 'justify-center'
          )}
        >
          <Pressable
            accessible={false}
            focusable={false}
            className="absolute inset-0"
            onPress={onClose}
          >
            <View className="absolute inset-0 bg-black opacity-50" />
          </Pressable>
          <View className="gap-4 rounded-xl bg-card p-5">{children}</View>
        </Content>
      </Portal>
    </Root>
  );
}

type ConfirmDialogRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  /** The safe choice's label; defaults to the generic Cancel. */
  cancelLabel?: string;
  /** A third, non-destructive choice rendered between Cancel and the confirm. */
  extraAction?: { label: string; onPress: () => void };
  onConfirm: () => void;
  /** Runs when the confirmation is dismissed unconfirmed: Cancel, the backdrop,
   * or Android Back. Omit it when nothing has to learn the answer. */
  onCancel?: () => void;
};

/**
 * The confirmation state plus its node. Call `confirm(request)` where the
 * confirmation is triggered and render `{dialog}` in the same tree:
 *
 * ```tsx
 * const { confirm, dialog } = useConfirmDialog();
 * ...
 * <Pressable onPress={() => { confirm({ title, message, confirmLabel, onConfirm }); }} />
 * ...
 * {dialog}
 * ```
 *
 * The node renders nothing while no request is pending. Do not call `confirm`
 * from a tree that unmounts before the user answers — mount the dialog in a
 * tree that outlives the trigger, as `FeedbackPromptProvider` does for the
 * feedback prompt. A caller that has to act on the answer either way passes
 * both `onConfirm` and `onCancel`; the request carries no promise of its own.
 */
export function useConfirmDialog() {
  const [request, setRequest] = useState<ConfirmDialogRequest | null>(null);

  const confirm = useCallback((next: ConfirmDialogRequest) => {
    setRequest(next);
  }, []);

  const dismiss = useCallback(() => {
    setRequest(null);
  }, []);

  const dialog =
    request === null ? null : (
      <DestructiveConfirmDialog
        title={request.title}
        message={request.message}
        confirmLabel={request.confirmLabel}
        cancelLabel={request.cancelLabel}
        extraAction={
          // Cleared like `onConfirm` and `onCancel`: the dialog runs this after
          // the sheet finished dismissing, and a request left behind would keep
          // a dismissed sheet mounted, so the next `confirm` would reuse that
          // instance and start it already closed.
          request.extraAction && {
            label: request.extraAction.label,
            onPress: () => {
              setRequest(null);
              request.extraAction?.onPress();
            },
          }
        }
        onConfirm={() => {
          setRequest(null);
          request.onConfirm();
        }}
        onCancel={() => {
          dismiss();
          request.onCancel?.();
        }}
      />
    );

  return { confirm, dialog };
}

export type { ConfirmDialogRequest, DialogCardProps };
