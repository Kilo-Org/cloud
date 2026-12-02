import { browser, storage } from '#imports';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import { clearStoredAuth } from '@/src/shared/auth';
import type { UtsAuthFailure } from '@/src/shared/uts-auth-wire';
import { sessionChanges } from '@/src/shared/uts-session-store';
import { checkUtsSession, signInUts, signOutUts } from '@/src/shared/uts-session';
import type { UtsSessionStatus } from '@/src/shared/uts-session';
import type { UtsTarget } from '@/src/shared/uts-target';
import { Shell, ShellHeader } from './auth-shell';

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
        const status = await signInUts(target, browser.identity, signal);
        if (status.kind === 'signedIn') {
          // The install has moved to UTS, so its legacy device-code session must not win again.
          try {
            await clearStoredAuth(storage);
          } catch {
            // The UTS session still decides the entry on the next load.
          }
        }
        return status;
      }
      case 'signingOut': {
        return await signOutUts(target);
      }
    }
  } catch {
    return { canSignOut: false, kind: 'unavailable' };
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

interface Content {
  action?: JSX.Element;
  detail?: string | undefined;
  heading: string;
}

function phaseContent(phase: Phase, run: (kind: Operation) => void): Content {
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
            Sign in
          </ActionButton>
        ),
        detail: phase.reason === undefined ? undefined : failureText[phase.reason],
        heading: 'Sign in to Kilo',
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

export function UtsApp({ target }: { readonly target: UtsTarget }): JSX.Element {
  const [phase, setPhase] = useState<Phase>({ kind: 'checking' });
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

  const { action, detail, heading } = phaseContent(phase, run);
  return (
    <Shell>
      <ShellHeader />
      <div className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-4 px-4 py-6">
        <h1 className="type-heading text-foreground">{heading}</h1>
        {detail === undefined ? null : (
          <p className="type-body break-words text-foreground">{detail}</p>
        )}
        <p className="type-body text-foreground-muted">
          This local sign-in mode supports your Kilo account. Chat, Agents and MCP connections are
          unavailable in this mode.
        </p>
        {action}
      </div>
    </Shell>
  );
}
