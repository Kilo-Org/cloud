import { browser } from '#imports';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccountGrant } from '@/src/shared/account-lifecycle';
import { orgSessionChanges } from '@/src/shared/uts-org-session-store';
import { checkUtsOrgSession, signInUtsOrg } from '@/src/shared/uts-org-session';
import type { UtsOrgSessionStatus } from '@/src/shared/uts-org-session';
import type { UtsTarget } from '@/src/shared/uts-target';

export type OrgGrantState = 'authorizing' | 'checking' | 'failed' | 'missing' | 'ready';

interface OrgGrantHandle {
  readonly grant: AccountGrant | null;
  readonly onAuthorize: () => void;
  readonly state: OrgGrantState;
}

const stateAfterSignIn = (status: UtsOrgSessionStatus): OrgGrantState => {
  if (status.kind === 'signedIn') {
    return 'ready';
  }
  if (status.kind === 'unavailable') {
    return 'failed';
  }
  return 'missing';
};

/**
 * The selected organization's grant, checked when the selection or account changes. A grant the
 * issuer retires is pushed back to the authorization prompt through the store's change channel.
 */
export const useOrgGrant = (
  target: UtsTarget,
  accountId: string,
  organizationId: string | null
): OrgGrantHandle => {
  const [state, setState] = useState<OrgGrantState>(organizationId === null ? 'ready' : 'checking');
  const [grant, setGrant] = useState<AccountGrant | null>(null);
  const operation = useRef<AbortController | null>(null);

  useEffect(() => {
    operation.current?.abort();
    setGrant(null);
    if (organizationId === null) {
      setState('ready');
      return;
    }
    const capture = new AbortController();
    operation.current = capture;
    setState('checking');
    void (async () => {
      try {
        const status = await checkUtsOrgSession(target, accountId, organizationId, capture.signal);
        if (capture.signal.aborted) {
          return;
        }
        if (status.kind === 'signedIn') {
          setGrant({ grantId: status.grantId, subject: status.subject });
          setState('ready');
        } else {
          setState('missing');
        }
      } catch {
        if (!capture.signal.aborted) {
          setState('missing');
        }
      }
    })();
    return () => {
      capture.abort();
    };
  }, [accountId, organizationId, target]);

  useEffect(() => {
    if (organizationId === null) {
      return;
    }
    const changes = orgSessionChanges(target.environment);
    const onChange = (): void => {
      setGrant(null);
      setState('missing');
    };
    changes.addEventListener('message', onChange);
    return () => {
      changes.removeEventListener('message', onChange);
    };
  }, [organizationId, target.environment]);

  const onAuthorize = useCallback(() => {
    if (organizationId === null) {
      return;
    }
    operation.current?.abort();
    const capture = new AbortController();
    operation.current = capture;
    setState('authorizing');
    void (async () => {
      try {
        const status = await signInUtsOrg(
          target,
          browser.identity,
          accountId,
          organizationId,
          capture.signal
        );
        if (capture.signal.aborted) {
          return;
        }
        if (status.kind === 'signedIn') {
          setGrant({ grantId: status.grantId, subject: status.subject });
        }
        setState(stateAfterSignIn(status));
      } catch {
        if (!capture.signal.aborted) {
          setState('failed');
        }
      }
    })();
  }, [accountId, organizationId, target]);

  return { grant, onAuthorize, state };
};
