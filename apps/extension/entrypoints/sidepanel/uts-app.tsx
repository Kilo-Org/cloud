/* eslint-disable import/max-dependencies, max-lines, react/immutability -- one release panel composes its lifecycle, stores and signed-in surface; its ref mirrors each transition for async callbacks */
import { browser, storage } from '#imports';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  ClipboardCheck,
  Layers,
  Loader2,
  ShieldCheck,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import { utsCredential } from '@/src/shared/account-credential';
import type { SignedInAccount } from '@/src/shared/account-credential';
import {
  ACCOUNT_MIGRATION_KEY,
  ACCOUNT_OWNER_KEY,
  ACCOUNT_STORES_LOCK,
  claimGrant,
  clearCleanupMarker,
  isMigrationComplete,
  markCleanup,
  markMigrationComplete,
  readOwner,
  readPendingCleanup,
} from '@/src/shared/account-lifecycle';
import type {
  AccountGrant,
  AccountState,
  CleanupIntent,
  CleanupReason,
} from '@/src/shared/account-lifecycle';
import {
  ACCOUNT_SCOPED_STORE_KEYS,
  AGENT_CONVERSATION_ITEM_STORE_KEY,
  AGENT_WORKFLOW_ITEM_STORE_KEY,
  setAccountScope,
} from '@/src/shared/account-scope';
import {
  LEGACY_ACCOUNT_FENCE_KEY,
  migrateAccountStorage,
  quarantineAccountStorage,
  RETIRED_AUTH_STORAGE_KEY,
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
import { clearAccountScopedMemory, clearAccountScopedState } from './account-state';
import { clearPerConversationAtoms } from './agent-chat-atoms';
import { Shell, ShellHeader, SignedOutHeaderActions } from './auth-shell';
import { SignedInView } from './auth-views';
import { useAnalyticsIdentity } from './use-analytics-identity';
import type { SignInSource } from './use-analytics-identity';

type Operation = 'authorizing' | 'checking';
type ConfirmedAccountState = Exclude<AccountState, { kind: 'cleaning' }>;
interface CleaningState {
  readonly failed: boolean;
  readonly intent: CleanupIntent;
  readonly kind: 'cleaning';
  readonly retry: ConfirmedAccountState | null;
}
type ViewState =
  | ConfirmedAccountState
  | CleaningState
  | { kind: Operation }
  | { kind: 'signingOut' };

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

const actionButtonBaseClassName =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-md border px-4 type-label transition outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-raised motion-reduce:transition-none';
const primaryButtonClassName = `${actionButtonBaseClassName} w-full border-transparent bg-brand-primary font-semibold text-brand-primary-foreground hover:bg-brand-primary-hover`;
const secondaryButtonClassName = `${actionButtonBaseClassName} border-border bg-surface-overlay text-foreground-on-secondary hover:bg-surface-hover`;
const TRANSIENT_RECHECK_MS = 30_000;
const SIGNED_OUT_DETAIL =
  'Inspect the active tab, run approval-gated workflows, and continue in Cloud Agent sessions.';
const SIGN_IN_EXPECTATION =
  'Sign-in opens a browser window and returns you to the side panel when complete.';
const ONBOARDING_CAPABILITIES = [
  { Icon: ShieldCheck, label: 'Inspect the active tab in safe read-only mode' },
  { Icon: ClipboardCheck, label: 'Run reusable site workflows with approval' },
  { Icon: Layers, label: 'Switch between browser chat and Cloud Agent sessions' },
] as const;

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

const endedState = (status: UtsSessionStatus): ConfirmedAccountState => {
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

type BarrierOutcome =
  | { readonly kind: 'settled' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'unreadable' }
  | {
      readonly cleaning: CleaningState;
      readonly intent: CleanupIntent;
      readonly kind: 'signout';
    };

/* A successful read of `null` is the only proof that no transition is pending. */
const readPendingIntent = async (): Promise<CleanupIntent | null | 'unreadable'> => {
  try {
    return await readPendingCleanup(storage);
  } catch {
    return 'unreadable';
  }
};

const sameCleanupIntent = (left: CleanupIntent, right: CleanupIntent): boolean =>
  left.grant === right.grant &&
  left.reason === right.reason &&
  (left.subject ?? null) === (right.subject ?? null);

/*
 * Same-document panels share one remote sign-out per grant. Other documents serialize inside
 * `signOutUts` on its Web Lock, which re-reads the stored session before sending `/revoke`.
 */
const signOutRevocations = new Map<string, Promise<UtsSessionStatus | null>>();
const signOutRevocationKey = (
  environment: UtsTarget['environment'],
  grantId: string | null
): string => `${environment}\n${grantId ?? 'unidentified'}`;

const isStoredValue = (value: unknown): boolean => value !== null && value !== undefined;

const UNKEYED_ITEM_PREFIXES = [
  AGENT_CONVERSATION_ITEM_STORE_KEY,
  AGENT_WORKFLOW_ITEM_STORE_KEY,
].map(key => `${key.slice('local:'.length)}::`);

const hasUnkeyedAccountStores = async (): Promise<boolean> => {
  const snapshot = await storage.snapshot('local');
  return (
    ACCOUNT_SCOPED_STORE_KEYS.some(key => isStoredValue(snapshot[key.slice('local:'.length)])) ||
    Object.entries(snapshot).some(
      ([name, value]) =>
        UNKEYED_ITEM_PREFIXES.some(prefix => name.startsWith(prefix)) && isStoredValue(value)
    )
  );
};

const signedInState = (
  status: Extract<UtsSessionStatus, { kind: 'signedIn' }>
): ConfirmedAccountState => ({
  email: status.email,
  grant: { grantId: status.grantId, subject: status.subject },
  kind: 'signedIn',
  recheckAt: status.recheckAt,
});

type PhaseTone = 'loading' | 'error' | 'resting';

interface ActionButtonProps {
  children: string;
  onClick: () => void;
  variant?: 'primary' | 'secondary';
}

function ActionButton({
  children,
  onClick,
  variant = 'secondary',
}: ActionButtonProps): JSX.Element {
  return (
    <button
      className={variant === 'primary' ? primaryButtonClassName : secondaryButtonClassName}
      onClick={onClick}
      type="button"
    >
      {children}
      {variant === 'primary' ? <ArrowRight aria-hidden="true" className="size-4 shrink-0" /> : null}
    </button>
  );
}

function PhaseIcon({ tone }: { readonly tone: PhaseTone }): JSX.Element | null {
  if (tone === 'loading') {
    return (
      <Loader2
        aria-hidden="true"
        className="size-5 shrink-0 animate-spin text-foreground-muted motion-reduce:animate-none"
      />
    );
  }
  if (tone === 'error') {
    return <AlertTriangle aria-hidden="true" className="size-5 shrink-0 text-status-red-300" />;
  }
  return null;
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
  onboarding?: boolean;
  tone: PhaseTone;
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
      return {
        detail: 'Verifying your saved Kilo session.',
        heading: 'Checking session...',
        tone: 'loading',
      };
    }
    case 'authorizing': {
      return {
        detail: 'Continue in the browser sign-in window.',
        heading: 'Complete sign in',
        tone: 'loading',
      };
    }
    case 'signingOut': {
      return {
        detail: 'Finishing sign-out on this device.',
        heading: 'Signing out...',
        tone: 'loading',
      };
    }
    case 'cleaning': {
      const heading = cleaningHeading(state.intent.reason);
      if (!state.failed) {
        return {
          detail:
            state.intent.reason === 'switch'
              ? "Removing the previous account's data before switching."
              : 'Finishing sign-out on this device.',
          heading,
          tone: 'loading',
        };
      }
      return {
        action: <ActionButton onClick={retryCleanup}>Retry</ActionButton>,
        detail:
          "Kilo could not remove the previous account's data yet. Nothing is shown until it is removed.",
        heading,
        tone: 'error',
      };
    }
    case 'signedOut': {
      const failure = signedOutDetail(state.reason);
      return {
        action: (
          <ActionButton
            onClick={() => {
              run('authorizing');
            }}
            variant="primary"
          >
            Sign in with Kilo
          </ActionButton>
        ),
        detail: failure ?? SIGNED_OUT_DETAIL,
        heading: 'Sign in to Kilo',
        onboarding: failure === undefined,
        tone: failure === undefined ? 'resting' : 'error',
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
        tone: 'error',
      };
    }
    case 'unavailable': {
      const { grant } = state;
      return {
        action: (
          <div className="flex flex-wrap gap-2">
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
        tone: 'error',
      };
    }
    case 'signedIn': {
      return { heading: 'Signed in to Kilo', tone: 'resting' };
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
  /*
   * Once this document has mounted a signed-in panel, every later admission must clear
   * account-scoped memory even if an intermediate transition replaced the view without a
   * cleanup barrier (unreadable storage, pending revocation, or a recheck).
   */
  const admittedAccountRef = useRef(false);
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
   * Runs the local side of a barrier. Callers hold the stores lock so the reads that led here
   * and the cleanup itself stay one boundary. A sign-out returns its intent; the remote
   * revocation runs only after the lock is released.
   */
  const runBarrierLocked = useCallback(
    async (intent: CleanupIntent, next: ConfirmedAccountState | null): Promise<BarrierOutcome> => {
      const stored = await readPendingIntent();
      if (stored === 'unreadable') {
        update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
        return { kind: 'unreadable' };
      }
      const active = stored ?? intent;
      const cleaning: CleaningState = {
        failed: false,
        intent: active,
        kind: 'cleaning',
        retry: next,
      };
      update(cleaning);
      setAccountScope(null);
      try {
        await markCleanup(storage, active);
        const owner = await readOwner(storage);
        if (active.grant !== null && owner !== null && owner.grantId !== active.grant) {
          /* Another transition replaced this account; its stores are not ours to touch. */
          await clearCleanupMarker(storage);
          update({ kind: 'signedOut' });
          return { kind: 'settled' };
        }
        await clearAccountScopedState(queryClient, active.subject ?? null);
        /* Move every organization grant out of its active slot before any remote revocation. */
        await retireUtsOrgSessions(target, active.subject ?? null);
        await Promise.resolve(storage.removeItem(ACCOUNT_OWNER_KEY));
        await Promise.resolve(storage.removeItem(ACCOUNT_MIGRATION_KEY));
      } catch {
        /* The failed cleaning state stays; Retry resumes the same intent and nothing may mount. */
        update({ ...cleaning, failed: true });
        return { kind: 'failed' };
      }
      /* Remote organization retirement is best effort: a failed revoke never blocks local sign-out. */
      if (active.reason === 'signout') {
        return { cleaning, intent: active, kind: 'signout' };
      }
      try {
        await clearCleanupMarker(storage);
        if (next?.kind === 'signedIn') {
          await claimGrant(storage, next.grant);
        }
      } catch {
        update({ ...cleaning, failed: true });
        return { kind: 'failed' };
      }
      /* Remote organization retirement starts once the stores lock is released. */
      const subject = active.subject ?? null;
      if (subject !== null) {
        pendingOrgRevocations.current.add(subject);
      }
      if (next?.kind === 'signedIn') {
        admittedAccountRef.current = true;
        setAccountScope(next.grant.subject);
      }
      update(next ?? { kind: 'signedOut' });
      return { kind: 'settled' };
    },
    [queryClient, target, update]
  );

  const revokeSignOut = useCallback(
    (grantId: string | null): Promise<UtsSessionStatus | null> => {
      const key = signOutRevocationKey(target.environment, grantId);
      const inFlight = signOutRevocations.get(key);
      if (inFlight !== undefined) {
        return inFlight;
      }
      const flight = (async (): Promise<UtsSessionStatus | null> => {
        try {
          return await signOutUts(target, grantId);
        } catch {
          return null;
        }
      })();
      signOutRevocations.set(key, flight);
      void (async () => {
        try {
          await flight;
        } finally {
          if (signOutRevocations.get(key) === flight) {
            signOutRevocations.delete(key);
          }
        }
      })();
      return flight;
    },
    [target]
  );

  /**
   * Finishes a barrier after its stores lock has been released. Remote sign-out revocation runs
   * unlocked; only clearing the durable marker briefly re-acquires the lock.
   */
  const completeBarrier = useCallback(
    async (outcome: BarrierOutcome): Promise<boolean> => {
      if (outcome.kind === 'unreadable' || outcome.kind === 'failed') {
        return false;
      }
      if (outcome.kind === 'settled') {
        return true;
      }
      const { cleaning, intent } = outcome;
      const revoked = await revokeSignOut(intent.grant);
      if (revoked === null) {
        /* The local grant was not retired: keep the marker so a restart resumes this sign-out. */
        update({ grant: intent.grant, kind: 'revocationPending' });
        return true;
      }
      try {
        await withStoresLock(async () => {
          const pending = await readPendingIntent();
          if (pending === 'unreadable') {
            throw new Error('The cleanup marker cannot be read.');
          }
          if (pending !== null && sameCleanupIntent(pending, intent)) {
            await clearCleanupMarker(storage);
          }
        });
      } catch {
        update({ ...cleaning, failed: true });
        return false;
      }
      /* Remote organization retirement starts once the stores lock is released. */
      const signoutSubject = intent.subject ?? null;
      if (signoutSubject !== null) {
        pendingOrgRevocations.current.add(signoutSubject);
      }
      flushOrgRevocations();
      update(
        revoked.kind === 'signedOut' ? revoked : { grant: intent.grant, kind: 'revocationPending' }
      );
      return true;
    },
    [flushOrgRevocations, revokeSignOut, update, withStoresLock]
  );

  const runBarrier = useCallback(
    async (intent: CleanupIntent, next: ConfirmedAccountState | null): Promise<boolean> => {
      const outcome = await withStoresLock(() => runBarrierLocked(intent, next));
      return completeBarrier(outcome);
    },
    [completeBarrier, runBarrierLocked, withStoresLock]
  );

  /* Single-flight latch: refuses a second lifecycle operation until the holder releases it. */
  const startOperation = useCallback(
    (
      work: (capture: AbortController) => Promise<void>,
      after?: (capture: AbortController) => void
    ): void => {
      if (!mounted.current || operation.current !== null) {
        return;
      }
      const capture = new AbortController();
      operation.current = capture;
      void (async () => {
        try {
          await work(capture);
        } finally {
          if (operation.current === capture) {
            operation.current = null;
          }
        }
        after?.(capture);
      })();
    },
    []
  );

  /* Retry is single-flight: the operation latch refuses a second attempt while one runs. */
  const retryCleanup = useCallback((): void => {
    const { current } = stateRef;
    if (current.kind !== 'cleaning') {
      return;
    }
    startOperation(async () => {
      await runBarrier(current.intent, current.retry);
    });
  }, [runBarrier, startOperation]);

  /*
   * A previous sign-out is retried only against its own grant. A durable intent is resumed;
   * otherwise this is a remote revocation only, never an unfenced local cleanup.
   */
  const retrySignOut = useCallback(
    (grantId: string | null): void => {
      startOperation(async () => {
        const outcome = await withStoresLock(async () => {
          const stored = await readPendingIntent();
          if (stored === 'unreadable') {
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return { kind: 'unreadable' } as const;
          }
          if (stored !== null) {
            return runBarrierLocked(stored, null);
          }
          setAccountScope(null);
          return { kind: 'remote' } as const;
        });
        if (outcome.kind === 'unreadable') {
          return;
        }
        if (outcome.kind === 'remote') {
          /* `null` still retries a stored revoking record; it never touches an active grant. */
          const revoked = await revokeSignOut(grantId);
          if (revoked !== null && revoked.kind === 'signedOut') {
            update({ kind: 'signedOut' });
            return;
          }
          update({ grant: grantId, kind: 'revocationPending' });
          return;
        }
        await completeBarrier(outcome);
      });
    },
    [completeBarrier, revokeSignOut, runBarrierLocked, startOperation, update, withStoresLock]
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
        const outcome = await withStoresLock(async (): Promise<BarrierOutcome | null> => {
          /* The identity is re-read at the boundary: a result for a replaced grant is dropped. */
          const stored = await readSession(target.environment).catch(() => 'unreadable' as const);
          if (stored === 'unreadable') {
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return null;
          }
          if (stored?.kind !== 'active' || stored.account.grantId !== grant.grantId) {
            return null;
          }
          const pending = await readPendingIntent();
          if (pending === 'unreadable') {
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return null;
          }
          const sameAsPanel = previousGrant?.grantId === grant.grantId;
          if (!sameAsPanel) {
            if (admittedAccountRef.current) {
              /*
               * Another side panel may already have cleaned storage and claimed this grant.
               * No cleanup barrier runs here: unmount the old grant's consumers and advance the
               * scope before resetting memory, so old-account work in flight cannot repopulate it.
               */
              update({ kind: 'checking' });
              setAccountScope(null);
              await clearAccountScopedMemory(queryClient);
            } else {
              // Initial admission migrates storage later; only drop shared per-conversation state.
              clearPerConversationAtoms();
            }
          }
          if (sameAsPanel) {
            if (pending !== null) {
              return runBarrierLocked(pending, signedInState(status));
            }
            admittedAccountRef.current = true;
            setAccountScope(grant.subject);
            update(signedInState(status));
            return null;
          }
          if (pending !== null) {
            return runBarrierLocked(
              {
                ...pending,
                grant: pending.grant ?? grant.grantId,
                subject: pending.subject ?? grant.subject,
              },
              signedInState(status)
            );
          }
          const ownerRead = await readOwner(storage).then(
            (owner): OwnerRead => ({ kind: 'grant', owner }),
            (): OwnerRead => ({ kind: 'unreadable' })
          );
          if (ownerRead.kind === 'unreadable') {
            /* An unreadable owner may not mount a panel: nothing proves whose stores these are. */
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return null;
          }
          const { owner } = ownerRead;
          if (owner !== null && owner.grantId !== grant.grantId) {
            /* A different account's stores: remove them before this grant's panel may mount. */
            return runBarrierLocked(
              {
                grant: owner.grantId,
                reason: 'switch',
                subject: owner.subject,
              },
              signedInState(status)
            );
          }
          const legacyFence = await storage
            .getItem<boolean>(LEGACY_ACCOUNT_FENCE_KEY)
            .catch(() => 'unreadable' as const);
          if (legacyFence === 'unreadable') {
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return null;
          }
          try {
            let migrationComplete = false;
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
              migrationComplete =
                owner?.subject === grant.subject &&
                (await isMigrationComplete(storage, grant.subject));
              if (
                !migrationComplete &&
                (owner?.subject !== grant.subject || (await hasUnkeyedAccountStores()))
              ) {
                /*
                 * A completed marker skips the full scan; unkeyed stores from a newly scoped
                 * key still move to this account's keys and refresh the marker.
                 */
                await migrateAccountStorage(storage, grant.subject);
              }
            }
            await claimGrant(storage, grant);
            if (!migrationComplete) {
              await markMigrationComplete(storage, grant.subject);
            }
          } catch {
            update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
            return null;
          }
          admittedAccountRef.current = true;
          setAccountScope(grant.subject);
          update(signedInState(status));
          return null;
        });
        if (outcome !== null) {
          await completeBarrier(outcome);
        }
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

      const outcome = await withStoresLock(async (): Promise<BarrierOutcome | null> => {
        const stored = await readSession(target.environment).catch(() => 'unreadable' as const);
        if (stored === 'unreadable') {
          update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
          return null;
        }
        /* A delayed end result for a grant another window already replaced is dropped. */
        if (stored?.kind === 'active' && stored.account.grantId !== previousGrant?.grantId) {
          return null;
        }
        const ownerRead = await readOwner(storage).then(
          (owner): OwnerRead => ({ kind: 'grant', owner }),
          (): OwnerRead => ({ kind: 'unreadable' })
        );
        if (ownerRead.kind === 'unreadable') {
          update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
          return null;
        }
        const { owner: storedOwner } = ownerRead;
        const hadGrant = previousGrant !== null || storedOwner !== null;
        const reason: CleanupReason =
          status.kind === 'signedOut' && status.reason === 'expired' ? 'expired' : 'absent';
        if (hadGrant) {
          return runBarrierLocked(
            {
              grant: storedOwner?.grantId ?? previousGrant?.grantId ?? null,
              reason,
              subject: previousGrant?.subject ?? storedOwner?.subject ?? null,
            },
            endedState(status)
          );
        }
        update(endedState(status));
        return null;
      });
      if (outcome !== null) {
        await completeBarrier(outcome);
      }
    },
    [completeBarrier, queryClient, runBarrierLocked, target, update, withStoresLock]
  );

  const run = useCallback(
    (kind: Operation) => {
      startOperation(async capture => {
        signInSource.current = kind === 'authorizing' ? 'uts' : 'stored_session';
        update({ kind });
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
        }
      });
    },
    [commit, startOperation, target, update]
  );

  /* Resume a durable transition before any panel may mount; only a successful read ends it. */
  const resume = useCallback((): void => {
    let proceed = false;
    let switchCleanup = false;
    startOperation(
      async () => {
        try {
          const outcome = await withStoresLock(
            async (): Promise<BarrierOutcome | { readonly kind: 'idle' }> => {
              /*
               * The device-code credential of an older build is removed, never used. Its unkeyed
               * stores belong to an account UTS cannot name, so admission must clear them instead
               * of adopting them.
               */
              const retired = await storage.getItem<unknown>(RETIRED_AUTH_STORAGE_KEY);
              if (retired !== null && retired !== undefined) {
                await storage.setItem(LEGACY_ACCOUNT_FENCE_KEY, true);
                await storage.removeItem(RETIRED_AUTH_STORAGE_KEY);
              }
              const stored = await readPendingIntent();
              if (stored === 'unreadable') {
                update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
                return { kind: 'unreadable' };
              }
              if (stored === null) {
                return { kind: 'idle' };
              }
              switchCleanup = stored.reason === 'switch';
              return runBarrierLocked(stored, null);
            }
          );
          if (outcome.kind === 'unreadable' || outcome.kind === 'failed') {
            return;
          }
          if (outcome.kind === 'idle' || outcome.kind === 'settled') {
            proceed = true;
            return;
          }
          if (!(await completeBarrier(outcome))) {
            return;
          }
          proceed = await withStoresLock(async () => {
            const remaining = await readPendingIntent();
            if (remaining === 'unreadable') {
              update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
              return false;
            }
            return remaining === null;
          });
        } catch {
          /* The cleanup marker or the stores lock failed: Retry re-runs the same resume. */
          update({ action: 'resume', canSignOut: false, grant: null, kind: 'unavailable' });
        }
      },
      () => {
        if (!proceed) {
          return;
        }
        void (async () => {
          /* A switch cleanup resumes its active grant; every other replay still checks. */
          const stored = switchCleanup
            ? await readSession(target.environment).catch(() => null)
            : undefined;
          if (!switchCleanup || stored?.kind === 'active') {
            run('checking');
          }
        })();
      }
    );
  }, [
    completeBarrier,
    run,
    runBarrierLocked,
    startOperation,
    target.environment,
    update,
    withStoresLock,
  ]);

  /* Sign-out names the exact grant: an unidentified grant gets no action at all. */
  const signOut = useCallback(
    (grant: AccountGrant): void => {
      startOperation(async () => {
        signInSource.current = 'stored_session';
        void resetAnalyticsUser({ reason: 'explicit' });
        update({ kind: 'signingOut' });
        await runBarrier({ grant: grant.grantId, reason: 'signout', subject: grant.subject }, null);
      });
    },
    [runBarrier, startOperation, update]
  );

  /* A credential store this build cannot read is cleared here, then checked again. */
  const reset = useCallback((): void => {
    startOperation(
      async () => {
        update({ kind: 'checking' });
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
        }
      },
      () => {
        run('checking');
      }
    );
  }, [run, startOperation, target.environment, update]);

  /* A background recheck never unmounts a working panel; its result decides the next attempt. */
  const revalidateRef = useRef<() => void>(() => {});
  const revalidate = useCallback(() => {
    let status: UtsSessionStatus = { canSignOut: true, kind: 'unavailable' };
    startOperation(
      async capture => {
        /* The latch is released even when the check itself rejects. */
        status = await checkUtsSession(target, capture.signal).catch((): UtsSessionStatus => ({
          canSignOut: true,
          kind: 'unavailable',
        }));
      },
      capture => {
        if (!mounted.current || capture.signal.aborted) {
          return;
        }
        void (async () => {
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
      }
    );
  }, [commit, startOperation, target]);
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

  const { action, detail, heading, onboarding, tone } = phaseContent({
    reset,
    resume,
    retryCleanup,
    retrySignOut,
    run,
    signOut,
    state,
  });
  /*
   * One persistent live region is mounted for every phase: screen readers announce content
   * changes reliably only when the region already exists before that change.
   */
  const feedbackRole = tone === 'error' ? 'alert' : 'status';
  const feedbackLive = tone === 'error' ? 'assertive' : 'polite';
  return (
    <Shell>
      <ShellHeader>
        <SignedOutHeaderActions />
      </ShellHeader>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-surface-background px-4 pt-4 pb-10 sm:px-6 sm:pt-6 sm:pb-12">
        <section
          aria-labelledby="uts-onboarding-heading"
          className="m-auto w-full max-w-[400px] rounded-xl border border-border bg-surface-raised p-6"
        >
          <div className="flex flex-col gap-3">
            <div
              aria-atomic="true"
              aria-live={feedbackLive}
              className="flex flex-col gap-2"
              role={feedbackRole}
            >
              <div className="flex items-center gap-2.5">
                <PhaseIcon tone={tone} />
                <h1 className="type-title text-foreground" id="uts-onboarding-heading">
                  {heading}
                </h1>
              </div>
              {detail === undefined ? null : (
                <p className="type-body break-words text-foreground-muted">{detail}</p>
              )}
            </div>
            {onboarding === true ? (
              <div className="-mx-6 flex flex-col gap-3 border-y border-border bg-surface-inset px-6 py-4">
                <p className="type-eyebrow text-foreground-muted">What you can do</p>
                <ul aria-label="Kilo browser capabilities" className="flex flex-col gap-3">
                  {ONBOARDING_CAPABILITIES.map(({ Icon, label }) => (
                    <li
                      className="type-body flex items-start gap-3 text-foreground-muted"
                      key={label}
                    >
                      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-foreground" />
                      <span>{label}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {action !== undefined || onboarding === true ? (
              <div className="flex flex-col gap-3">
                {action}
                {onboarding === true ? (
                  <p className="type-label text-foreground-muted">{SIGN_IN_EXPECTATION}</p>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>
      </div>
    </Shell>
  );
}
