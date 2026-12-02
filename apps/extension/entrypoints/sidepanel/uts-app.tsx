/* eslint-disable import/max-dependencies, max-lines, react/immutability -- one release panel composes its lifecycle, stores and signed-in surface; its ref mirrors each transition for async callbacks */
import { browser, storage } from '#imports';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import { utsCredential } from '@/src/shared/account-credential';
import {
  ACCOUNT_OWNER_KEY,
  claimGrant,
  clearCleanupMarker,
  clearLegacyRetirementMarker,
  legacyOwnership,
  markCleanup,
  markLegacyRetirementPending,
  readLegacyRetirementPending,
  readOwner,
  readPendingCleanup,
} from '@/src/shared/account-lifecycle';
import type { AccountGrant, AccountState, CleanupReason } from '@/src/shared/account-lifecycle';
import { isolateAccountStorage } from '@/src/shared/account-storage';
import { clearStoredAuth, loadStoredAuth } from '@/src/shared/auth';
import type { StoredAuth } from '@/src/shared/auth';
import type { UtsAuthFailure } from '@/src/shared/uts-auth-wire';
import { sessionChanges } from '@/src/shared/uts-session-store';
import { checkUtsSession, signInUts, signOutUts } from '@/src/shared/uts-session';
import type { UtsSessionStatus } from '@/src/shared/uts-session';
import type { UtsTarget } from '@/src/shared/uts-target';
import { clearAccountScopedState } from './account-state';
import { Shell, ShellHeader } from './auth-shell';
import { SignedInView } from './auth-views';

type Operation = 'checking' | 'authorizing' | 'signingOut';
type ViewState = AccountState | { kind: Operation };

const failureTextByReason: Record<string, string> = {
  browser: 'Browser sign-in did not complete. Close the sign-in window and try again.',
  callback: 'Kilo could not verify the sign-in response.',
  denied: 'Access was denied.',
  expired: 'Your Kilo session ended. Sign in again.',
  issuer: 'Kilo sign-in is unavailable. Try again.',
  profile: 'Kilo could not confirm the account for this session.',
};
const failureText = {
  browser: 'Browser sign-in did not complete. Close the sign-in window and try again.',
  callback: 'Kilo could not verify the sign-in response.',
  denied: 'Access was denied.',
  expired: 'Your Kilo session ended. Sign in again.',
  issuer: 'Kilo sign-in is unavailable. Try again.',
  profile: 'Kilo could not confirm the account for this session.',
} satisfies Record<UtsAuthFailure, string>;
const buttonClassName =
  'h-9 rounded-md border border-border bg-surface-overlay px-3 type-label text-foreground-on-secondary transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background';
const TRANSIENT_RECHECK_MS = 30_000;

async function operate(
  kind: Operation,
  target: UtsTarget,
  signal: AbortSignal
): Promise<UtsSessionStatus> {
  try {
    switch (kind) {
      case 'checking': {
        return await checkUtsSession(target, signal);
      }
      case 'authorizing': {
        return await signInUts(target, browser.identity, signal);
      }
      case 'signingOut': {
        return await signOutUts(target);
      }
    }
  } catch {
    return { canSignOut: false, kind: 'unavailable' };
  }
}

const grantOf = (status: UtsSessionStatus): AccountGrant | null =>
  status.kind === 'signedIn'
    ? { grantId: status.grantId, subject: status.subject }
    : null;

function classifyOwnership({
  grant,
  legacyDetected,
  legacyToken,
  owner,
  subject,
}: {
  grant: AccountGrant;
  legacyDetected: boolean;
  legacyToken: string | undefined;
  owner: AccountGrant | null;
  subject: string;
}): 'different' | 'fresh' | 'same' | 'unknown' {
  if (owner !== null) {
    return owner.grantId === grant.grantId ? 'same' : 'different';
  }
  if (legacyToken === undefined) {
    return 'fresh';
  }
  if (!legacyDetected) {
    return 'unknown';
  }
  return legacyOwnership(legacyToken, subject);
}

const endedState = (status: UtsSessionStatus): AccountState => {
  switch (status.kind) {
    case 'signedOut': {
      return { kind: 'signedOut', ...(status.reason === undefined ? {} : { reason: status.reason }) };
    }
    case 'revocationPending': {
      return { kind: 'revocationPending' };
    }
    case 'signedIn': {
      return signedInState(status);
    }
    case 'unavailable': {
      return { canSignOut: status.canSignOut, kind: 'unavailable' };
    }
  }
};

const signedInGrantId = (state: ViewState): string =>
  state.kind === 'signedIn' ? state.grant.grantId : '';

const signedInState = (status: Extract<UtsSessionStatus, { kind: 'signedIn' }>): AccountState => ({
  email: status.email,
  grant: { grantId: status.grantId, subject: status.subject },
  kind: 'signedIn',
  recheckAt: status.recheckAt,
});

interface ActionButtonProps {
  children: string;
  onClick: () => void;
}

function ActionButton({ children, onClick }: ActionButtonProps): JSX.Element {
  return (
    <button className={buttonClassName} onClick={onClick} type="button">
      {children}
    </button>
  );
}

function signedOutDetail(
  reason: string | undefined,
  legacyDetected: boolean
): string | undefined {
  if (reason !== undefined) {
    return failureTextByReason[reason] ?? reason;
  }
  return legacyDetected
    ? 'Your old sign-in no longer works. Reconnect with your Kilo account.'
    : undefined;
}

function cleaningHeading(reason: CleanupReason): string {
  switch (reason) {
    case 'signout':
    case 'expired':
    case 'absent': {
      return 'Signing out of Kilo';
    }
    case 'legacy-different':
    case 'switch': {
      return 'Switching Kilo accounts';
    }
  }
}

interface Content {
  action?: JSX.Element;
  detail?: string | undefined;
  heading: string;
}

function phaseContent({
  state,
  legacyDetected,
  run,
  retryCleanup,
}: {
  state: ViewState;
  legacyDetected: boolean;
  run: (kind: Operation) => void;
  retryCleanup: () => void;
}): Content {
  const signOut = (): void => {
    run('signingOut');
  };
  switch (state.kind) {
    case 'checking': {
      return { heading: 'Checking session...' };
    }
    case 'authorizing': {
      return { detail: 'Continue in the browser sign-in window.', heading: 'Complete sign in' };
    }
    case 'signingOut': {
      return { heading: 'Signing out...' };
    }
    case 'cleaning': {
      return {
        action: <ActionButton onClick={retryCleanup}>Retry</ActionButton>,
        detail:
          "Kilo could not remove the previous account's data yet. Nothing is shown until it is removed.",
        heading: cleaningHeading(state.reason),
      };
    }
    case 'signedOut': {
      return {
        action: (
          <ActionButton
            onClick={() => {
              run('authorizing');
            }}
          >
            {legacyDetected ? 'Reconnect to Kilo' : 'Sign in'}
          </ActionButton>
        ),
        detail: signedOutDetail(state.reason, legacyDetected),
        heading: legacyDetected ? 'Reconnect to Kilo' : 'Sign in to Kilo',
      };
    }
    case 'revocationPending': {
      return {
        action: <ActionButton onClick={signOut}>Retry sign-out</ActionButton>,
        detail:
          'This extension is signed out locally. Retry to confirm that Kilo revoked the session.',
        heading: 'Sign-out not confirmed',
      };
    }
    case 'unavailable': {
      return {
        action: (
          <div className="flex gap-2">
            <ActionButton
              onClick={() => {
                run('checking');
              }}
            >
              Retry
            </ActionButton>
            {state.canSignOut && <ActionButton onClick={signOut}>Sign out</ActionButton>}
          </div>
        ),
        detail: 'Kilo could not confirm your session.',
        heading: 'Session check failed',
      };
    }
    case 'signedIn': {
      return { heading: 'Signed in to Kilo' };
    }
  }
}

export function UtsApp({
  target,
  legacyDetected = false,
}: {
  readonly target: UtsTarget;
  readonly legacyDetected?: boolean;
}): JSX.Element {
  const [state, setState] = useState<ViewState>({ kind: 'checking' });
  const queryClient = useQueryClient();
  const mounted = useRef(false);
  const operation = useRef<AbortController | null>(null);
  const stateRef = useRef<ViewState>(state);
  /* The mirror is written with the state, so an async callback or a click always sees the latest transition. */
  const update = useCallback((next: ViewState): void => {
    stateRef.current = next;
    setState(next);
  }, []);
  const legacyRef = useRef(legacyDetected);
  legacyRef.current = legacyDetected;

  const auth = useMemo((): StoredAuth | undefined => {
    if (state.kind !== 'signedIn') {
      return undefined;
    }
    return { token: `uts:${state.grant.grantId}`, userEmail: state.email };
  }, [state]);

  /* Removal is idempotent and survives a storage outage through its own marker. */
  const retireLegacy = useCallback(async (): Promise<void> => {
    try {
      await clearStoredAuth(storage);
      await clearLegacyRetirementMarker(storage);
    } catch {
      await Promise.resolve(markLegacyRetirementPending(storage)).catch(() => {});
    }
  }, []);

  /**
   * The cleanup barrier: nothing is mounted for the next state until the previous account's
   * stores are gone, and the marker written first makes a failed attempt or a restart resume here.
   */
  const runCleanup = useCallback(
    async (
      reason: CleanupReason,
      forGrant: string,
      next: AccountState | null
    ): Promise<boolean> => {
      update({ kind: 'cleaning', reason, retry: next });
      await Promise.resolve(markCleanup(storage, forGrant));
      try {
        await clearAccountScopedState(queryClient);
        await clearCleanupMarker(storage);
        await Promise.resolve(storage.removeItem(ACCOUNT_OWNER_KEY));
      } catch {
        // The cleaning state stays; Retry resumes it and no next state may mount.
        return false;
      }
      if (reason === 'signout') {
        const revoked = await signOutUts(target).catch(
          () => ({ kind: 'revocationPending' }) as const
        );
        update(revoked.kind === 'signedOut' ? revoked : { kind: 'revocationPending' });
        return true;
      }
      update(next ?? { kind: 'signedOut' });
      return true;
    },
    [queryClient, target, update]
  );

  const retryCleanup = useCallback((): void => {
    const { current } = stateRef;
    if (current.kind !== 'cleaning') {
      return;
    }
    const next = current.retry;
    void (async () => {
      const owner = await readOwner(storage);
      const forGrant = owner?.grantId ?? '';
      await runCleanup(current.reason, forGrant, next);
    })();
  }, [runCleanup]);

  /* One transition from a confirmed status; every branch either keeps a grant or runs the barrier. */
  const commit = useCallback(
    async (status: UtsSessionStatus): Promise<void> => {
      const previous = stateRef.current;
      const pending = await readPendingCleanup(storage).catch(() => null);

      if (status.kind === 'signedIn') {
        const grant = grantOf(status);
        if (grant === null) {
          return;
        }
        const sameAsPanel =
          previous.kind === 'signedIn' &&
          grant !== null &&
          previous.grant.grantId === grant.grantId;
        const mustResumeCleanup = pending !== null && !sameAsPanel;
        if (mustResumeCleanup) {
          const cleaned = await runCleanup('switch', pending, signedInState(status));
          if (!cleaned) {
            return;
          }
          await claimGrant(storage, grant);
          if (await readLegacyRetirementPending(storage)) {
            await retireLegacy();
          }
          return;
        }
        if (sameAsPanel) {
          if (await readLegacyRetirementPending(storage)) {
            await retireLegacy();
          }
          update(signedInState(status));
          return;
        }
        const owner = await readOwner(storage).catch(() => null);
        const legacyAuth = await loadStoredAuth(storage).catch(() => null);
        const ownership = classifyOwnership({
          grant,
          legacyDetected: legacyRef.current,
          legacyToken: legacyAuth?.token,
          owner,
          subject: status.subject,
        });
        if (ownership === 'different' || ownership === 'same') {
          if (ownership === 'different') {
            const cleaned = await runCleanup('switch', owner?.grantId ?? '', null);
            if (!cleaned) {
              return;
            }
            await claimGrant(storage, grant);
            update(signedInState(status));
            return;
          }
          await claimGrant(storage, grant);
        } else if (ownership === 'unknown' && legacyRef.current) {
          // The returning account cannot be identified without sending its credential, so its
          // data stays under a key no signed-in surface reads.
          update({ kind: 'cleaning', reason: 'switch', retry: signedInState(status) });
          await Promise.resolve(markCleanup(storage, ''));
          try {
            await isolateAccountStorage(storage, status.subject);
            await clearCleanupMarker(storage);
          } catch {
            return;
          }
          await claimGrant(storage, grant);
          update(signedInState(status));
          return;
        } else {
          await claimGrant(storage, grant);
        }
        await retireLegacy();
        update(signedInState(status));
        return;
      }

      if (status.kind === 'unavailable') {
        if (previous.kind === 'signedIn') {
          // A transient failure keeps the working panel.
          return;
        }
        update({ canSignOut: status.canSignOut, kind: 'unavailable' });
        return;
      }

      const storedOwner = await readOwner(storage).catch(() => null);
      const hadGrant = previous.kind === 'signedIn' || storedOwner !== null;
      const reason: CleanupReason =
        status.kind === 'signedOut' && status.reason === 'expired' ? 'expired' : 'absent';
      if (hadGrant) {
        await runCleanup(reason, storedOwner?.grantId ?? '', endedState(status));
        return;
      }
      update(status as AccountState);
    },
    [retireLegacy, runCleanup, update]
  );

  const run = useCallback(
    (kind: Operation) => {
      if (!mounted.current || operation.current !== null) {
        return;
      }
      const capture = new AbortController();
      operation.current = capture;
      update({ kind });
      void (async () => {
        try {
          if (kind === 'signingOut') {
            // The barrier comes first: revocation only after the previous account's stores are gone.
            await runCleanup('signout', signedInGrantId(stateRef.current), null);
            if (stateRef.current.kind === 'cleaning') {
              return;
            }
            const revoked = await signOutUts(target).catch(
              () => ({ kind: 'revocationPending' }) as const
            );
            update(revoked.kind === 'signedOut' ? revoked : { kind: 'revocationPending' });
            return;
          }
          const status = await operate(kind, target, capture.signal);
          if (operation.current !== capture || capture.signal.aborted) {
            return;
          }
          operation.current = null;
          await commit(status);
        } catch {
          // A failed transition releases the latch in `finally`; the panel keeps its state.
        } finally {
          if (operation.current === capture) {
            operation.current = null;
          }
        }
      })();
    },
    [commit, runCleanup, target, update]
  );

  /* A background recheck never unmounts a working panel; a rejection still releases the latch. */
  const revalidate = useCallback(() => {
    if (!mounted.current || operation.current !== null) {
      return;
    }
    const capture = new AbortController();
    operation.current = capture;
    void (async () => {
      const status: UtsSessionStatus = await checkUtsSession(target, capture.signal).catch(
        (): UtsSessionStatus => ({ canSignOut: true, kind: 'unavailable' })
      );
      try {
        // The latch is released even when the check itself rejects.
      } finally {
        if (operation.current === capture) {
          operation.current = null;
        }
      }
      if (!mounted.current || capture.signal.aborted) {
        return;
      }
      await commit(status);
      if (stateRef.current.kind === 'unavailable') {
        setTimeout(() => {
          revalidate();
        }, TRANSIENT_RECHECK_MS);
      }
    })();
  }, [commit, target]);

  useEffect(() => {
    mounted.current = true;
    const changes = sessionChanges(target.environment);
    const onChange = (): void => {
      if (stateRef.current.kind === 'signedIn' || stateRef.current.kind === 'cleaning') {
        revalidate();
      } else {
        run('checking');
      }
    };
    changes.addEventListener('message', onChange);
    run('checking');
    return () => {
      mounted.current = false;
      operation.current?.abort();
      operation.current = null;
      changes.removeEventListener('message', onChange);
    };
  }, [revalidate, run, target.environment]);

  useEffect(() => {
    if (state.kind !== 'signedIn') {
      return;
    }
    const timer = setTimeout(
      () => {
        revalidate();
      },
      Math.max(0, state.recheckAt - Date.now())
    );
    return () => {
      clearTimeout(timer);
    };
  }, [state, revalidate]);

  if (state.kind === 'signedIn' && auth !== undefined) {
    return (
      <SignedInView
        auth={auth}
        credential={utsCredential(target, state.grant)}
        key={state.grant.grantId}
        onSignOut={() => {
          run('signingOut');
        }}
      />
    );
  }

  const { action, detail, heading } = phaseContent({ legacyDetected, retryCleanup, run, state });
  return (
    <Shell>
      <ShellHeader />
      <div className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-4 px-4 py-6">
        <h1 className="type-heading text-foreground">{heading}</h1>
        {detail === undefined ? null : (
          <p className="type-body break-words text-foreground">{detail}</p>
        )}
        {action}
      </div>
    </Shell>
  );
}
