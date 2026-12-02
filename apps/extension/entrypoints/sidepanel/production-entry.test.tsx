/* @vitest-environment jsdom */
/* eslint-disable jest/no-hooks, require-await, vitest/no-hooks, vitest/prefer-expect-resolves, vitest/prefer-import-in-mock, vitest/require-top-level-describe -- The fixture mocks stand in for the entry's modules, and each test resets their state. */

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UTS_TARGETS } from '@/src/shared/uts-target';
import { ProductionEntry } from './production-entry';

const state = vi.hoisted(() => ({
  legacyAuth: undefined as unknown,
  session: undefined as unknown,
  sessionError: undefined as Error | undefined,
}));

vi.mock('#imports', () => ({
  storage: { getItem: vi.fn(), removeItem: vi.fn(), setItem: vi.fn() },
}));

vi.mock('@/src/shared/auth', () => ({
  loadStoredAuth: async () => state.legacyAuth,
}));

vi.mock('@/src/shared/uts-session-store', () => ({
  readSession: async () => {
    if (state.sessionError !== undefined) {
      throw state.sessionError;
    }
    return state.session;
  },
}));

vi.mock('./auth-shell', () => ({
  Shell: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  ShellHeader: () => null,
}));

vi.mock('./uts-app', () => ({
  UtsApp: ({ legacyDetected }: { legacyDetected?: boolean }) => (
    <div>{legacyDetected === true ? 'reconnect panel' : 'UTS panel'}</div>
  ),
}));

beforeEach(() => {
  state.legacyAuth = undefined;
  state.session = undefined;
  state.sessionError = undefined;
});

describe('release side-panel entry', () => {
  it('uses UTS when the install never signed in with the legacy device code', async () => {
    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('UTS panel')).toBeTruthy();
  });

  it('offers a reconnect on UTS to an install that still holds a legacy token', async () => {
    state.legacyAuth = { token: 'token-1', userEmail: 'user@kilo.ai' };

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('reconnect panel')).toBeTruthy();
  });

  it('still detects the legacy token while a UTS record exists', async () => {
    state.legacyAuth = { token: 'token-1', userEmail: 'user@kilo.ai' };
    state.session = { kind: 'revoking', refreshToken: 'refresh-token' };

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('reconnect panel')).toBeTruthy();
  });

  it('shows a retryable error for an unreadable UTS store and never the legacy panel', async () => {
    state.legacyAuth = { token: 'token-1', userEmail: 'user@kilo.ai' };
    state.sessionError = new Error('IndexedDB is unavailable');

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('Session unavailable')).toBeTruthy();
    expect(screen.queryByText('reconnect panel')).toBeNull();
    state.sessionError = undefined;
    fireEvent.click(screen.getByText('Retry'));
    expect(await screen.findByText('reconnect panel')).toBeTruthy();
  });
});
