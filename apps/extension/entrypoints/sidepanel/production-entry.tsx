import { storage } from '#imports';
import { useCallback, useEffect, useState } from 'react';
import type { JSX } from 'react';
import { loadStoredAuth } from '@/src/shared/auth';
import { readSession } from '@/src/shared/uts-session-store';
import type { UtsTarget } from '@/src/shared/uts-target';
import { Shell, ShellHeader } from './auth-shell';
import { UtsApp } from './uts-app';

type Entry =
  | { readonly kind: 'checking' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'next'; readonly legacyDetected: boolean };

const retryButtonClassName =
  'h-9 rounded-md border border-border bg-surface-overlay px-3 type-label text-foreground-on-secondary transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background';

/**
 * The release side-panel entry. It signs in with production UTS and never sends a legacy
 * device-code token: an install that still holds one sees a one-tap reconnect, and a successful
 * UTS session removes it. A store that cannot be read is a retryable error, never a reason to
 * choose another account.
 */
export function ProductionEntry({ target }: { readonly target: UtsTarget }): JSX.Element {
  const [entry, setEntry] = useState<Entry>({ kind: 'checking' });

  const evaluate = useCallback(
    async (active: { current: boolean }): Promise<void> => {
      const hasUtsSession = await readSession(target.environment).then(
        (session): boolean | 'unreadable' => session !== undefined,
        (): 'unreadable' => 'unreadable'
      );
      if (hasUtsSession === 'unreadable') {
        if (active.current) {
          setEntry({ kind: 'unreadable' });
        }
        return;
      }
      /*
       * The legacy token is never read for a decision about the account; only its presence
       * changes the reconnect copy. It is detected independently of a UTS record: a grant may be
       * stored while an earlier account's credential is still on disk. An unreadable key is
       * treated as absent for the copy, never as permission to mount.
       */
      const legacyAuth = await loadStoredAuth(storage).catch(() => null);
      if (active.current) {
        setEntry({ kind: 'next', legacyDetected: legacyAuth !== null && legacyAuth !== undefined });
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

  return <UtsApp legacyDetected={entry.legacyDetected} target={target} />;
}
