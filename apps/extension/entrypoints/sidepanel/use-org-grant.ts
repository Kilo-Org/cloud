import { browser } from '#imports';
import { useCallback, useEffect, useRef, useState } from 'react';
import { checkUtsOrgSession, signInUtsOrg } from '@/src/shared/uts-org-session';
import type { UtsOrgSessionStatus } from '@/src/shared/uts-org-session';
import type { UtsTarget } from '@/src/shared/uts-target';

export type OrgGrantState = 'authorizing' | 'checking' | 'failed' | 'missing' | 'ready';

interface OrgGrantHandle {
  readonly handleAuthorize: () => void;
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
 * The selected organization's grant, checked when the selection changes. A missing grant stays
 * missing until the user authorizes it: the issuer requires an interactive authorization for
 * every organization, so nothing is minted silently.
 */
export const useOrgGrant = (
  target: UtsTarget,
  organizationId: string | null
): OrgGrantHandle => {
  const [state, setState] = useState<OrgGrantState>(
    organizationId === null ? 'ready' : 'checking'
  );
  const operation = useRef<AbortController | null>(null);

  useEffect(() => {
    operation.current?.abort();
    if (organizationId === null) {
      setState('ready');
      return;
    }
    const capture = new AbortController();
    operation.current = capture;
    setState('checking');
    void (async () => {
      try {
        const status = await checkUtsOrgSession(target, organizationId, capture.signal);
        if (!capture.signal.aborted) {
          setState(status.kind === 'signedIn' ? 'ready' : 'missing');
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
  }, [organizationId, target]);

  const handleAuthorize = useCallback(() => {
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
          organizationId,
          capture.signal
        );
        if (!capture.signal.aborted) {
          setState(stateAfterSignIn(status));
        }
      } catch {
        if (!capture.signal.aborted) {
          setState('failed');
        }
      }
    })();
  }, [organizationId, target]);

  return { handleAuthorize, state };
};
