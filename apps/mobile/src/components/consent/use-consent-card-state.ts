import { type Href, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { type ConsentMode, getConsentActions } from '@/components/consent/consent-mode';
import { type ConsentLoadStatus } from '@/components/consent/consent-load-status';
import { useConfirmDialog } from '@/components/ui/dialog';
import { useAuth } from '@/lib/auth/auth-context';
import { CONSENT_DETAILS_ROUTE_HREF } from '@/lib/gate-routes';
import { acceptConsent, readConsent, revokeConsent, setOptionalConsent } from '@/lib/consent';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';

/** The bound on the stored-consent read before the card gives up on it. */
const STORED_LOAD_TIMEOUT_MS = 15_000;

type ConsentScope = {
  readonly userId: string | undefined;
  readonly mode: ConsentMode;
};

type OptionalChoice =
  | { readonly owner: 'default'; readonly value: boolean }
  | { readonly owner: 'stored'; readonly value: boolean }
  | { readonly owner: 'user'; readonly value: boolean; readonly pendingSave: symbol | null };

type ConsentCardState = {
  readonly scope: ConsentScope;
  readonly loadAttempt: number;
  readonly load: ConsentLoadStatus;
  readonly optional: OptionalChoice;
  readonly error: string | null;
  readonly pendingAction: 'primary' | 'secondary' | null;
  readonly actionAttempt: symbol | null;
};

function sameScope(a: ConsentScope, b: ConsentScope): boolean {
  return a.userId === b.userId && a.mode === b.mode;
}

function settleFailure(prev: ConsentCardState, attempt: symbol, error: string): ConsentCardState {
  if (prev.actionAttempt !== attempt) {
    return prev;
  }
  return { ...prev, error, pendingAction: null, actionAttempt: null };
}

/**
 * Every scope (account + mode) starts with its own defaults, discarding the
 * previous scope's load phase, toggle ownership and pending save. The one
 * carry-over is an onboarding choice made before the account id resolved:
 * there was no stored record to read yet, so that choice belongs to the
 * account that arrives next.
 */
function createState(scope: ConsentScope, previous?: ConsentCardState): ConsentCardState {
  const carried: OptionalChoice | undefined =
    previous?.scope.mode === 'onboarding' &&
    previous.scope.userId === undefined &&
    scope.mode === 'onboarding' &&
    scope.userId !== undefined &&
    previous.optional.owner === 'user'
      ? { owner: 'user', value: previous.optional.value, pendingSave: null }
      : undefined;
  return {
    scope,
    loadAttempt: 0,
    load: { status: 'idle' },
    optional: carried ?? { owner: 'default', value: scope.mode === 'onboarding' },
    error: null,
    pendingAction: null,
    actionAttempt: null,
  };
}

/**
 * The consent card's behaviour: the stored-choice load, the primary and
 * secondary actions and the optional toggle.
 *
 * Extracted from the card so the load phase, whose states the finding about
 * the silent disabled primary named, can carry its own bounded read, retry
 * state and error keys without growing the card's render past the audit's
 * line budget. The card renders what this hook reports.
 *
 * The load union is `ConsentLoadStatus`. `loading` is the state the finding
 * reported: the primary sat disabled through it with no visible difference
 * from a settled card, so repeated taps read as a dead button. The reserved
 * footer status line names the wait, the read is bounded
 * (`STORED_LOAD_TIMEOUT_MS`), and a timeout or failed read becomes `failed`
 * — carrying its own failure copy inside the union, with a Retry that stays
 * rendered for the whole phase. `failed` never re-enables the primary:
 * accepting would write the default over a stored decision the read could
 * not see. The action-error slot (`error`) is a separate channel the load
 * never writes, so a load transition cannot hide a live action failure.
 *
 * The load phase, optional-toggle ownership and pending save live in one state
 * keyed by the account and mode that started them. A scope change starts from
 * the new mode's default, and a read, timeout or save settlement publishes
 * only while its originating scope and attempt still own the state.
 */
export function useConsentCardState(mode: ConsentMode) {
  const router = useRouter();
  // The post-accept hand-off swaps the consent screen for the tabs in one
  // native-stack commit; a literal `router.replace` crashes Android Fabric
  // there, so it goes through the push-then-retire hook.
  const stackSafeRouter = useStackSafeReplace();
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const { signOut, hasSession } = useAuth();
  const { userId } = useCurrentUserId({ enabled: hasSession });
  const scope: ConsentScope = { mode, userId };
  const [state, setState] = useState<ConsentCardState>(() => createState(scope));
  // A new account or mode drops the previous scope's readiness, choice and
  // pending save synchronously, before the render that would display them.
  let current = state;
  if (!sameScope(state.scope, scope)) {
    current = createState(scope, state);
    setState(current);
  }
  const { loadAttempt } = current;
  const updateForScope = useCallback(
    (updater: (prev: ConsentCardState) => ConsentCardState) => {
      setState(prev => (sameScope(prev.scope, { mode, userId }) ? updater(prev) : prev));
    },
    [mode, userId]
  );

  useEffect(() => {
    if (!userId) {
      return undefined;
    }
    const activeScope: ConsentScope = { mode, userId };
    // The first settle of one attempt — bound or read — clears `active` and
    // publishes only while this scope and attempt still own the load phase; a
    // read that settles after its own bound, after a scope change, after
    // unmount, or after a Retry re-run publishes nothing. Every transition
    // touches only the load phase; the action-error slot is not the load's to
    // write.
    let active = true;
    setState(prev => {
      if (!sameScope(prev.scope, activeScope) || prev.loadAttempt !== loadAttempt) {
        return prev;
      }
      return { ...prev, load: { status: 'loading' } };
    });
    const timeout = setTimeout(() => {
      if (!active) {
        return;
      }
      active = false;
      setState(prev => {
        if (!sameScope(prev.scope, activeScope) || prev.loadAttempt !== loadAttempt) {
          return prev;
        }
        return {
          ...prev,
          load: { status: 'failed', message: 'consent.couldNotLoadConsentSettings' },
        };
      });
    }, STORED_LOAD_TIMEOUT_MS);
    // eslint-disable-next-line promise/prefer-await-to-then, promise/always-return -- async/await would allow the promise to settle after unmount.
    void readConsent(userId).then(
      // eslint-disable-next-line promise/always-return
      stored => {
        if (!active) {
          return;
        }
        active = false;
        clearTimeout(timeout);
        setState(prev => {
          if (!sameScope(prev.scope, activeScope) || prev.loadAttempt !== loadAttempt) {
            return prev;
          }
          const optional: OptionalChoice =
            prev.optional.owner === 'user'
              ? prev.optional
              : {
                  owner: 'stored',
                  value: mode === 'review' ? stored.optional : (stored.previousOptional ?? true),
                };
          return { ...prev, load: { status: 'ready' }, optional };
        });
      },
      () => {
        if (!active) {
          return;
        }
        active = false;
        clearTimeout(timeout);
        // The failure copy names the unreliability, so the switch may show
        // its default; the primary stays disabled: an accept here would
        // write the default over a stored decision the read could not see.
        setState(prev => {
          if (!sameScope(prev.scope, activeScope) || prev.loadAttempt !== loadAttempt) {
            return prev;
          }
          return {
            ...prev,
            load: { status: 'failed', message: 'consent.couldNotLoadConsentSettings' },
          };
        });
      }
    );
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [loadAttempt, mode, userId]);

  const handlePrimaryAction = async () => {
    if (!userId) {
      updateForScope(prev => ({ ...prev, error: 'consent.couldNotLoadAccount' }));
      return;
    }

    // Defense in depth beside the disabled state: a primary press before the
    // stored read has answered must never write the default over a stored
    // decline. The failed state re-runs the read through its Retry instead.
    // (No account never reaches here: the branch above returns first.)
    if (current.load.status !== 'ready') {
      return;
    }

    const acceptedOptional = current.optional.value;
    const attempt = Symbol('primary-action');
    updateForScope(prev => ({
      ...prev,
      error: null,
      pendingAction: 'primary',
      actionAttempt: attempt,
    }));
    try {
      await acceptConsent(userId, acceptedOptional);
      stackSafeRouter.replace('/(app)/(tabs)' as Href);
    } catch {
      updateForScope(prev => settleFailure(prev, attempt, 'consent.couldNotSaveConsent'));
    }
  };

  const runSecondaryAction = async () => {
    const attempt = Symbol('secondary-action');
    updateForScope(prev => ({
      ...prev,
      error: null,
      pendingAction: 'secondary',
      actionAttempt: attempt,
    }));
    const fail = (message: string) => {
      updateForScope(prev => settleFailure(prev, attempt, message));
    };

    if (mode === 'review') {
      if (!userId) {
        fail('consent.couldNotLoadAccount');
        return;
      }

      try {
        await revokeConsent(userId);
      } catch {
        fail('consent.couldNotRevokeConsent');
        return;
      }
    }

    try {
      await signOut();
    } catch {
      fail(mode === 'review' ? 'consent.revokedSignOutFailed' : 'consent.couldNotSignOut');
    }
  };

  const handleSecondaryAction = () => {
    const actions = getConsentActions(mode);
    const message =
      mode === 'review' ? t('consent.revokeSignOutMessage') : t('consent.declineSignOutMessage');

    confirm({
      title: actions.destructiveTitle,
      message,
      confirmLabel: actions.destructiveLabel,
      onConfirm: () => {
        void runSecondaryAction();
      },
    });
  };

  const handleOpenPrivacy = () => {
    router.push({ pathname: '/(app)/legal/[document]', params: { document: 'privacy' } });
  };

  const handleOpenDetails = () => {
    router.push(
      mode === 'review'
        ? (`${CONSENT_DETAILS_ROUTE_HREF}?mode=review` as Href)
        : (CONSENT_DETAILS_ROUTE_HREF as Href)
    );
  };

  const handleToggleOptional = useCallback(
    (next: boolean) => {
      if (mode === 'review' && userId) {
        const attempt = Symbol('optional-save');
        const previousOptional = current.optional;
        updateForScope(prev => ({
          ...prev,
          optional: { owner: 'user', value: next, pendingSave: attempt },
          error: null,
        }));
        // eslint-disable-next-line promise/prefer-await-to-then, promise/always-return -- fire-and-forget toggle revert pattern.
        void setOptionalConsent(userId, next).then(
          // eslint-disable-next-line promise/always-return
          () => {
            updateForScope(prev => {
              if (prev.optional.owner !== 'user' || prev.optional.pendingSave !== attempt) {
                return prev;
              }
              return { ...prev, optional: { ...prev.optional, pendingSave: null } };
            });
          },
          () => {
            updateForScope(prev => {
              if (prev.optional.owner !== 'user' || prev.optional.pendingSave !== attempt) {
                return prev;
              }
              // Restore the replaced ownership so a later stored read can still
              // correct a switch whose write never persisted.
              const restored: OptionalChoice =
                previousOptional.owner === 'user'
                  ? { ...previousOptional, pendingSave: null }
                  : previousOptional;
              return {
                ...prev,
                optional: restored,
                error: 'consent.couldNotSaveChoice',
              };
            });
          }
        );
      } else if (mode === 'review') {
        updateForScope(prev => ({ ...prev, error: 'consent.couldNotLoadAccount' }));
      } else {
        // Onboarding: the switch is the user's own answer. The stored read can
        // still land later — the account id may resolve after this render — and
        // it must not overwrite a choice the user already made.
        updateForScope(prev => ({
          ...prev,
          optional: { owner: 'user', value: next, pendingSave: null },
          error: null,
        }));
      }
    },
    [current.optional, mode, updateForScope, userId]
  );

  // The card renders the primary only when `actions.primaryLabel` exists, which
  // is onboarding alone (review mode's header owns the way back, so its footer
  // offers the destructive action only). Onboarding with a resolved account
  // needs the stored read's answer before an accept can write a choice over it —
  // a failed or timed-out read stays disabled beside its Retry. With no
  // resolved account the primary stays operable and the guard reports the
  // account error.
  const optionalToggle = current.optional.value;
  const savingOptional = current.optional.owner === 'user' && current.optional.pendingSave !== null;
  const primaryBlocked =
    (userId !== undefined && current.load.status !== 'ready') ||
    current.pendingAction === 'secondary';

  return {
    t,
    userId,
    pendingAction: current.pendingAction,
    error: current.error,
    optionalToggle,
    storedLoad: current.load,
    savingOptional,
    dialog,
    handlePrimaryAction,
    handleSecondaryAction,
    handleOpenPrivacy,
    handleOpenDetails,
    handleToggleOptional,
    retryStoredLoad: () => {
      updateForScope(prev => ({ ...prev, loadAttempt: prev.loadAttempt + 1 }));
    },
    primaryBlocked,
  };
}
