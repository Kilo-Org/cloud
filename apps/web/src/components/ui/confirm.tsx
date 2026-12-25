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
  id: number;
  options: ConfirmOptions;
  resolve: (value: boolean) => void;
};
type ConfirmationLifecycle = {
  active: PendingConfirmation | null;
  queue: PendingConfirmation[];
};

type RenderedDialog = {
  id: number;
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
  const nextIdRef = React.useRef(0);
  // Presentation snapshot: `options` stays populated while the dialog animates closed.
  const [dialog, setDialog] = React.useState<RenderedDialog | null>(null);

  const createEntry = React.useCallback(
    (options: ConfirmOptions, resolve: (value: boolean) => void): PendingConfirmation => ({
      id: ++nextIdRef.current,
      options,
      resolve,
    }),
    []
  );

  const settle = React.useCallback((result: boolean, expectedId?: number) => {
    const lifecycle = lifecycleRef.current;
    const settled = lifecycle.active;
    if (!settled) return;
    if (expectedId !== undefined && settled.id !== expectedId) return;

    const next = lifecycle.queue.shift() ?? null;
    lifecycle.active = next;
    if (next) {
      setDialog({ id: next.id, options: next.options, open: true });
    } else {
      setDialog(prev => (prev ? { ...prev, open: false } : prev));
    }
    settled.resolve(result);
  }, []);

  const confirm = React.useCallback<ConfirmFn>(
    options => {
      const lifecycle = lifecycleRef.current;
      if (lifecycle.active) {
        if (options.queue) {
          return new Promise<boolean>(resolve => {
            lifecycle.queue.push(createEntry(options, resolve));
          });
        }
        // Existing callers replace an in-flight prompt rather than queueing.
        const replaced = lifecycle.active;
        return new Promise<boolean>(resolve => {
          const entry = createEntry(options, resolve);
          lifecycle.active = entry;
          setDialog({ id: entry.id, options, open: true });
          replaced.resolve(false);
        });
      }
      return new Promise<boolean>(resolve => {
        const entry = createEntry(options, resolve);
        lifecycle.active = entry;
        setDialog({ id: entry.id, options, open: true });
      });
    },
    [createEntry]
  );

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
  const activeId = dialog?.id;

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <AlertDialog open={dialog?.open ?? false} onOpenChange={handleOpenChange}>
        <AlertDialogContent key={activeId ?? 'closed'}>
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
                // A double-click's second click can land on a promoted prompt's
                // freshly mounted action button; require a fresh gesture for it.
                if (event.detail > 1) return;
                settle(true, activeId);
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
