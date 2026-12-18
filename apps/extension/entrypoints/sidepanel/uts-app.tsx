/* eslint-disable import/max-dependencies, max-lines, react/immutability -- one release panel composes its lifecycle, stores and signed-in surface; its ref mirrors each transition for async callbacks */
import { browser, storage } from '#imports';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import { utsCredential } from '@/src/shared/account-credential';
import type { SignedInAccount } from '@/src/shared/account-credential';
import {
  ACCOUNT_OWNER_KEY,
  ACCOUNT_STORES_LOCK,
  claimGrant,
  clearCleanupMarker,
  markCleanup,
  readOwner,
  readPendingCleanup,
} from '@/src/shared/account-lifecycle';
import type {
  AccountGrant,
  AccountState,
  CleanupIntent,
  CleanupReason,
} from '@/src/shared/account-lifecycle';
import { setAccountScope } from '@/src/shared/account-scope';
import {
  LEGACY_ACCOUNT_FENCE_KEY,
  migrateAccountStorage,
  quarantineAccountStorage,
} from '@/src/shared/account-storage';
import { resetAnalyticsUser } from '@/src/shared/analytics';
import { retireUtsOrgSessions, revokeRetiredUtsOrgSessions } from '@/src/shared/uts-org-session';
import {
  isStoredSessionCorrupt,
  readSession,
  sessionChanges,
  utsSessionStore,
  writeSession,
} from '@/src/shared/uts-session-store';
import { checkUtsSession, signInUts, signOutUts } from '@/src/shared/uts-session';
import type { UtsSessionStatus } from '@/src/shared/uts-session';
import type { UtsTarget } from '@/src/shared/uts-target';
import { clearAccountScopedState } from './account-state';
import { Shell, ShellHeader, SignedOutHeaderActions } from './auth-shell';
import { SignedInView } from './auth-views';
import { useAnalyticsIdentity } from './use-analytics-identity';
import type { SignInSource } from './use-analytics-identity';

type Operation = 'authorizing' | 'checking';
type ViewState = AccountState | { kind: Operation } | { kind: 'signingOut' };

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

/* Sign-out is not an `operate` step: it runs through the barrier, never this request path. */
async function operate(
  kind: 'authorizing' | 'checking',
  target: UtsTarget,
  signal: AbortSignal
): Promise<UtsSessionStatus> {
  try {
    return kind === 'checking'
      ? await checkUtsSession(target, signal)
      : await signInUts(target, browser.identity, signal);
  } catch {
    return { canSignOut: false, kind: 'unavailable' };
  }
}

const grantOf = (status: UtsSessionStatus): AccountGrant | null =>
  status.kind === 'signedIn' ? { grantId: status.grantId, subject: status.subject } : null;

const endedState = (status: UtsSessionStatus): AccountState => {
  switch (status.kind) {
    case 'signedOut': {
      return {
        kind: 'signedOut',
        ...(status.reason === undefined ? {} : { reason: status.reason }),
      };
    }
    case 'revocationPending': {
      return { grant: status.grantId ?? null, kind: 'revocationPending' };
    }
    case 'signedIn': {
      return signedInState(status);
    }
    case 'unavailable': {
      return {
        action: 'check',
        canSignOut: status.canSignOut,
        grant: null,
        kind: 'unavailable',
        ...(status.storage === undefined ? {} : { reset: true }),
      };
    }
  }
};

type OwnerRead =
  | { readonly kind: 'grant'; readonly owner: AccountGrant | null }
  | { readonly kind: 'unreadable' };

/* A successful read of `null` is the only proof that no transition is pending. */
const readPendingIntent = async (): Promise<CleanupIntent | null | 'unreadable'> => {
  try {
    return await readPendingCleanup(storage);
  } catch {
    return 'unreadable';
  }
};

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

function signedOutDetail(reason: string | undefined): string | undefined {
  return reason === undefined ? undefined : failureText(reason);
}

function cleaningHeading(reason: CleanupReason): string {
  switch (reason) {
    case 'signout':
    case 'expired':
    case 'absent': {
      return 'Signing out of Kilo';
    }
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
  reset,
  resume,
  retryCleanup,
  retrySignOut,
  run,
  signOut,
  state,
}: {
  state: ViewState;
  reset: () => void;
  resume: () => void;
  retryCleanup: () => void;
  retrySignOut: (grantId: string | null) => void;
  run: (kind: Operation) => void;
  signOut: (grant: AccountGrant) => void;
}): Content {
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
            Sign in
          </ActionButton>
        ),
        detail: signedOutDetail(state.reason),
        heading: 'Sign in to Kilo',
      };
    }
    case 'revocationPending': {
      return {
        action: (
          <ActionButton
            onClick={() => {
              retrySignOut(state.grant);
            }}
          >
            Retry sign-out
          </ActionButton>
        ),
        detail:
          'This extension is signed out locally. Retry to confirm that Kilo revoked the session.',
        heading: 'Sign-out not confirmed',
      };
    }
    case 'unavailable': {
      const { grant } = state;
      return {
        action: (
          <div className="flex gap-2">
            <ActionButton
              onClick={() => {
                if (state.action === 'resume') {
                  resume();
                } else {
                  run('checking');
                }
              }}
            >
              Retry
            </ActionButton>
            {state.canSignOut && grant !== null && (
              <ActionButton
                onClick={() => {
                  signOut(grant);
                }}
              >
                Sign out
              </ActionButton>
            )}
            {state.reset === true && <ActionButton onClick={reset}>Reset</ActionButton>}
          </div>
        ),
        detail:
          state.reset === true
            ? 'Kilo could not read the saved sign-in. Retry, or reset the saved sign-in data.'
            : 'Kilo could not confirm your session.',
        heading: 'Session check failed',
      };
    }
    case 'signedIn': {
      return { heading: 'Signed in to Kilo' };
    }
  }
}

export function UtsApp({ target }: { readonly target: UtsTarget }): JSX.Element {
  const [state, setState] = useState<ViewState>({ kind: 'checking' });
  const queryClient = useQueryClient();
  const mounted = useRef(false);
  const operation = useRef<AbortController | null>(null);
  const pendingOrgRevocations = useRef(new Set<string>());
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stateRef = useRef<ViewState>(state);
  /* The mirror is written with the state, so an async callback or a click always sees the latest transition. */
  const update = useCallback((next: ViewState): void => {
    stateRef.current = next;
    setState(next);
  }, []);

  const auth = useMemo((): SignedInAccount | undefined => {
    if (state.kind !== 'signedIn') {
      return undefined;
    }
    return { email: state.email, identity: `uts:${state.grant.grantId}` };
  }, [state]);

  /* Analytics follows the confirmed transitions, never a pending view state. */
  const signInSource = useRef<SignInSource>('stored_session');
  useAnalyticsIdentity({
    email: state.kind === 'signedIn' ? state.email : undefined,
    signInSource,
    status: state.kind,
    storageArea: storage,
  });

  /*
   * One cross-document lock covers cleanup, the owner marker and admission: two panels can never
   * sweep each other's stores or claim the same unkeyed data twice.
   */
  const flushOrgRevocations = useCallback((): void => {
    if (pendingOrgRevocations.current.size === 0) {
      return;
    }
    const subjects = [...pendingOrgRevocations.current];
    pendingOrgRevocations.current.clear();
    for (const subject of subjects) {
      void (async () => {
        try {
          await revokeRetiredUtsOrgSessions(target, subject);
        } catch {
          /* Best effort: a failure stays in its durable retiring record for the next attempt. */
        }
      })();
    }
  }, [target]);

  const withStoresLock = useCallback(
    async <Value,>(work: () => Promise<Value>): Promise<Value> => {
      try {
        return await navigator.locks.request(ACCOUNT_STORES_LOCK, work);
      } finally {
        /* Remote revocations start only after the cross-document lock is released. */
        flushOrgRevocations();
      }
    },
    [flushOrgRevocations]
  );

  /**
   * The barrier. Its caller holds the stores lock. It re-reads the durable intent and the owner
   * inside that boundary, removes only the account named by the intent, and leaves the marker in
   * place until the transition is finished — including a revocation that has not yet made the
   * stored grant non-active.
   */
  const runBarrier = useCallback(
    async (intent: CleanupIntent, next: AccountState | null): Promise<boolean> => {
      const stored = await readPendingIntent();
      if (stored === 'unreadable') {
        update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
        return false;
      }
      const active = stored ?? intent;
      update({ intent: active, kind: 'cleaning', retry: next });
      setAccountScope(null);
      try {
        await markCleanup(storage, active);
        const owner = await readOwner(storage);
        if (active.grant !== null && owner !== null && owner.grantId !== active.grant) {
          /* Another transition replaced this account; its stores are not ours to touch. */
          await clearCleanupMarker(storage);
          update({ kind: 'signedOut' });
          return true;
        }
        await clearAccountScopedState(queryClient, active.subject ?? null);
        /* Move every organization grant out of its active slot before any remote revocation. */
        await retireUtsOrgSessions(target, active.subject ?? null);
        await Promise.resolve(storage.removeItem(ACCOUNT_OWNER_KEY));
      } catch {
        /* The cleaning state stays; Retry resumes the same intent and nothing may mount. */
        return false;
      }
      /* Remote organization retirement is best effort: a failed revoke never blocks local sign-out. */
      if (active.reason === 'signout') {
        const revoked = await signOutUts(target, active.grant).catch(() => null);
        if (revoked === null) {
          /* The local grant was not retired: keep the marker so a restart resumes this sign-out. */
          update({ grant: active.grant, kind: 'revocationPending' });
          return true;
        }
        try {
          await clearCleanupMarker(storage);
        } catch {
          return false;
        }
        /* Remote organization retirement starts once the stores lock is released. */
        const signoutSubject = active.subject ?? null;
        if (signoutSubject !== null) {
          pendingOrgRevocations.current.add(signoutSubject);
        }
        update(
          revoked.kind === 'signedOut'
            ? revoked
            : { grant: active.grant, kind: 'revocationPending' }
        );
        return true;
      }
      try {
        await clearCleanupMarker(storage);
        if (next?.kind === 'signedIn') {
          await claimGrant(storage, next.grant);
        }
      } catch {
        return false;
      }
      /* Remote organization retirement starts once the stores lock is released. */
      const subject = active.subject ?? null;
      if (subject !== null) {
        pendingOrgRevocations.current.add(subject);
      }
      if (next?.kind === 'signedIn') {
        setAccountScope(next.grant.subject);
      }
      update(next ?? { kind: 'signedOut' });
      return true;
    },
    [queryClient, target, update]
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
        await withStoresLock(() => runBarrier(current.intent, current.retry));
      } finally {
        if (operation.current === capture) {
          operation.current = null;
        }
      }
    })();
  }, [runBarrier, withStoresLock]);

  /*
   * A previous sign-out is retried only against its own grant. A durable intent is resumed;
   * otherwise this is a remote revocation only, never an unfenced local cleanup.
   */
  const retrySignOut = useCallback(
    (grantId: string | null): void => {
      if (!mounted.current || operation.current !== null) {
        return;
      }
      const capture = new AbortController();
      operation.current = capture;
      void (async () => {
        try {
          await withStoresLock(async () => {
            const pending = await readPendingIntent();
            if (pending === 'unreadable') {
              update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
              return;
            }
            if (pending !== null) {
              await runBarrier(pending, null);
              return;
            }
            /* `null` still retries a stored revoking record; it never touches an active grant. */
            const revoked = await signOutUts(target, grantId).catch(() => null);
            setAccountScope(null);
            if (revoked !== null && revoked.kind === 'signedOut') {
              update({ kind: 'signedOut' });
              return;
            }
            update({ grant: grantId, kind: 'revocationPending' });
          });
        } finally {
          if (operation.current === capture) {
            operation.current = null;
          }
        }
      })();
    },
    [runBarrier, target, update, withStoresLock]
  );

  /* One transition from a confirmed status; every branch either keeps a grant or runs the barrier. */
  const commit = useCallback(
    async (status: UtsSessionStatus): Promise<void> => {
      if (status.kind === 'signedOut' && status.reason === 'expired') {
        signInSource.current = 'stored_session';
        void resetAnalyticsUser({ reason: 'expired' });
      }
      const previous = stateRef.current;
      const previousGrant = previous.kind === 'signedIn' ? previous.grant : null;

      if (status.kind === 'signedIn') {
        if (previous.kind === 'authorizing') {
          signInSource.current = 'uts';
        }
        const grant = grantOf(status);
        if (grant === null) {
          return;
        }
        await withStoresLock(async () => {
          /* The identity is re-read at the boundary: a result for a replaced grant is dropped. */
          const stored = await readSession(target.environment).catch(() => 'unreadable' as const);
          if (stored === 'unreadable') {
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return;
          }
          if (stored?.kind !== 'active' || stored.account.grantId !== grant.grantId) {
            return;
          }
          const pending = await readPendingIntent();
          if (pending === 'unreadable') {
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return;
          }
          const sameAsPanel = previousGrant?.grantId === grant.grantId;
          if (sameAsPanel) {
            if (pending !== null) {
              await runBarrier(pending, signedInState(status));
              return;
            }
            setAccountScope(grant.subject);
            update(signedInState(status));
            return;
          }
          if (pending !== null) {
            await runBarrier(
              {
                ...pending,
                grant: pending.grant ?? grant.grantId,
                subject: pending.subject ?? grant.subject,
              },
              signedInState(status)
            );
            return;
          }
          const ownerRead = await readOwner(storage).then(
            (owner): OwnerRead => ({ kind: 'grant', owner }),
            (): OwnerRead => ({ kind: 'unreadable' })
          );
          if (ownerRead.kind === 'unreadable') {
            /* An unreadable owner may not mount a panel: nothing proves whose stores these are. */
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return;
          }
          const { owner } = ownerRead;
          if (owner !== null && owner.grantId !== grant.grantId) {
            /* A different account's stores: remove them before this grant's panel may mount. */
            await runBarrier(
              {
                grant: owner.grantId,
                reason: 'switch',
                subject: owner.subject,
              },
              signedInState(status)
            );
            return;
          }
          const legacyFence = await storage
            .getItem<boolean>(LEGACY_ACCOUNT_FENCE_KEY)
            .catch(() => 'unreadable' as const);
          if (legacyFence === 'unreadable') {
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return;
          }
          try {
            if (legacyFence === true) {
              /*
               * The device-code account is unnamed. Data a marker already assigns to this
               * subject stays; everything unowned moves to a quarantine prefix, never deleted.
               */
              await (owner !== null && owner.subject === grant.subject
                ? migrateAccountStorage(storage, grant.subject)
                : quarantineAccountStorage(storage, grant.subject));
              await storage.removeItem(LEGACY_ACCOUNT_FENCE_KEY);
            } else {
              await migrateAccountStorage(storage, grant.subject);
            }
            await claimGrant(storage, grant);
          } catch {
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return;
          }
          setAccountScope(grant.subject);
          update(signedInState(status));
        });
        return;
      }

      if (status.kind === 'unavailable') {
        if (previous.kind === 'signedIn' && status.storage === undefined) {
          /* A transient failure keeps the working panel. */
          return;
        }
        if (status.storage !== undefined) {
          /* A rejected or malformed credential store: Retry re-reads it, Reset clears it. */
          update({
            action: 'check',
            canSignOut: false,
            grant: null,
            kind: 'unavailable',
            reset: true,
          });
          return;
        }
        await withStoresLock(async () => {
          const stored = await readSession(target.environment).catch(() => null);
          const grant = stored?.kind === 'active' ? stored.account : null;
          update({
            action: 'check',
            canSignOut: status.canSignOut && grant !== null,
            grant,
            kind: 'unavailable',
          });
        });
        return;
      }

      if (status.kind === 'revocationPending') {
        update({ grant: status.grantId ?? null, kind: 'revocationPending' });
        return;
      }

      await withStoresLock(async () => {
        const stored = await readSession(target.environment).catch(() => 'unreadable' as const);
        if (stored === 'unreadable') {
          update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
          return;
        }
        /* A delayed end result for a grant another window already replaced is dropped. */
        if (stored?.kind === 'active' && stored.account.grantId !== previousGrant?.grantId) {
          return;
        }
        const ownerRead = await readOwner(storage).then(
          (owner): OwnerRead => ({ kind: 'grant', owner }),
          (): OwnerRead => ({ kind: 'unreadable' })
        );
        if (ownerRead.kind === 'unreadable') {
          update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
          return;
        }
        const { owner: storedOwner } = ownerRead;
        const hadGrant = previousGrant !== null || storedOwner !== null;
        const reason: CleanupReason =
          status.kind === 'signedOut' && status.reason === 'expired' ? 'expired' : 'absent';
        if (hadGrant) {
          await runBarrier(
            {
              grant: storedOwner?.grantId ?? previousGrant?.grantId ?? null,
              reason,
              subject: previousGrant?.subject ?? storedOwner?.subject ?? null,
            },
            endedState(status)
          );
          return;
        }
        update(status as AccountState);
      });
    },
    [runBarrier, target, update, withStoresLock]
  );

  const run = useCallback(
    (kind: Operation) => {
      if (!mounted.current || operation.current !== null) {
        return;
      }
      signInSource.current = kind === 'authorizing' ? 'uts' : 'stored_session';
      const capture = new AbortController();
      operation.current = capture;
      update({ kind });
      void (async () => {
        try {
          const status = await operate(kind, target, capture.signal);
          if (operation.current !== capture || capture.signal.aborted) {
            return;
          }
          await commit(status);
        } catch {
          /* A failed transition releases the latch in `finally`; the panel offers Retry. */
          if (operation.current === capture && !capture.signal.aborted) {
            update({ action: 'check', canSignOut: false, grant: null, kind: 'unavailable' });
          }
        } finally {
          if (operation.current === capture) {
            operation.current = null;
          }
        }
      })();
    },
    [commit, target, update]
  );

  /* Resume a durable transition before any panel may mount; only a successful read ends it. */
  const resume = useCallback((): void => {
    if (!mounted.current || operation.current !== null) {
      return;
    }
    const capture = new AbortController();
    operation.current = capture;
    void (async () => {
      let proceed = false;
      let switchCleanup = false;
      try {
        await withStoresLock(async () => {
          const pending = await readPendingIntent();
          if (pending === 'unreadable') {
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return;
          }
          if (pending !== null) {
            switchCleanup = pending.reason === 'switch';
            if (!(await runBarrier(pending, null))) {
              return;
            }
          }
          const remaining = await readPendingIntent();
          if (remaining !== null) {
            if (remaining === 'unreadable') {
              update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            }
            return;
          }
          proceed = true;
        });
      } catch {
        /* The cleanup marker or the stores lock failed: Retry re-runs the same resume. */
        update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
      } finally {
        if (operation.current === capture) {
          operation.current = null;
        }
      }
      if (proceed) {
        /* A switch cleanup resumes its active grant; every other replay still checks. */
        const stored = switchCleanup
          ? await readSession(target.environment).catch(() => null)
          : undefined;
        if (!switchCleanup || stored?.kind === 'active') {
          run('checking');
        }
      }
    })();
  }, [run, runBarrier, target.environment, update, withStoresLock]);

  /* Sign-out names the exact grant: an unidentified grant gets no action at all. */
  const signOut = useCallback(
    (grant: AccountGrant): void => {
      if (!mounted.current || operation.current !== null) {
        return;
      }
      const capture = new AbortController();
      operation.current = capture;
      signInSource.current = 'stored_session';
      void resetAnalyticsUser({ reason: 'explicit' });
      update({ kind: 'signingOut' });
      void (async () => {
        try {
          await withStoresLock(() =>
            runBarrier({ grant: grant.grantId, reason: 'signout', subject: grant.subject }, null)
          );
        } finally {
          if (operation.current === capture) {
            operation.current = null;
          }
        }
      })();
    },
    [runBarrier, update, withStoresLock]
  );

  /* A credential store this build cannot read is cleared here, then checked again. */
  const reset = useCallback((): void => {
    if (!mounted.current || operation.current !== null) {
      return;
    }
    const capture = new AbortController();
    operation.current = capture;
    update({ kind: 'checking' });
    void (async () => {
      try {
        await navigator.locks.request(utsSessionStore(target.environment), async () => {
          /*
           * The failed check may have raced a sign-in that stored a healthy record since, so the
           * record is re-read inside the lock: only corrupt data is deleted, and a failed read
           * deletes nothing at all.
           */
          if (await isStoredSessionCorrupt(target.environment)) {
            await writeSession(target.environment);
          }
        });
      } catch {
        /* A store that refuses the reset stays recoverable: the check reports it again. */
      } finally {
        if (operation.current === capture) {
          operation.current = null;
        }
      }
      run('checking');
    })();
  }, [run, target.environment, update]);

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
      try {
        await commit(status);
      } catch {
        /* A failed transition keeps the working panel; the next check retries. */
        return;
      }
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
        resume();
      }
    };
    changes.addEventListener('message', onChange);
    resume();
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
  }, [resume, revalidate, target.environment]);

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
        grant={state.grant}
        key={state.grant.grantId}
        target={target}
        onSignOut={() => {
          signOut(state.grant);
        }}
      />
    );
  }

  const { action, detail, heading } = phaseContent({
    reset,
    resume,
    retryCleanup,
    retrySignOut,
    run,
    signOut,
    state,
  });
  return (
    <Shell>
      <ShellHeader>
        <SignedOutHeaderActions />
      </ShellHeader>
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
