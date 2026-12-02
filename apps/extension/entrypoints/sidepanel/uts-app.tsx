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
import type {
  AccountGrant,
  AccountState,
  CleanupIntent,
  CleanupReason,
} from '@/src/shared/account-lifecycle';
import { isolateAccountStorage } from '@/src/shared/account-storage';
import { clearStoredAuth, loadStoredAuth } from '@/src/shared/auth';
import type { StoredAuth } from '@/src/shared/auth';
import { sessionChanges } from '@/src/shared/uts-session-store';
import { checkUtsSession, signInUts, signOutUts } from '@/src/shared/uts-session';
import type { UtsSessionStatus } from '@/src/shared/uts-session';
import type { UtsTarget } from '@/src/shared/uts-target';
import { clearAccountScopedState } from './account-state';
import { Shell, ShellHeader } from './auth-shell';
import { SignedInView } from './auth-views';

type Operation = 'checking' | 'authorizing' | 'signingOut';
type ViewState = AccountState | { kind: Operation };

function failureText(reason: string): string {
  switch (reason) {
    case 'browser': {
      return 'Browser sign-in did not complete. Close the sign-in window and try again.';
    }
    case 'callback': {
      return 'Kilo could not verify the sign-in response.';
    }
    case 'denied': {
      return 'Access was denied.';
    }
    case 'expired': {
      return 'Your Kilo session ended. Sign in again.';
    }
    case 'issuer': {
      return 'Kilo sign-in is unavailable. Try again.';
    }
    case 'profile': {
      return 'Kilo could not confirm the account for this session.';
    }
    default: {
      return reason;
    }
  }
}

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
  status.kind === 'signedIn' ? { grantId: status.grantId, subject: status.subject } : null;

function classifyOwnership({
  grant,
  legacyToken,
  owner,
}: {
  grant: AccountGrant;
  legacyToken: string | undefined;
  owner: AccountGrant | null;
}): 'different' | 'fresh' | 'same' | 'unknown' {
  if (owner !== null) {
    return owner.grantId === grant.grantId ? 'same' : 'different';
  }
  if (legacyToken === undefined) {
    return 'fresh';
  }
  return legacyOwnership(legacyToken, grant.subject);
}

const endedState = (status: UtsSessionStatus): AccountState => {
  switch (status.kind) {
    case 'signedOut': {
      return {
        kind: 'signedOut',
        ...(status.reason === undefined ? {} : { reason: status.reason }),
      };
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

type OwnerRead =
  | { readonly kind: 'grant'; readonly owner: AccountGrant | null }
  | { readonly kind: 'unreadable' };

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

function signedOutDetail(reason: string | undefined, legacyDetected: boolean): string | undefined {
  if (reason !== undefined) {
    return failureText(reason);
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
        heading: cleaningHeading(state.intent.reason),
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
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stateRef = useRef<ViewState>(state);
  /* The mirror is written with the state, so an async callback or a click always sees the latest transition. */
  const update = useCallback((next: ViewState): void => {
    stateRef.current = next;
    setState(next);
  }, []);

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
   * The barrier. It persists its intent first, resumes that intent after a restart, touches only
   * the stores of the grant that started it, and clears the marker only once it has finished.
   */
  const runCleanup = useCallback(
    async (intent: CleanupIntent, next: AccountState | null): Promise<boolean> => {
      update({ intent, kind: 'cleaning', retry: next });
      try {
        await markCleanup(storage, intent);
        const owner = await readOwner(storage);
        if (
          intent.mode === 'clear' &&
          intent.grant !== null &&
          owner !== null &&
          owner.grantId !== intent.grant
        ) {
          /* Another window already replaced this account; its transition owns the stores now. */
          await clearCleanupMarker(storage);
          update({ kind: 'signedOut' });
          return true;
        }
        if (intent.mode === 'isolate') {
          await isolateAccountStorage(storage, intent.label ?? intent.grant ?? 'unknown');
          /* The credential is never isolated; once the data is safe it is retired. */
          await retireLegacy();
        } else {
          await clearAccountScopedState(queryClient);
        }
        await Promise.resolve(storage.removeItem(ACCOUNT_OWNER_KEY));
      } catch {
        /* The cleaning state stays; Retry resumes the same intent and nothing may mount. */
        return false;
      }
      if (intent.reason === 'signout') {
        const revoked = await signOutUts(target, intent.grant ?? undefined).catch(
          () => ({ kind: 'revocationPending' }) as const
        );
        await clearCleanupMarker(storage).catch(() => {});
        update(revoked.kind === 'signedOut' ? revoked : { kind: 'revocationPending' });
        return true;
      }
      await clearCleanupMarker(storage).catch(() => {});
      if (next?.kind === 'signedIn') {
        try {
          await claimGrant(storage, next.grant);
        } catch {
          return false;
        }
      }
      update(next ?? { kind: 'signedOut' });
      return true;
    },
    [queryClient, retireLegacy, target, update]
  );

  /* Retry is single-flight: the operation latch refuses a second attempt while one runs. */
  const retryCleanup = useCallback((): void => {
    const { current } = stateRef;
    if (current.kind !== 'cleaning' || operation.current !== null) {
      return;
    }
    const capture = new AbortController();
    operation.current = capture;
    void (async () => {
      try {
        await runCleanup(current.intent, current.retry);
      } finally {
        if (operation.current === capture) {
          operation.current = null;
        }
      }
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
          previous.kind === 'signedIn' && previous.grant.grantId === grant.grantId;
        const mustResumeCleanup = pending !== null && !sameAsPanel;
        if (mustResumeCleanup) {
          const cleaned = await runCleanup(
            { ...pending, grant: pending.grant ?? grant.grantId },
            signedInState(status)
          );
          if (!cleaned) {
            return;
          }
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
        const reads = await Promise.all([readOwner(storage), loadStoredAuth(storage)]).catch(
          () => null
        );
        if (reads === null) {
          /* Neither an unreadable owner nor an unreadable credential may mount a panel. */
          update({ canSignOut: true, kind: 'unavailable' });
          return;
        }
        const [owner, legacyAuth] = reads;
        const ownership = classifyOwnership({ grant, legacyToken: legacyAuth?.token, owner });
        if (ownership === 'different') {
          const cleaned = await runCleanup(
            { grant: owner?.grantId ?? null, mode: 'clear', reason: 'switch' },
            signedInState(status)
          );
          if (!cleaned) {
            return;
          }
          await retireLegacy();
          return;
        }
        if (ownership === 'unknown') {
          const isolated = await runCleanup(
            {
              grant: owner?.grantId ?? null,
              label: grant.subject,
              mode: 'isolate',
              reason: 'switch',
            },
            signedInState(status)
          );
          if (!isolated) {
            return;
          }
          return;
        }
        await claimGrant(storage, grant);
        await retireLegacy();
        update(signedInState(status));
        return;
      }

      if (status.kind === 'unavailable') {
        if (previous.kind === 'signedIn') {
          /* A transient failure keeps the working panel. */
          return;
        }
        update({ canSignOut: status.canSignOut, kind: 'unavailable' });
        return;
      }

      const ownerRead = await readOwner(storage).then(
        (owner): OwnerRead => ({ kind: 'grant', owner }),
        (): OwnerRead => ({ kind: 'unreadable' })
      );
      if (ownerRead.kind === 'unreadable') {
        update({ canSignOut: true, kind: 'unavailable' });
        return;
      }
      const storedOwner = ownerRead.owner;
      const hadGrant = previous.kind === 'signedIn' || storedOwner !== null;
      const reason: CleanupReason =
        status.kind === 'signedOut' && status.reason === 'expired' ? 'expired' : 'absent';
      if (hadGrant) {
        await runCleanup(
          { grant: storedOwner?.grantId ?? null, mode: 'clear', reason },
          endedState(status)
        );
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
      /* Read the grant before the operation view replaces it: a marker must name its grant. */
      const grant = signedInGrantId(stateRef.current);
      const capture = new AbortController();
      operation.current = capture;
      update({ kind });
      void (async () => {
        try {
          if (kind === 'signingOut') {
            /* The barrier comes first and revokes once: no store may outlive the grant it belongs to. */
            await runCleanup(
              { grant: grant === '' ? null : grant, mode: 'clear', reason: 'signout' },
              null
            );
            return;
          }
          const status = await operate(kind, target, capture.signal);
          if (operation.current !== capture || capture.signal.aborted) {
            return;
          }
          operation.current = null;
          await commit(status);
        } catch {
          /* A failed transition releases the latch in `finally`; the panel keeps its state. */
        } finally {
          if (operation.current === capture) {
            operation.current = null;
          }
        }
      })();
    },
    [commit, runCleanup, target, update]
  );

  /* A background recheck never unmounts a working panel; its result decides the next attempt. */
  const revalidateRef = useRef<() => void>(() => {});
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
        /* The latch is released even when the check itself rejects. */
      } finally {
        if (operation.current === capture) {
          operation.current = null;
        }
      }
      if (!mounted.current || capture.signal.aborted) {
        return;
      }
      await commit(status);
      if (status.kind === 'unavailable' && retryTimer.current === null) {
        /* Scheduled from the result, so a failure at the expiry timer still rechecks. */
        retryTimer.current = setTimeout(() => {
          retryTimer.current = null;
          revalidateRef.current();
        }, TRANSIENT_RECHECK_MS);
      }
    })();
  }, [commit, target]);
  revalidateRef.current = revalidate;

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
    void (async () => {
      /* A barrier a restart interrupted finishes before any panel mounts. */
      const pending = await readPendingCleanup(storage).catch(() => 'unreadable' as const);
      if (pending === 'unreadable') {
        await clearCleanupMarker(storage).catch(() => {});
      } else if (pending !== null && !(await runCleanup(pending, null))) {
        return;
      }
      run('checking');
    })();
    return () => {
      mounted.current = false;
      operation.current?.abort();
      operation.current = null;
      if (retryTimer.current !== null) {
        clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
      changes.removeEventListener('message', onChange);
    };
  }, [revalidate, run, runCleanup, target.environment]);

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
