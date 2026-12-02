import { browser, storage } from '#imports';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import { utsCredential } from '@/src/shared/account-credential';
import { clearStoredAuth } from '@/src/shared/auth';
import type { UtsAuthFailure } from '@/src/shared/uts-auth-wire';
import { sessionChanges } from '@/src/shared/uts-session-store';
import { checkUtsSession, signInUts, signOutUts } from '@/src/shared/uts-session';
import type { UtsSessionStatus } from '@/src/shared/uts-session';
import type { StoredAuth } from '@/src/shared/auth';
import type { UtsTarget } from '@/src/shared/uts-target';
import { Shell, ShellHeader } from './auth-shell';
import { SignedInView } from './auth-views';

type Operation = 'checking' | 'authorizing' | 'signingOut';
type Phase = UtsSessionStatus | { kind: Operation };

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

/*
 * A completed UTS sign-in retires the install's legacy device-code credential: it is never used
 * again, so leaving it behind only keeps a dead secret on disk. Removal is retried on every
 * signed-in check because a storage failure is not a reason to hide a working session.
 */
async function retireLegacyCredential(attempt = 0): Promise<void> {
  try {
    await clearStoredAuth(storage);
  } catch {
    if (attempt >= 2) {
      return;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 500);
    await promise;
    await retireLegacyCredential(attempt + 1);
  }
}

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
  reason: UtsAuthFailure | undefined,
  legacyDetected: boolean
): string | undefined {
  if (reason !== undefined) {
    return failureText[reason];
  }
  return legacyDetected
    ? 'Your old sign-in no longer works. Reconnect with your Kilo account.'
    : undefined;
}

interface Content {
  action?: JSX.Element;
  detail?: string | undefined;
  heading: string;
}

function phaseContent(
  phase: Phase,
  legacyDetected: boolean,
  run: (kind: Operation) => void
): Content {
  const signOut = () => {
    run('signingOut');
  };
  switch (phase.kind) {
    case 'checking': {
      return { heading: 'Checking session...' };
    }
    case 'authorizing': {
      return { detail: 'Continue in the browser sign-in window.', heading: 'Complete sign in' };
    }
    case 'signingOut': {
      return { heading: 'Signing out...' };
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
        detail: signedOutDetail(phase.reason, legacyDetected),
        heading: legacyDetected ? 'Reconnect to Kilo' : 'Sign in to Kilo',
      };
    }
    case 'signedIn': {
      return {
        action: <ActionButton onClick={signOut}>Sign out</ActionButton>,
        detail: phase.email,
        heading: 'Signed in to Kilo',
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
            {phase.canSignOut && <ActionButton onClick={signOut}>Sign out</ActionButton>}
          </div>
        ),
        detail: 'Kilo could not confirm your session.',
        heading: 'Session check failed',
      };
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
  const [phase, setPhase] = useState<Phase>({ kind: 'checking' });
  const signedIn = phase.kind === 'signedIn' ? phase : null;
  const auth = useMemo(
    (): StoredAuth | undefined =>
      signedIn === null
        ? undefined
        : { token: `uts:${signedIn.subject}`, userEmail: signedIn.email },
    [signedIn]
  );
  const mounted = useRef(false);
  const operation = useRef<AbortController | null>(null);

  const run = useCallback(
    (kind: Operation, supersede = false) => {
      if (!mounted.current || (!supersede && operation.current !== null)) {
        return;
      }
      operation.current?.abort();
      const capture = new AbortController();
      operation.current = capture;
      setPhase({ kind });
      void (async () => {
        const status = await operate(kind, target, capture.signal);
        if (operation.current === capture && !capture.signal.aborted) {
          operation.current = null;
          setPhase(status);
        }
      })();
    },
    [target]
  );

  useEffect(() => {
    mounted.current = true;
    const changes = sessionChanges(target.environment);
    const recheck = () => {
      run('checking', true);
    };
    changes.addEventListener('message', recheck);
    recheck();
    return () => {
      mounted.current = false;
      operation.current?.abort();
      operation.current = null;
      changes.removeEventListener('message', recheck);
    };
  }, [run, target.environment]);

  useEffect(() => {
    if (phase.kind !== 'signedIn') {
      return;
    }
    void retireLegacyCredential();
    const timer = setTimeout(
      () => {
        run('checking');
      },
      Math.max(0, phase.recheckAt - Date.now())
    );
    return () => {
      clearTimeout(timer);
    };
  }, [phase, run]);

  if (phase.kind === 'signedIn' && auth !== undefined) {
    return (
      <SignedInView
        auth={auth}
        credential={utsCredential(target, phase.subject)}
        onSignOut={() => {
          run('signingOut');
        }}
      />
    );
  }

  const { action, detail, heading } = phaseContent(phase, legacyDetected, run);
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
