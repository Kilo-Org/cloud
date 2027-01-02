import { createElement, useState } from 'react';
import { vi } from 'vitest';
import {
  type EnableAutoMergeVars,
  type MergeVars,
} from '@/lib/pr-review/merge/use-pr-merge-mutations';

type MergeResult = {
  merged: boolean;
  sha: string;
  branchDeleted: boolean;
  branchDeleteError?: string;
};
type AutoMergeResult = { enabled?: boolean };

type Confirmation = {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
};

const state = vi.hoisted(() => ({
  insets: { left: 0, right: 0 },
  identity: { userId: 'u1' as string | undefined, isLoading: false },
  merge: {
    mutateAsync: vi.fn<(input: MergeVars) => Promise<MergeResult>>(),
    isPending: false,
    error: null as Error | null,
  },
  autoMerge: {
    mutateAsync: vi.fn<(input: EnableAutoMergeVars) => Promise<AutoMergeResult>>(),
    isPending: false,
    error: null as Error | null,
  },
  rows: new Map<string, string>(),
  backgroundListeners: new Set<(next: string) => void>(),
  getItem: vi.fn<(scope: string, key: string) => Promise<string | null>>(),
  windowHeight: 800,
  useWindowDimensions: vi.fn(() => ({ height: 800, width: 400 })),
}));

export { state };

vi.mock('react-native', () => ({
  // The commit fields render the shared Input, whose alignment helper reads
  // `I18nManager.isRTL` on every render.
  I18nManager: { isRTL: false, doLeftAndRightSwapInRTL: true },
  ScrollView: 'ScrollView',
  View: 'View',
  TextInput: 'TextInput',
  Switch: 'Switch',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  Keyboard: { addListener: vi.fn(() => ({ remove: vi.fn() })) },
  AppState: {
    addEventListener: (_event: string, listener: (next: string) => void) => {
      state.backgroundListeners.add(listener);
      return { remove: () => state.backgroundListeners.delete(listener) };
    },
  },
  useWindowDimensions: () => state.useWindowDimensions(),
}));
// The merge body clears the window's side insets itself; a sheet on Android
// reports none, and the suite asserts the landscape padding from this state.
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({
    top: 0,
    bottom: 0,
    left: state.insets.left,
    right: state.insets.right,
  }),
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  selectionAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'Success' },
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-operation' }));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/hooks/use-current-user-id', () => ({ useCurrentUserId: () => state.identity }));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: state.getItem,
  getItems: (scope: string, keys: readonly string[]) => {
    const found = new Map<string, string>();
    for (const key of keys) {
      const value = state.rows.get(`${scope}\u0000${key}`);
      if (value !== undefined) {
        found.set(key, value);
      }
    }
    return Promise.resolve(found);
  },
  setItem: (scope: string, key: string, value: string) => {
    state.rows.set(`${scope}\u0000${key}`, value);
    return Promise.resolve();
  },
  removeItem: (scope: string, key: string) => {
    state.rows.delete(`${scope}\u0000${key}`);
    return Promise.resolve();
  },
  removeItems: (scope: string, keys: readonly string[]) => {
    for (const key of keys) {
      state.rows.delete(`${scope}\u0000${key}`);
    }
    return Promise.resolve();
  },
  listEntries: () => Promise.resolve([]),
  countEntries: (scope: string) => {
    const prefix = `${scope}\u0000`;
    let count = 0;
    for (const key of state.rows.keys()) {
      if (key.startsWith(prefix)) {
        count += 1;
      }
    }
    return Promise.resolve(count);
  },
  listOldestKeys: () => Promise.resolve([]),
  listBlankStringCandidates: () => Promise.resolve([]),
}));
vi.mock('@/lib/pr-review/merge/use-pr-merge-mutations', () => ({
  useMergePullRequestMutation: () => state.merge,
  useEnableAutoMergeMutation: () => state.autoMerge,
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => {
    const [request, setRequest] = useState<Confirmation | null>(null);
    return {
      confirm: setRequest,
      dialog: request
        ? createElement(
            'ConfirmDialog',
            { title: request.title, message: request.message },
            createElement('Button', {
              // eslint-disable-next-line no-literal-copy/no-literal-copy -- test-only label distinguishes the confirmation from the sheet CTA
              accessibilityLabel: `Confirm ${request.confirmLabel}`,
              onPress: () => {
                setRequest(null);
                request.onConfirm();
              },
            })
          )
        : null,
    };
  },
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: 'RadioGroup',
  radioItemA11y: ({
    label,
    checked,
    disabled,
  }: {
    label: string;
    checked: boolean;
    disabled: boolean;
  }) => ({
    accessibilityLabel: label,
    accessibilityState: { checked, disabled },
  }),
}));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  AlertTriangle: 'AlertTriangle',
  GitBranch: 'GitBranch',
  GitPullRequest: 'GitPullRequest',
  Lock: 'Lock',
  RotateCcw: 'RotateCcw',
  SearchX: 'SearchX',
  ServerCrash: 'ServerCrash',
  ShieldAlert: 'ShieldAlert',
  WifiOff: 'WifiOff',
  XCircle: 'XCircle',
}));
vi.mock('@/components/pr-review/pr-form-sheet-chrome', () => ({
  PrFormSheetHeader: 'PrFormSheetHeader',
  PrFormSheetFooter: 'PrFormSheetFooter',
  useFormSheetKeyboardVisible: () => false,
}));
vi.mock('@/components/pr-review/pr-review-reconnect-notice', () => ({
  PrReviewReconnectNotice: 'PrReviewReconnectNotice',
}));
// The shared error state (`QueryError` → `EmptyState`) and its action read
// these tokens; the suite does not assert their values.
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    destructive: '#B0483A',
    foreground: '#000000',
    ink2: '#3C382F',
    mutedForeground: '#000000',
    primaryForeground: '#FFFFFF',
  }),
  useMutedDisabledInk: () => '#6F6A61',
}));
// The delete-branch row is a PreferenceRow, whose pending state draws the
// shared ActivityIndicator; that reads the reduced-motion policy, which loads
// `expo-battery` and with it the Expo runtime Node has no `__DEV__` for.
vi.mock('@/lib/a11y/motion', () => ({ useMotionPolicy: () => ({ reducedMotion: false }) }));
