/* eslint-disable require-await -- the expo-secure-store mocks are the engine's async defaults, replaced only so this node suite can load the module */
import { describe, expect, it, vi } from 'vitest';

import { shouldSyncOnForeground } from '@/lib/artifacts/artifact-mirror-sync-mount';

// The mount's own dependencies are replaced so this node suite loads the
// module at all: it is the pure foreground policy that is under test here.
vi.mock('react-native', () => ({
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Platform: { OS: 'android' },
}));
vi.mock('expo-file-system', () => ({ Directory: vi.fn(), File: vi.fn(), Paths: {} }));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('expo-secure-store', () => ({
  deleteItemAsync: vi.fn(async () => undefined),
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
}));
vi.mock('expo-sharing', () => ({ isAvailableAsync: vi.fn(), shareAsync: vi.fn() }));
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cliSessionsV2: { getSessionMessagesPage: { query: vi.fn() }, list: { query: vi.fn() } },
    cloudAgentNext: { getAttachmentDownloadUrl: { mutate: vi.fn() } },
  },
}));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  clearScope: vi.fn(),
  clearScopePrefix: vi.fn(),
  getItem: vi.fn(),
  listEntries: vi.fn(),
  removeItem: vi.fn(),
  setItem: vi.fn(),
}));
vi.mock('@/lib/auth/auth-context', () => ({ useAuth: vi.fn() }));

describe('shouldSyncOnForeground', () => {
  it('accepts a signed-in user', () => {
    expect(shouldSyncOnForeground({ signedIn: true, signingOut: false })).toBe(true);
  });

  it('does not accept while sign-out is in progress', () => {
    expect(shouldSyncOnForeground({ signedIn: true, signingOut: true })).toBe(false);
  });

  it('does not accept a signed-out user', () => {
    expect(shouldSyncOnForeground({ signedIn: false, signingOut: false })).toBe(false);
  });
});
