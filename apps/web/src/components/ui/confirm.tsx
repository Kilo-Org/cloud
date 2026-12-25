'use client';

import * as React from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';

export type ConfirmOptions = {
  title: string;
  description?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  /**
   * Wait behind an active prompt instead of cancelling it. Use this for a
   * prompt that must not replace an unrelated confirmation.
   */
  queue?: boolean;
};

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = React.createContext<ConfirmFn | null>(null);

type PendingConfirmation = {
  options: ConfirmOptions;
  resolve: (value: boolean) => void;
};
type ConfirmationLifecycle = {
  active: PendingConfirmation | null;
  queue: PendingConfirmation[];
};

type RenderedDialog = {
  options: ConfirmOptions;
  open: boolean;
};

/**
 * Mounts a single AlertDialog and exposes an imperative, promise-based
 * confirm() via context. Resolves true on the confirm action; resolves false
 * on Cancel / Escape / outside-click so every dismissal maps to "keep".
 */
export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const lifecycleRef = React.useRef<ConfirmationLifecycle>({ active: null, queue: [] });
  // Presentation snapshot: `options` stays populated while the dialog animates closed.
  const [dialog, setDialog] = React.useState<RenderedDialog | null>(null);

  const settle = React.useCallback((result: boolean) => {
    const lifecycle = lifecycleRef.current;
    const settled = lifecycle.active;
    if (!settled) return;

    const next = lifecycle.queue.shift() ?? null;
    lifecycle.active = next;
    if (next) {
      setDialog({ options: next.options, open: true });
    } else {
      setDialog(prev => (prev ? { ...prev, open: false } : prev));
    }
    settled.resolve(result);
  }, []);

  const confirm = React.useCallback<ConfirmFn>(options => {
    const lifecycle = lifecycleRef.current;
    if (lifecycle.active) {
      if (options.queue) {
        return new Promise<boolean>(resolve => {
          lifecycle.queue.push({ options, resolve });
        });
      }
      // Existing callers replace an in-flight prompt rather than queueing.
      const replaced = lifecycle.active;
      return new Promise<boolean>(resolve => {
        const entry = { options, resolve };
        lifecycle.active = entry;
        setDialog({ options, open: true });
        replaced.resolve(false);
      });
    }
    return new Promise<boolean>(resolve => {
      const entry = { options, resolve };
      lifecycle.active = entry;
      setDialog({ options, open: true });
    });
  }, []);

  React.useEffect(
    () => () => {
      const lifecycle = lifecycleRef.current;
      const settled = lifecycle.active;
      const queued = lifecycle.queue.splice(0);
      lifecycle.active = null;
      settled?.resolve(false);
      for (const entry of queued) entry.resolve(false);
    },
    []
  );

  const handleOpenChange = React.useCallback(
    (open: boolean) => {
      if (!open) settle(false);
    },
    [settle]
  );

  const options = dialog?.options;

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <AlertDialog open={dialog?.open ?? false} onOpenChange={handleOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{options?.title}</AlertDialogTitle>
            {options?.description != null && (
              <AlertDialogDescription>{options.description}</AlertDialogDescription>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{options?.cancelLabel ?? 'Cancel'}</AlertDialogCancel>
            <AlertDialogAction
              variant={options?.destructive ? 'destructive' : 'default'}
              onClick={event => {
                // The action may compose with a close primitive; prevent its
                // follow-up dismissal from cancelling a synchronously promoted prompt.
                event.preventDefault();
                settle(true);
              }}
            >
              {options?.confirmLabel ?? 'Confirm'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ConfirmContext.Provider>
  );
}

/**
 * Returns a stable confirm() that resolves true on confirm, false otherwise.
 *
 *   const confirm = useConfirm();
 *   if (await confirm({ title: 'Disconnect Slack?', destructive: true })) { … }
 */
export function useConfirm(): ConfirmFn {
  const confirm = React.useContext(ConfirmContext);
  if (!confirm) {
    throw new Error('useConfirm must be used within a ConfirmProvider');
  }
  return confirm;
}
