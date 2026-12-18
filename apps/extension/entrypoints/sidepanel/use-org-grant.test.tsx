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

const state = vi.hoisted(() => ({
  authorize: (): Promise<UtsOrgSessionStatus> => Promise.resolve({ kind: 'signedOut' }),
  authorizations: [] as { organizationId: string; signal: AbortSignal }[],
  checks: [] as { organizationId: string; signal: AbortSignal }[],
  checkSession: (): Promise<UtsOrgSessionStatus> => Promise.resolve({ kind: 'signedOut' }),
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
  onOrgSessionChange: () => () => {},
  orgSessionChanges: () => new EventTarget(),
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

beforeEach(() => {
  latest = undefined;
  state.authorizations = [];
  state.authorize = () => Promise.resolve({ kind: 'signedOut' });
  state.checks = [];
  state.checkSession = () => Promise.resolve({ kind: 'signedOut' });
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
});
