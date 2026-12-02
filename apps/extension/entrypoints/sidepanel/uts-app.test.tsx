/* @vitest-environment jsdom */
/* eslint-disable jest/no-hooks, require-await, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title, vitest/prefer-expect-resolves, vitest/prefer-called-with, vitest/require-top-level-describe -- The fixture mocks stand in for the panel's modules, and each test resets their state. */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UTS_TARGETS } from '@/src/shared/uts-target';
import { UtsApp } from './uts-app';

const state = vi.hoisted(() => ({
  clearError: undefined as Error | undefined,
  clearStoredAuth: vi.fn<() => Promise<void>>(),
  session: undefined as unknown,
}));

vi.mock('#imports', () => ({
  browser: { identity: {} },
  storage: {},
}));

vi.mock('@/src/shared/auth', () => ({
  clearStoredAuth: () => state.clearStoredAuth(),
}));

vi.mock('@/src/shared/uts-session-store', () => ({
  sessionChanges: () => new EventTarget(),
}));

vi.mock('@/src/shared/uts-session', () => ({
  checkUtsSession: async () => state.session,
  signInUts: async () => state.session,
  signOutUts: async () => ({ kind: 'signedOut' }),
}));

vi.mock('./auth-views', () => ({
  SignedInView: ({ auth }: { auth: { userEmail?: string } }) => (
    <div>{`signed in as ${auth.userEmail ?? 'unknown'}`}</div>
  ),
}));

vi.mock('./auth-shell', () => ({
  Shell: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  ShellHeader: () => null,
}));

beforeEach(() => {
  state.clearError = undefined;
  state.session = {
    email: 'synthetic@example.test',
    kind: 'signedIn',
    recheckAt: Date.now() + 600_000,
    subject: 'subject-1',
  };
  state.clearStoredAuth.mockReset();
  state.clearStoredAuth.mockImplementation(async () => {
    if (state.clearError !== undefined) {
      throw state.clearError;
    }
  });
});

describe('UTS panel retirement', () => {
  it('retires the legacy credential for a session a check confirmed', async () => {
    render(<UtsApp target={UTS_TARGETS.production} />);

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    await waitFor(() => {
      expect(state.clearStoredAuth).toHaveBeenCalled();
    });
  });

  it('retries removal and keeps the session when the first removal fails', async () => {
    state.clearError = new Error('storage unavailable');
    render(<UtsApp target={UTS_TARGETS.production} />);

    expect(await screen.findByText('signed in as synthetic@example.test')).toBeTruthy();
    await waitFor(() => {
      expect(state.clearStoredAuth.mock.calls.length).toBeGreaterThan(1);
    });
    expect(screen.getByText('signed in as synthetic@example.test')).toBeTruthy();
  });

  it('offers a reconnect, never a legacy sign-in, when the session is gone', async () => {
    state.session = { kind: 'signedOut' };
    render(<UtsApp legacyDetected target={UTS_TARGETS.production} />);

    expect(await screen.findByRole('heading', { name: 'Reconnect to Kilo' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect to Kilo' }));
    expect(state.clearStoredAuth).not.toHaveBeenCalled();
  });
});
