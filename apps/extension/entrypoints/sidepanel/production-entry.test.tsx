/* @vitest-environment jsdom */
/* eslint-disable jest/no-hooks, require-await, vitest/no-hooks, vitest/prefer-expect-resolves, vitest/prefer-import-in-mock, vitest/require-top-level-describe -- The fixture mocks stand in for the entry's modules, and each test resets their state. */

import { render, screen } from '@testing-library/react';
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

vi.mock('./app', () => ({ App: () => <div>legacy panel</div> }));
vi.mock('./uts-app', () => ({ UtsApp: () => <div>UTS panel</div> }));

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

  it('keeps an already signed-in legacy install on the legacy panel', async () => {
    state.legacyAuth = { token: 'token-1', userEmail: 'user@kilo.ai' };

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('legacy panel')).toBeTruthy();
  });

  it('prefers the UTS session once the install has moved', async () => {
    state.legacyAuth = { token: 'token-1', userEmail: 'user@kilo.ai' };
    state.session = { kind: 'revoking', refreshToken: 'refresh-token' };

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('UTS panel')).toBeTruthy();
  });

  it('falls back to the legacy panel when the UTS store cannot be read', async () => {
    state.legacyAuth = { token: 'token-1', userEmail: 'user@kilo.ai' };
    state.sessionError = new Error('IndexedDB is unavailable');

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('legacy panel')).toBeTruthy();
  });
});
