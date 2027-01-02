import { afterEach, beforeEach, describe, vi } from 'vitest';

import {
  createNewSessionNavigationHarness,
  describeSharedNewSessionNavigationCases,
} from '@/components/agents/new-session-navigation.mounted.test-helpers';
import { SessionListFab } from '@/components/agents/session-list-fab';

vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/icons', () => ({ Plus: 'Plus' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ primaryForeground: '#FFFFFF' }),
}));

const harness = createNewSessionNavigationHarness({
  component: SessionListFab,
  entryType: 'Pressable',
  entryLabel: 'New session action',
  pressSubject: 'New session action',
  extraProps: () => ({ style: undefined }),
});

beforeEach(harness.reset);
afterEach(harness.cleanup);

describe('SessionListFab', () => {
  describeSharedNewSessionNavigationCases(harness);
});
