import { storage } from '#imports';
import { useCallback, useEffect, useState } from 'react';
import type { JSX } from 'react';
import { LEGACY_ACCOUNT_FENCE_KEY, RETIRED_AUTH_STORAGE_KEY } from '@/src/shared/account-storage';
import { readSession } from '@/src/shared/uts-session-store';
import type { UtsTarget } from '@/src/shared/uts-target';
import { Shell, ShellHeader } from './auth-shell';
import { UtsApp } from './uts-app';

type Entry =
  | { readonly kind: 'checking' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'next' };

const retryButtonClassName =
  'h-9 rounded-md border border-border bg-surface-overlay px-3 type-label text-foreground-on-secondary transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background';

/**
 * The side-panel entry. It signs in with UTS and never sends a device-code token: a store that
 * cannot be read is a retryable error, never a reason to choose another account.
 */
export function ProductionEntry({ target }: { readonly target: UtsTarget }): JSX.Element {
  const [entry, setEntry] = useState<Entry>({ kind: 'checking' });

  const evaluate = useCallback(
    async (active: { current: boolean }): Promise<void> => {
      /*
       * The device-code credential of an older build is removed, never read. Its unkeyed stores
       * belong to an account UTS cannot name, so admission must clear them rather than adopt them.
       */
      const retired = await Promise.resolve(
        storage.getItem<unknown>(RETIRED_AUTH_STORAGE_KEY)
      ).then(
        value => value,
        () => 'unreadable' as const
      );
      if (retired === 'unreadable') {
        if (active.current) {
          setEntry({ kind: 'unreadable' });
        }
        return;
      }
      if (retired !== null && retired !== undefined) {
        try {
          await Promise.resolve(storage.setItem(LEGACY_ACCOUNT_FENCE_KEY, true));
        } catch {
          /* Without a durable fence the old account cannot be told apart: refuse to admit. */
          if (active.current) {
            setEntry({ kind: 'unreadable' });
          }
          return;
        }
      }
      try {
        await Promise.resolve(storage.removeItem(RETIRED_AUTH_STORAGE_KEY));
      } catch {
        if (active.current) {
          setEntry({ kind: 'unreadable' });
        }
        return;
      }
      const session = await readSession(target.environment).then(
        (stored): boolean | 'unreadable' => stored !== undefined,
        (): 'unreadable' => 'unreadable'
      );
      if (active.current) {
        setEntry(session === 'unreadable' ? { kind: 'unreadable' } : { kind: 'next' });
      }
    },
    [target.environment]
  );

  useEffect(() => {
    const active = { current: true };
    void evaluate(active);
    return (): void => {
      active.current = false;
    };
  }, [evaluate]);

  if (entry.kind === 'checking') {
    return (
      <Shell>
        <ShellHeader />
        <div className="flex flex-1 items-center justify-center px-4 py-6">
          <p className="type-body text-foreground-muted">Checking session...</p>
        </div>
      </Shell>
    );
  }

  if (entry.kind === 'unreadable') {
    return (
      <Shell>
        <ShellHeader />
        <div className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-4 px-4 py-6">
          <h1 className="type-heading text-foreground">Session unavailable</h1>
          <p className="type-body text-foreground">
            Kilo could not read this browser&apos;s saved session. Retry to check again.
          </p>
          <button
            className={retryButtonClassName}
            onClick={() => {
              setEntry({ kind: 'checking' });
              void evaluate({ current: true });
            }}
            type="button"
          >
            Retry
          </button>
        </div>
      </Shell>
    );
  }

  return <UtsApp target={target} />;
}
