import { browser, storage } from '#imports';
import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { readPendingCleanup } from '@/src/shared/account-lifecycle';
import type { AccountGrant } from '@/src/shared/account-lifecycle';
import {
  onOrgSessionChange,
  orgSessionChanges,
  readOrgSession,
} from '@/src/shared/uts-org-session-store';
import { checkUtsOrgSession, signInUtsOrg } from '@/src/shared/uts-org-session';
import type { UtsOrgSessionStatus } from '@/src/shared/uts-org-session';
import type { UtsTarget } from '@/src/shared/uts-target';

const orgChangeSchema = z.object({ accountId: z.string(), organizationId: z.string() });

export type OrgGrantState = 'authorizing' | 'checking' | 'failed' | 'missing' | 'ready';

export interface OrgGrantHandle {
  readonly grant: AccountGrant | null;
  readonly onAuthorize: () => void;
  readonly state: OrgGrantState;
}

interface OrgGrantResult {
  readonly grant: AccountGrant | null;
  readonly key: string;
  readonly state: OrgGrantState;
}

const organizationGrantKey = (
  target: UtsTarget,
  accountId: string,
  organizationId: string | null
): string =>
  [
    target.environment,
    target.apiBaseUrl,
    target.gatewayResource,
    target.issuer,
    target.resource,
    accountId,
    organizationId ?? '',
  ].join('\u0000');

const stateAfterSignIn = (status: UtsOrgSessionStatus): OrgGrantState => {
  if (status.kind === 'signedIn') {
    return 'ready';
  }
  if (status.kind === 'unavailable') {
    return 'failed';
  }
  /* A generic access_denied (for example a cancelled window) stays retryable. */
  return 'failed';
};

/**
 * The selected organization's grant, checked when the selection or account changes while active.
 * State is retained across `active` toggles so switching tabs does not discard a ready grant or
 * abort an in-flight authorization. A grant the issuer retires is pushed back to the authorization
 * prompt through the store's change channel.
 */
// eslint-disable-next-line max-params -- target, account, personal grant, organization and active are separate inputs
export const useOrgGrant = (
  target: UtsTarget,
  accountId: string,
  personalGrantId: string,
  organizationId: string | null,
  active = true,
  loginHint?: string
): OrgGrantHandle => {
  const identityKey = organizationGrantKey(target, accountId, organizationId);
  const [result, setResult] = useState<OrgGrantResult>(() => ({
    grant: null,
    key: identityKey,
    state: organizationId === null ? 'ready' : 'checking',
  }));
  const operation = useRef<AbortController | null>(null);
  const operationKind = useRef<'authorize' | 'check' | null>(null);
  const checkedKey = useRef<string | null>(null);
  const reconcileVersion = useRef(0);
  const current: OrgGrantResult =
    result.key === identityKey
      ? result
      : {
          grant: null,
          key: identityKey,
          state: organizationId === null ? 'ready' : 'checking',
        };

  useEffect(() => {
    operation.current?.abort();
    operation.current = null;
    operationKind.current = null;
    checkedKey.current = null;
    reconcileVersion.current++;
    setResult({
      grant: null,
      key: identityKey,
      state: organizationId === null ? 'ready' : 'checking',
    });
  }, [identityKey, organizationId]);

  useEffect(() => {
    if (!active || organizationId === null || checkedKey.current === identityKey) {
      return;
    }
    checkedKey.current = identityKey;
    operation.current?.abort();
    const capture = new AbortController();
    operation.current = capture;
    operationKind.current = 'check';
    setResult({ grant: null, key: identityKey, state: 'checking' });
    void (async () => {
      try {
        const status = await checkUtsOrgSession(target, accountId, organizationId, capture.signal);
        if (capture.signal.aborted) {
          return;
        }
        if (operation.current === capture) {
          operation.current = null;
          operationKind.current = null;
        }
        if (status.kind === 'signedIn') {
          setResult({
            grant: { grantId: status.grantId, subject: status.subject },
            key: identityKey,
            state: 'ready',
          });
        } else {
          setResult({ grant: null, key: identityKey, state: 'missing' });
        }
      } catch {
        if (!capture.signal.aborted) {
          if (operation.current === capture) {
            operation.current = null;
            operationKind.current = null;
          }
          setResult({ grant: null, key: identityKey, state: 'missing' });
        }
      }
    })();
  }, [accountId, active, identityKey, organizationId, target]);

  useEffect(() => {
    if (organizationId === null) {
      return;
    }
    const changes = orgSessionChanges(target.environment);
    const onChange = (change: { accountId: string; organizationId: string }): void => {
      if (change.accountId !== accountId || change.organizationId !== organizationId) {
        return;
      }
      const version = ++reconcileVersion.current;
      if (operationKind.current === 'check') {
        operation.current?.abort();
        operation.current = null;
        operationKind.current = null;
      }
      void (async () => {
        try {
          const record = await readOrgSession(target.environment, accountId, organizationId);
          if (version !== reconcileVersion.current) {
            return;
          }
          if (record?.kind === 'active') {
            checkedKey.current = identityKey;
            setResult({
              grant: { grantId: record.account.grantId, subject: record.account.subject },
              key: identityKey,
              state: 'ready',
            });
            return;
          }
          setResult(previous =>
            previous.key === identityKey && previous.state === 'authorizing'
              ? previous
              : { grant: null, key: identityKey, state: 'missing' }
          );
        } catch {
          if (version !== reconcileVersion.current) {
            return;
          }
          if (operationKind.current !== 'authorize') {
            checkedKey.current = null;
          }
          setResult(previous =>
            previous.key === identityKey && previous.state === 'authorizing'
              ? previous
              : { grant: null, key: identityKey, state: 'missing' }
          );
        }
      })();
    };
    const local = onOrgSessionChange(target.environment, onChange);
    const relay = (event: MessageEvent): void => {
      const change = orgChangeSchema.safeParse(event.data);
      if (change.success) {
        onChange(change.data);
      }
    };
    changes.addEventListener('message', relay);
    return () => {
      local();
      changes.removeEventListener('message', relay);
    };
  }, [accountId, identityKey, organizationId, target.environment]);

  useEffect(
    () => () => {
      reconcileVersion.current++;
      operation.current?.abort();
    },
    []
  );

  const onAuthorize = useCallback(() => {
    if (organizationId === null) {
      return;
    }
    checkedKey.current = identityKey;
    operation.current?.abort();
    reconcileVersion.current++;
    const capture = new AbortController();
    operation.current = capture;
    operationKind.current = 'authorize';
    setResult(previous => ({
      grant: previous.key === identityKey ? previous.grant : null,
      key: identityKey,
      state: 'authorizing',
    }));
    void (async () => {
      try {
        const status = await signInUtsOrg(
          target,
          browser.identity,
          accountId,
          personalGrantId,
          organizationId,
          capture.signal,
          async () => {
            try {
              return (await readPendingCleanup(storage)) !== null;
            } catch {
              return true;
            }
          },
          loginHint
        );
        if (capture.signal.aborted) {
          return;
        }
        reconcileVersion.current++;
        if (operation.current === capture) {
          operation.current = null;
          operationKind.current = null;
        }
        setResult(previous => {
          const { grant: previousGrant, key } = previous;
          if (status.kind === 'signedIn') {
            return {
              grant: { grantId: status.grantId, subject: status.subject },
              key: identityKey,
              state: stateAfterSignIn(status),
            };
          }
          return {
            grant: key === identityKey ? previousGrant : null,
            key: identityKey,
            state: stateAfterSignIn(status),
          };
        });
      } catch {
        if (!capture.signal.aborted) {
          reconcileVersion.current++;
          if (operation.current === capture) {
            operation.current = null;
            operationKind.current = null;
          }
          setResult(previous => ({
            grant: previous.key === identityKey ? previous.grant : null,
            key: identityKey,
            state: 'failed',
          }));
        }
      }
    })();
  }, [accountId, identityKey, loginHint, organizationId, personalGrantId, target]);

  return { grant: current.grant, onAuthorize, state: current.state };
};
