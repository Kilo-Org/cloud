import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import ByokPriorityFixtureRoute from './byok-priority-fixture';

const params = vi.hoisted((): { state?: string | string[] } => ({}));

vi.mock('expo-router', () => ({
  Redirect: 'Redirect',
  useLocalSearchParams: () => params,
}));

vi.mock('react-native', () => ({ View: 'View' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'ScrollView' }));
vi.mock('@/components/account/provider-key-row', () => ({
  ProviderKeyRow: 'ProviderKeyRow',
}));

const FIXTURE_STATES = ['personal', 'org-read-only', 'single'] as const;

let mounted: ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    mounted = TestRenderer.create(<ByokPriorityFixtureRoute />);
  });
  if (!mounted) {
    throw new Error('byok priority fixture route did not mount');
  }
  return mounted;
}

function rows(renderer: ReactTestRenderer) {
  return renderer.root.findAllByType('ProviderKeyRow').map(row => row.props);
}

beforeEach(() => {
  params.state = undefined;
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.unstubAllGlobals();
});

describe('BYOK priority fixture route', () => {
  it.each([...FIXTURE_STATES, undefined, 'unrecognized'])(
    'redirects release builds to login for state %s without mounting rows',
    state => {
      vi.stubGlobal('__DEV__', false);
      params.state = state;

      const renderer = mount();

      expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
      expect(renderer.root.findAllByType('ProviderKeyRow')).toEqual([]);
    }
  );

  it('shows reorderable personal keys with both directions enabled at the boundaries', () => {
    params.state = 'personal';

    const renderer = mount();
    const props = rows(renderer);

    expect(renderer.root.findAllByType('Redirect')).toEqual([]);
    expect(props.map(row => [row.priorityPosition, row.priorityCount])).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(props.every(row => row.canEdit === true)).toBe(true);
    expect(props.every(row => typeof row.onMoveUp === 'function')).toBe(true);
    expect(props.every(row => typeof row.onMoveDown === 'function')).toBe(true);
  });

  it('shows organization priority rows read-only with an explanation', () => {
    params.state = 'org-read-only';

    const renderer = mount();
    const props = rows(renderer);

    expect(props.map(row => [row.priorityPosition, row.priorityCount])).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(props.every(row => row.canEdit === false)).toBe(true);
    expect(renderer.root.findAllByType('Text').map(node => node.props.children)).toContain(
      'profile.providerKeys.viewOnly'
    );
  });

  it('shows a single key without a second priority slot', () => {
    params.state = 'single';

    const props = rows(mount());

    expect(props.map(row => [row.priorityPosition, row.priorityCount])).toEqual([[1, 1]]);
  });

  it('falls back to the personal state for an unrecognized state', () => {
    params.state = 'unknown';

    const props = rows(mount());

    expect(props).toHaveLength(2);
    expect(props.every(row => row.canEdit === true)).toBe(true);
  });
});
