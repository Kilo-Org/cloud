// Typing into the dismiss comment must not re-render the mounted sheet on
// every keystroke once the draft has hydrated, while still persisting the
// typed draft across unmount and remount.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { flushDraft, resetDraftTimersForTests } from '@/lib/persist/drafts';
import { DismissFindingScreen } from './dismiss-finding-screen';

vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000000' }));

const kvStore = new Map<string, string>();
const kvMock = vi.hoisted(() => ({
  getItem: vi.fn((_scope: string, _k: string): Promise<string | null> => Promise.resolve(null)),
  setItem: vi.fn((_scope: string, _k: string, _v: string): Promise<void> => Promise.resolve()),
  removeItem: vi.fn((_scope: string, _k: string): Promise<void> => Promise.resolve()),
  removeItems: vi.fn((_scope: string, _keys: readonly string[]): Promise<void> =>
    Promise.resolve()
  ),
  listEntries: vi.fn((_scope: string): Promise<{ k: string; updatedAt: number }[]> =>
    Promise.resolve([])
  ),
  countEntries: vi.fn((_scope: string): Promise<number> => Promise.resolve(0)),
  listOldestKeys: vi.fn(
    (_scope: string, _limit: number): Promise<{ k: string; updatedAt: number }[]> =>
      Promise.resolve([])
  ),
  listBlankStringCandidates: vi.fn(
    (
      _scope: string,
      _after: { k: string; updatedAt: number } | null,
      _limit: number
    ): Promise<{ k: string; v: string; updatedAt: number }[]> => Promise.resolve([])
  ),
}));
vi.mock('@/lib/persist/encrypted-kv', () => kvMock);
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));

const formField = vi.hoisted(() => ({
  renders: 0,
  onChangeText: (() => undefined) as (value: string) => void,
  defaultValue: undefined as string | undefined,
}));
vi.mock('@/components/ui/form-field', () => ({
  FormField: (props: { onChangeText?: (value: string) => void; defaultValue?: string }) => {
    formField.renders += 1;
    if (props.onChangeText) {
      formField.onChangeText = props.onChangeText;
    }
    formField.defaultValue = props.defaultValue;
    return null;
  },
}));

const pillGroup = vi.hoisted(() => ({
  onChange: (() => undefined) as (value: string) => void,
}));
const capability = vi.hoisted(() => ({
  canManage: true,
  status: 'allowed' as const,
  isLoading: false,
  isFetching: false,
  isError: false,
  isPending: false,
  fetchStatus: 'idle' as const,
  refetch: vi.fn(),
}));
const finding = vi.hoisted(() => ({
  isLoading: false,
  isError: false,
  fetchStatus: 'idle' as const,
  error: null as Error | null,
  data: {
    status: 'open',
    title: 'ReDoS in payments SDK',
    repo_full_name: 'acme/payments-sdk',
    package_name: 'payments-sdk',
    package_ecosystem: 'npm',
  },
  refetch: vi.fn(),
}));
const findingRetry = vi.hoisted(() => ({ retry: vi.fn(), isRetrying: false }));
const dismiss = vi.hoisted(() => ({
  mutate: vi.fn(),
  isPending: false,
  isError: false,
  error: null as Error | null,
}));

vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  Pressable: 'Pressable',
  Platform: { OS: 'android' },
  I18nManager: { isRTL: false },
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1', isLoading: false }),
}));
vi.mock('@/lib/navigation/pop-once', () => ({ usePopOnce: () => vi.fn() }));
vi.mock('@/lib/navigation/sheet-header-top-inset', () => ({
  useFormSheetHeaderTopInset: () => 0,
}));
vi.mock('@/lib/hooks/use-security-agent', () => ({
  useSecurityAgentCapability: () => capability,
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));
vi.mock('@/lib/hooks/use-security-findings', () => ({
  useSecurityFinding: () => finding,
  useRetrySecurityFinding: () => findingRetry,
  useDismissSecurityFinding: () => dismiss,
}));
vi.mock('@/lib/trial-refusal', () => ({
  useCanManageBilling: () => false,
  useBillingAction: () => undefined,
}));
vi.mock('@/components/security-agent/dismiss-sheet-frame', () => ({
  DismissSheetFrame: 'DismissSheetFrame',
}));
vi.mock('@/components/ui/icons', () => ({ ShieldOff: 'ShieldOff' }));
vi.mock('@/components/security-agent/settings-pill-group', () => ({
  PillGroup: (props: { onChange: (value: string) => void }) => {
    pillGroup.onChange = props.onChange;
    return null;
  },
}));
vi.mock('@/components/tab-screen', () => ({ SheetScrollView: 'SheetScrollView' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: () => null }));
vi.mock('@/components/security-agent/dismiss-finding-skeleton', () => ({
  DismissFindingSkeleton: () => null,
}));
vi.mock('@/components/security-agent/settings-recovery-status', () => ({
  SettingsRecoveryStatus: 'SettingsRecoveryStatus',
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/refusal-status', () => ({ RefusalStatus: 'RefusalStatus' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text', EYEBROW_LINE_HEIGHT_DP: 22 }));

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

async function renderHydrated(): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    holder.current = TestRenderer.create(
      createElement(DismissFindingScreen, { scope: 'personal', findingId: 'finding-1' })
    );
  });
  await flushAsync();
  if (!holder.current) {
    throw new Error('renderer was not created');
  }
  return holder.current;
}

beforeEach(() => {
  vi.clearAllMocks();
  kvStore.clear();
  resetDraftTimersForTests();
  formField.renders = 0;
  formField.defaultValue = undefined;
  kvMock.getItem.mockImplementation((scope, k) =>
    Promise.resolve(kvStore.get(`${scope}\u0000${k}`) ?? null)
  );
  kvMock.setItem.mockImplementation((scope, k, v) => {
    kvStore.set(`${scope}\u0000${k}`, v);
    return Promise.resolve();
  });
  kvMock.removeItem.mockImplementation((scope, k) => {
    kvStore.delete(`${scope}\u0000${k}`);
    return Promise.resolve();
  });
  kvMock.removeItems.mockImplementation((scope, keys) => {
    for (const key of keys) {
      kvStore.delete(`${scope}\u0000${key}`);
    }
    return Promise.resolve();
  });
  kvMock.countEntries.mockImplementation(
    scope =>
      new Promise(resolve => {
        const prefix = `${scope}\u0000`;
        let count = 0;
        for (const key of kvStore.keys()) {
          if (key.startsWith(prefix)) {
            count += 1;
          }
        }
        resolve(count);
      })
  );
});

describe('DismissFindingScreen typing re-render', () => {
  it('does not re-render once hydrated while typing, and still restores the draft', async () => {
    const tree = await renderHydrated();

    act(() => {
      pillGroup.onChange('not_used');
    });
    const rendersAfterSetup = formField.renders;

    for (const value of ['h', 'he', 'hel', 'hell', 'hello']) {
      act(() => {
        formField.onChangeText(value);
      });
    }

    expect(formField.renders).toBe(rendersAfterSetup);
    await flushDraft('user-1', 'security-dismiss:personal:finding-1');
    expect(kvStore.get('draft:user-1\u0000security-dismiss:personal:finding-1')).toContain(
      '"comment":"hello"'
    );

    act(() => {
      tree.unmount();
    });
    await renderHydrated();

    expect(formField.defaultValue).toBe('hello');
  });
});
