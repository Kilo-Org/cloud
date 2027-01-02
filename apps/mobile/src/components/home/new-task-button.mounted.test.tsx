import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createNewSessionNavigationHarness,
  describeSharedNewSessionNavigationCases,
} from '@/components/agents/new-session-navigation.mounted.test-helpers';
import { NewTaskButton } from '@/components/home/new-task-button';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ Plus: 'Plus' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    primaryForeground: '#FFFFFF',
  }),
}));

const harness = createNewSessionNavigationHarness({
  component: NewTaskButton,
  entryType: 'Button',
  entryLabel: 'entry button',
  pressSubject: 'New task entry',
});

beforeEach(harness.reset);
afterEach(harness.cleanup);

describe('NewTaskButton', () => {
  describeSharedNewSessionNavigationCases(harness);

  it('leaves the primary fill to the default variant and paints its ink', async () => {
    await harness.mount();

    // The mocked Button does not resolve variant classes, so this suite pins
    // the variant that supplies the fill; the Button suite pins its `bg-primary`.
    expect(harness.entry().props.variant).toBe('default');
    expect(String(harness.nodesOfType('Text')[0]?.props.className)).toContain(
      'text-primary-foreground'
    );
    expect(harness.nodesOfType('Plus')[0]?.props.color).toBe('#FFFFFF');
  });
});
