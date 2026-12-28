/* @vitest-environment jsdom */
/* eslint-disable init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, max-expects, max-lines, max-params, no-useless-undefined, promise/prefer-await-to-callbacks, react/globals, sort-keys, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title, vitest/require-top-level-describe -- the hook tests share mutable fixtures for the session boundary */
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UTS_TARGETS } from '@/src/shared/uts-target';
import type { UtsOrgSessionStatus } from '@/src/shared/uts-org-session';
import { useOrgGrant } from './use-org-grant';
import type { OrgGrantHandle } from './use-org-grant';

const signedIn = (organizationId: string, grantId: string): UtsOrgSessionStatus => ({
  grantId,
  kind: 'signedIn',
  organizationId,
  recheckAt: Date.now() + 60_000,
  subject: 'subject-1',
});

type StoreRecord =
  | {
      readonly account: { readonly grantId: string; readonly subject: string };
      readonly kind: 'active';
    }
  | { readonly kind: 'revoking' };

interface OrgChange {
  readonly accountId: string;
  readonly organizationId: string;
}

const state = vi.hoisted(() => ({
  authorize: (): Promise<UtsOrgSessionStatus> => Promise.resolve({ kind: 'signedOut' }),
  authorizations: [] as { organizationId: string; signal: AbortSignal }[],
  checks: [] as { organizationId: string; signal: AbortSignal }[],
  checkSession: (): Promise<UtsOrgSessionStatus> => Promise.resolve({ kind: 'signedOut' }),
  orgListeners: new Set<(change: OrgChange) => void>(),
  readSession: (): Promise<StoreRecord | undefined> => Promise.resolve(undefined),
}));

vi.mock('#imports', () => ({
  browser: { identity: {} },
  storage: {
    getItem: () => Promise.resolve(undefined),
    removeItem: () => Promise.resolve(),
    setItem: () => Promise.resolve(),
  },
}));

vi.mock('@/src/shared/uts-org-session-store', () => ({
  onOrgSessionChange: (_environment: string, listener: (change: OrgChange) => void) => {
    state.orgListeners.add(listener);
    return () => {
      state.orgListeners.delete(listener);
    };
  },
  orgSessionChanges: () => new EventTarget(),
  readOrgSession: () => state.readSession(),
}));

vi.mock('@/src/shared/uts-org-session', () => ({
  checkUtsOrgSession: (
    _target: unknown,
    _accountId: string,
    organizationId: string,
    signal: AbortSignal
  ) => {
    state.checks.push({ organizationId, signal });
    return state.checkSession();
  },
  signInUtsOrg: (
    _target: unknown,
    _identity: unknown,
    _accountId: string,
    _personalGrantId: string,
    organizationId: string,
    signal: AbortSignal
  ) => {
    state.authorizations.push({ organizationId, signal });
    return state.authorize();
  },
}));

let latest: OrgGrantHandle | undefined;

const Probe = ({ active, organizationId }: { active: boolean; organizationId: string | null }) => {
  latest = useOrgGrant(UTS_TARGETS.production, 'account-1', 'grant-1', organizationId, active);
  return null;
};

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
  });
};

const defaultChange: OrgChange = { accountId: 'account-1', organizationId: 'org-1' };

const change = async (payload: OrgChange = defaultChange): Promise<void> => {
  await act(async () => {
    for (const listener of state.orgListeners) {
      listener(payload);
    }
    await Promise.resolve();
  });
};

const activeRecord = (grantId: string): StoreRecord => ({
  account: { grantId, subject: 'subject-store' },
  kind: 'active',
});

beforeEach(() => {
  latest = undefined;
  state.authorizations = [];
  state.authorize = () => Promise.resolve({ kind: 'signedOut' });
  state.checks = [];
  state.checkSession = () => Promise.resolve({ kind: 'signedOut' });
  state.orgListeners.clear();
  state.readSession = () => Promise.resolve(undefined);
});

describe('useOrgGrant active lifecycle', () => {
  it('defers the organization check until active and reuses the ready grant across active toggles', async () => {
    const check = Promise.withResolvers<UtsOrgSessionStatus>();
    state.checkSession = () => check.promise;

    const { rerender } = render(<Probe active={false} organizationId="org-1" />);
    await flush();

    expect(state.checks).toStrictEqual([]);
    expect(latest?.state).toBe('checking');
    expect(latest?.grant).toBeNull();

    rerender(<Probe active organizationId="org-1" />);
    await flush();

    expect(state.checks).toHaveLength(1);
    expect(state.checks[0]?.organizationId).toBe('org-1');
    expect(state.checks[0]?.signal.aborted).toBe(false);

    check.resolve(signedIn('org-1', 'grant-org-1'));
    await waitFor(() => {
      expect(latest?.state).toBe('ready');
      expect(latest?.grant).toStrictEqual({ grantId: 'grant-org-1', subject: 'subject-1' });
    });

    rerender(<Probe active={false} organizationId="org-1" />);
    await flush();
    expect(latest?.state).toBe('ready');
    expect(latest?.grant).toStrictEqual({ grantId: 'grant-org-1', subject: 'subject-1' });

    rerender(<Probe active organizationId="org-1" />);
    await flush();
    expect(state.checks).toHaveLength(1);
    expect(latest?.state).toBe('ready');
  });

  it('keeps an in-flight organization authorization alive across active toggles', async () => {
    const authorization = Promise.withResolvers<UtsOrgSessionStatus>();
    state.authorize = () => authorization.promise;

    const { rerender } = render(<Probe active organizationId="org-1" />);
    await waitFor(() => {
      expect(latest?.state).toBe('missing');
    });

    act(() => {
      latest?.onAuthorize();
    });
    await flush();

    expect(state.authorizations).toHaveLength(1);
    expect(latest?.state).toBe('authorizing');

    rerender(<Probe active={false} organizationId="org-1" />);
    await flush();
    expect(state.authorizations[0]?.signal.aborted).toBe(false);

    authorization.resolve(signedIn('org-1', 'grant-org-1'));
    await waitFor(() => {
      expect(latest?.state).toBe('ready');
      expect(latest?.grant).toStrictEqual({ grantId: 'grant-org-1', subject: 'subject-1' });
    });

    rerender(<Probe active organizationId="org-1" />);
    await flush();
    expect(state.checks).toHaveLength(1);
    expect(state.authorizations).toHaveLength(1);
    expect(latest?.state).toBe('ready');
  });

  it('resets a ready grant on organization changes and defers the new check until active', async () => {
    state.checkSession = () => Promise.resolve(signedIn('org-1', 'grant-org-1'));
    const { rerender } = render(<Probe active organizationId="org-1" />);

    await waitFor(() => {
      expect(latest?.state).toBe('ready');
    });
    expect(state.checks.map(call => call.organizationId)).toStrictEqual(['org-1']);

    const nextCheck = Promise.withResolvers<UtsOrgSessionStatus>();
    state.checkSession = () => nextCheck.promise;
    rerender(<Probe active={false} organizationId="org-2" />);
    await flush();

    expect(latest?.state).toBe('checking');
    expect(latest?.grant).toBeNull();
    expect(state.checks.map(call => call.organizationId)).toStrictEqual(['org-1']);

    rerender(<Probe active organizationId="org-2" />);
    await flush();
    expect(state.checks.map(call => call.organizationId)).toStrictEqual(['org-1', 'org-2']);

    nextCheck.resolve(signedIn('org-2', 'grant-org-2'));
    await waitFor(() => {
      expect(latest?.state).toBe('ready');
      expect(latest?.grant).toStrictEqual({ grantId: 'grant-org-2', subject: 'subject-1' });
    });
  });

  it('reconciles an active store write to ready and skips a recheck for the same identity', async () => {
    const { rerender } = render(<Probe active organizationId="org-1" />);
    await waitFor(() => {
      expect(latest?.state).toBe('missing');
    });
    expect(state.checks).toHaveLength(1);

    state.readSession = () => Promise.resolve(activeRecord('grant-store'));
    await change();
    await waitFor(() => {
      expect(latest?.state).toBe('ready');
      expect(latest?.grant).toStrictEqual({ grantId: 'grant-store', subject: 'subject-store' });
    });

    rerender(<Probe active={false} organizationId="org-1" />);
    await flush();
    rerender(<Probe active organizationId="org-1" />);
    await flush();
    expect(state.checks).toHaveLength(1);
    expect(latest?.state).toBe('ready');
    expect(latest?.grant).toStrictEqual({ grantId: 'grant-store', subject: 'subject-store' });
  });

  it('reconciles a revoking store write to missing', async () => {
    state.checkSession = () => Promise.resolve(signedIn('org-1', 'grant-org-1'));
    render(<Probe active organizationId="org-1" />);
    await waitFor(() => {
      expect(latest?.state).toBe('ready');
    });

    state.readSession = () => Promise.resolve({ kind: 'revoking' });
    await change();
    await waitFor(() => {
      expect(latest?.state).toBe('missing');
      expect(latest?.grant).toBeNull();
    });
  });

  it('discards stale out-of-order store reads', async () => {
    render(<Probe active organizationId="org-1" />);
    await waitFor(() => {
      expect(latest?.state).toBe('missing');
    });

    const first = Promise.withResolvers<StoreRecord | undefined>();
    const second = Promise.withResolvers<StoreRecord | undefined>();
    const reads = [first.promise, second.promise];
    state.readSession = () => Promise.resolve(reads.shift());
    await change();
    await change();

    second.resolve(activeRecord('grant-2'));
    await waitFor(() => {
      expect(latest?.grant).toStrictEqual({ grantId: 'grant-2', subject: 'subject-store' });
    });

    first.resolve(activeRecord('grant-1'));
    await flush();
    expect(latest?.grant).toStrictEqual({ grantId: 'grant-2', subject: 'subject-store' });
  });

  it('aborts an in-flight check when a store change arrives', async () => {
    const check = Promise.withResolvers<UtsOrgSessionStatus>();
    state.checkSession = () => check.promise;
    render(<Probe active organizationId="org-1" />);
    await flush();
    expect(state.checks).toHaveLength(1);

    state.readSession = () => Promise.resolve(undefined);
    await change();
    await waitFor(() => {
      expect(latest?.state).toBe('missing');
    });
    expect(state.checks[0]?.signal.aborted).toBe(true);

    check.resolve(signedIn('org-1', 'grant-stale'));
    await flush();
    expect(latest?.state).toBe('missing');
    expect(latest?.grant).toBeNull();
  });

  it('preserves an in-flight authorization across revoking store cleanups', async () => {
    render(<Probe active organizationId="org-1" />);
    await waitFor(() => {
      expect(latest?.state).toBe('missing');
    });

    const authorization = Promise.withResolvers<UtsOrgSessionStatus>();
    state.authorize = () => authorization.promise;
    act(() => {
      latest?.onAuthorize();
    });
    await flush();
    expect(latest?.state).toBe('authorizing');
    expect(state.authorizations).toHaveLength(1);

    state.readSession = () => Promise.resolve(undefined);
    await change();
    await flush();
    expect(latest?.state).toBe('authorizing');
    expect(state.authorizations[0]?.signal.aborted).toBe(false);

    authorization.resolve(signedIn('org-1', 'grant-org-1'));
    await waitFor(() => {
      expect(latest?.state).toBe('ready');
      expect(latest?.grant).toStrictEqual({ grantId: 'grant-org-1', subject: 'subject-1' });
    });
  });

  it('falls back to missing and allows a recheck when a store read fails after aborting a check', async () => {
    const check = Promise.withResolvers<UtsOrgSessionStatus>();
    state.checkSession = () => check.promise;
    const { rerender } = render(<Probe active organizationId="org-1" />);
    await flush();
    expect(state.checks).toHaveLength(1);

    state.readSession = () => Promise.reject(new Error('idb unavailable'));
    await change();
    await waitFor(() => {
      expect(latest?.state).toBe('missing');
      expect(latest?.grant).toBeNull();
    });
    expect(state.checks[0]?.signal.aborted).toBe(true);

    check.resolve(signedIn('org-1', 'grant-stale'));
    await flush();
    expect(latest?.state).toBe('missing');

    state.checkSession = () => Promise.resolve(signedIn('org-1', 'grant-retry'));
    rerender(<Probe active={false} organizationId="org-1" />);
    await flush();
    rerender(<Probe active organizationId="org-1" />);
    await waitFor(() => {
      expect(latest?.state).toBe('ready');
      expect(latest?.grant).toStrictEqual({ grantId: 'grant-retry', subject: 'subject-1' });
    });
    expect(state.checks).toHaveLength(2);
  });

  it('clears a ready grant when a store read fails during reconciliation', async () => {
    state.checkSession = () => Promise.resolve(signedIn('org-1', 'grant-org-1'));
    render(<Probe active organizationId="org-1" />);
    await waitFor(() => {
      expect(latest?.state).toBe('ready');
    });

    state.readSession = () => Promise.reject(new Error('idb unavailable'));
    await change();
    await waitFor(() => {
      expect(latest?.state).toBe('missing');
      expect(latest?.grant).toBeNull();
    });
  });

  it('keeps an in-flight authorization when a store read fails during reconciliation', async () => {
    render(<Probe active organizationId="org-1" />);
    await waitFor(() => {
      expect(latest?.state).toBe('missing');
    });

    const authorization = Promise.withResolvers<UtsOrgSessionStatus>();
    state.authorize = () => authorization.promise;
    act(() => {
      latest?.onAuthorize();
    });
    await flush();

    state.readSession = () => Promise.reject(new Error('idb unavailable'));
    await change();
    await flush();
    expect(latest?.state).toBe('authorizing');
    expect(state.authorizations[0]?.signal.aborted).toBe(false);

    authorization.resolve(signedIn('org-1', 'grant-org-1'));
    await waitFor(() => {
      expect(latest?.state).toBe('ready');
      expect(latest?.grant).toStrictEqual({ grantId: 'grant-org-1', subject: 'subject-1' });
    });
  });

  it('ignores a reconciliation read that started before authorization completed and later fails', async () => {
    render(<Probe active organizationId="org-1" />);
    await waitFor(() => {
      expect(latest?.state).toBe('missing');
    });

    const authorization = Promise.withResolvers<UtsOrgSessionStatus>();
    state.authorize = () => authorization.promise;
    act(() => {
      latest?.onAuthorize();
    });
    await flush();

    const read = Promise.withResolvers<StoreRecord | undefined>();
    state.readSession = () => read.promise;
    await change();
    await flush();
    expect(latest?.state).toBe('authorizing');

    authorization.resolve(signedIn('org-1', 'grant-org-1'));
    await waitFor(() => {
      expect(latest?.state).toBe('ready');
      expect(latest?.grant).toStrictEqual({ grantId: 'grant-org-1', subject: 'subject-1' });
    });

    read.reject(new Error('idb unavailable'));
    await flush();
    expect(latest?.state).toBe('ready');
    expect(latest?.grant).toStrictEqual({ grantId: 'grant-org-1', subject: 'subject-1' });
  });
});
