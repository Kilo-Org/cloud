import * as Sentry from '@sentry/react-native';
import {
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';

import { subscribeToConsentChanges } from '@/lib/consent';
import { checkConsentGate } from '@/lib/consent-gate';
import { isKeychainInteractionRefused } from '@/lib/telemetry/secure-store-events';

/**
 * The root consent gate's snapshot, tagged with the account it describes.
 * A single discriminated union keeps mutually exclusive flags (checked with
 * needs-consent, error with accepted) from coexisting, and the account tag lets
 * the selector hide any snapshot that does not belong to the active account.
 */
type RootConsentSnapshot =
  | { readonly accountUserId: null; readonly status: 'inactive' }
  | { readonly accountUserId: string; readonly status: 'checking' }
  | { readonly accountUserId: string; readonly status: 'accepted'; readonly optional: boolean }
  | { readonly accountUserId: string; readonly status: 'needs-consent' }
  | { readonly accountUserId: string; readonly status: 'error'; readonly error: unknown };

export type RootConsentGateInput = {
  readonly hasSession: boolean;
  readonly accountUserId: string | undefined;
};

export function useRootConsentGate({ hasSession, accountUserId }: RootConsentGateInput) {
  const activeUserId = hasSession && accountUserId ? accountUserId : null;
  const [snapshot, setSnapshot] = useState<RootConsentSnapshot>({
    accountUserId: null,
    status: 'inactive',
  });
  const [retryKey, setRetryKey] = useState(0);
  // Every read owns the attempt number it started with. Account switches,
  // retries, unmounts, and live consent changes advance it, so an older read
  // can never publish over the newer answer.
  const attemptRef = useRef(0);

  useEffect(() => {
    attemptRef.current += 1;
    const attempt = attemptRef.current;
    if (activeUserId === null) {
      setSnapshot({ accountUserId: null, status: 'inactive' });
      return undefined;
    }

    const userId = activeUserId;
    setSnapshot({ accountUserId: userId, status: 'checking' });
    let disposed = false;

    async function readConsent() {
      const result = await checkConsentGate(userId);
      if (disposed || attempt !== attemptRef.current) {
        return;
      }

      if (result.status === 'error') {
        // A locked device refusing the keychain read is that device state, not
        // a defect; the gate reports its own retry state below either way.
        if (!isKeychainInteractionRefused(result.error)) {
          Sentry.captureException(result.error, {
            tags: { 'error.subsystem': 'consent', 'error.operation': 'read_decision' },
          });
        }
        setSnapshot({ accountUserId: userId, status: 'error', error: result.error });
        return;
      }

      if (result.status === 'accepted') {
        setSnapshot({ accountUserId: userId, status: 'accepted', optional: result.optional });
        return;
      }

      setSnapshot({ accountUserId: userId, status: 'needs-consent' });
    }

    void readConsent();

    return () => {
      disposed = true;
      attemptRef.current += 1;
    };
  }, [activeUserId, retryKey]);

  useEffect(() => {
    if (activeUserId === null) {
      return undefined;
    }

    return subscribeToConsentChanges(change => {
      if (change.userId !== activeUserId) {
        return;
      }

      attemptRef.current += 1;
      setSnapshot(
        change.hasAccepted
          ? { accountUserId: activeUserId, status: 'accepted', optional: change.optional }
          : { accountUserId: activeUserId, status: 'needs-consent' }
      );
    });
  }, [activeUserId]);

  const retry = useCallback(() => {
    attemptRef.current += 1;
    setSnapshot(prev => {
      if (activeUserId === null) {
        return { accountUserId: null, status: 'inactive' };
      }
      if (prev.accountUserId === activeUserId && prev.status === 'checking') {
        return prev;
      }
      return { accountUserId: activeUserId, status: 'checking' };
    });
    setRetryKey(key => key + 1);
  }, [activeUserId]);

  // A snapshot only describes the active account. Before the effect for a
  // switched account has run, the previous account's snapshot is hidden so its
  // accepted/optional flags cannot leak into the new account's render.
  const current = snapshot.accountUserId === activeUserId ? snapshot : null;
  const status = current?.status ?? 'inactive';

  return {
    consentChecked: status === 'accepted' || status === 'needs-consent',
    needsConsent: status === 'needs-consent',
    optionalConsent: current?.status === 'accepted' ? current.optional : false,
    consentCheckError: current?.status === 'error' ? current.error : null,
    retry,
  };
}

type RootConsentGateValue = ReturnType<typeof useRootConsentGate>;
type SharedRootConsentGate = RootConsentGateValue & { readonly accountUserId: string | null };
const RootConsentGateContext = createContext<SharedRootConsentGate | null>(null);
const noop = () => undefined;
// Mounts without the root provider (isolated layout tests, previews) hold the
// tour rather than failing the tree: no account is accepted until the root
// gate provides its snapshot.
const detachedRootConsentGate: SharedRootConsentGate = {
  accountUserId: null,
  consentChecked: false,
  needsConsent: false,
  optionalConsent: false,
  consentCheckError: null,
  retry: noop,
};
export function RootConsentGateProvider({
  gate,
  accountUserId,
  children,
}: {
  readonly gate: RootConsentGateValue;
  readonly accountUserId: string | null;
  readonly children?: ReactNode;
}) {
  return createElement(
    RootConsentGateContext.Provider,
    { value: { ...gate, accountUserId } },
    children
  );
}

export function useSharedRootConsentGate(): SharedRootConsentGate {
  return useContext(RootConsentGateContext) ?? detachedRootConsentGate;
}
