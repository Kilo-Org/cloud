/* @vitest-environment jsdom */
/* eslint-disable jest/no-hooks, require-await, vitest/no-hooks, vitest/prefer-expect-resolves, vitest/prefer-import-in-mock, vitest/require-top-level-describe -- The fixture mocks stand in for the entry's modules, and each test resets their state. */

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UTS_TARGETS } from '@/src/shared/uts-target';
import { ProductionEntry } from './production-entry';

const state = vi.hoisted(() => ({
  removed: [] as string[],
  session: undefined as unknown,
  sessionError: undefined as Error | undefined,
}));

vi.mock('#imports', () => ({
  storage: {
    removeItem: async (key: string) => {
      state.removed.push(key);
    },
  },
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
  UtsApp: () => <div>UTS panel</div>,
}));

beforeEach(() => {
  state.removed = [];
  state.session = undefined;
  state.sessionError = undefined;
});

describe('side-panel entry', () => {
  it('mounts the UTS panel and removes the retired device-code credential', async () => {
    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('UTS panel')).toBeTruthy();
    expect(state.removed).toStrictEqual(['local:kiloAuth']);
  });

  it('mounts the UTS panel for a stored grant', async () => {
    state.session = { kind: 'revoking', refreshToken: 'refresh-token' };

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('UTS panel')).toBeTruthy();
  });

  it('shows a retryable error for an unreadable UTS store', async () => {
    state.sessionError = new Error('IndexedDB is unavailable');

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('Session unavailable')).toBeTruthy();
    expect(screen.queryByText('UTS panel')).toBeNull();
    state.sessionError = undefined;
    fireEvent.click(screen.getByText('Retry'));
    expect(await screen.findByText('UTS panel')).toBeTruthy();
  });
});
