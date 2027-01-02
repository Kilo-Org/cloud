import { type ReactElement } from 'react';
import { afterEach, beforeEach, describe, vi } from 'vitest';

import {
  createNewSessionNavigationHarness,
  describeSharedNewSessionNavigationCases,
} from '@/components/agents/new-session-navigation.mounted.test-helpers';
import { LiveSessionListEmptyState } from '@/components/agents/live-session-list-empty-state';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ Bot: 'Bot', Plus: 'Plus' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ primaryForeground: '#FFFFFF' }),
}));
// The empty state's chrome is not this suite's subject: it renders the action
// the clear region carries, which is the New session entry under test.
vi.mock('@/components/empty-state', () => ({
  StateAction: 'StateAction',
  EmptyState: ({ action }: { action?: ReactElement }) => action ?? null,
}));

const harness = createNewSessionNavigationHarness({
  component: LiveSessionListEmptyState,
  entryType: 'StateAction',
  entryLabel: 'New session action',
  pressSubject: 'New session action',
});

beforeEach(harness.reset);
afterEach(harness.cleanup);

describe('LiveSessionListEmptyState', () => {
  describeSharedNewSessionNavigationCases(harness);
});
