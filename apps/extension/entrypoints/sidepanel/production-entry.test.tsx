/* @vitest-environment jsdom */
/* eslint-disable jest/no-hooks, require-await, vitest/no-hooks, vitest/prefer-expect-resolves, vitest/prefer-import-in-mock, vitest/require-top-level-describe -- The fixture mocks stand in for the entry's modules, and each test resets their state. */

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UTS_TARGETS } from '@/src/shared/uts-target';
import { ProductionEntry } from './production-entry';

const state = vi.hoisted(() => ({
  failRead: false,
  failRemove: false,
  failWrite: false,
  ops: [] as string[],
  removed: [] as string[],
  retired: undefined as unknown,
  sessionReads: 0,
  written: {} as Record<string, unknown>,
}));

vi.mock('#imports', () => ({
  storage: {
    getItem: async () => {
      if (state.failRead) {
        throw new Error('storage unavailable');
      }
      return state.retired;
    },
    removeItem: async (key: string) => {
      state.ops.push(`remove:${key}`);
      state.removed.push(key);
      if (state.failRemove) {
        throw new Error('storage unavailable');
      }
    },
    setItem: async (key: string, value: unknown) => {
      if (state.failWrite) {
        throw new Error('storage unavailable');
      }
      state.ops.push(`set:${key}`);
      state.written[key] = value;
    },
  },
}));

vi.mock('@/src/shared/uts-session-store', () => ({
  readSession: async () => {
    state.sessionReads += 1;
    throw new Error('unexpected readSession');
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
  state.failRead = false;
  state.failRemove = false;
  state.failWrite = false;
  state.ops = [];
  state.removed = [];
  state.retired = undefined;
  state.sessionReads = 0;
  state.written = {};
});

describe('side-panel entry', () => {
  it('mounts the UTS panel without writing storage when no retired credential exists', async () => {
    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('UTS panel')).toBeTruthy();
    expect(state.removed).toStrictEqual([]);
    expect(state.written).toStrictEqual({});
    expect(state.sessionReads).toBe(0);
  });

  it('mounts the UTS panel without writing storage when the retired credential is null', async () => {
    state.retired = null;

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('UTS panel')).toBeTruthy();
    expect(state.removed).toStrictEqual([]);
    expect(state.written).toStrictEqual({});
    expect(state.sessionReads).toBe(0);
  });

  it('fences an older device-code account before removing its credential', async () => {
    state.retired = { token: 'token-1' };

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('UTS panel')).toBeTruthy();
    expect(state.written).toStrictEqual({ 'local:kiloLegacyAccountFence': true });
    expect(state.removed).toStrictEqual(['local:kiloAuth']);
    expect(state.ops).toStrictEqual(['set:local:kiloLegacyAccountFence', 'remove:local:kiloAuth']);
  });

  it('refuses to admit when the legacy credential cannot be read', async () => {
    state.failRead = true;

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('Session unavailable')).toBeTruthy();
    expect(screen.queryByText('UTS panel')).toBeNull();
    expect(state.written).toStrictEqual({});
    expect(state.removed).toStrictEqual([]);
  });

  it('keeps the legacy credential when its ownership fence cannot be written', async () => {
    state.retired = { token: 'token-1' };
    state.failWrite = true;

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('Session unavailable')).toBeTruthy();
    expect(screen.queryByText('UTS panel')).toBeNull();
    expect(state.removed).toStrictEqual([]);
  });

  it('shows a retryable error when the legacy credential cannot be removed', async () => {
    state.retired = { token: 'token-1' };
    state.failRemove = true;

    render(<ProductionEntry target={UTS_TARGETS.production} />);

    expect(await screen.findByText('Session unavailable')).toBeTruthy();
    expect(state.written).toStrictEqual({ 'local:kiloLegacyAccountFence': true });
    expect(screen.queryByText('UTS panel')).toBeNull();
    state.failRemove = false;
    fireEvent.click(screen.getByText('Retry'));
    expect(await screen.findByText('UTS panel')).toBeTruthy();
    expect(state.removed).toStrictEqual(['local:kiloAuth', 'local:kiloAuth']);
  });
});
