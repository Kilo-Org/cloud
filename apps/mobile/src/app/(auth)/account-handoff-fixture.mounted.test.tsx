import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { i18n } from '@/i18n';

import AccountHandoffFixtureRoute from './account-handoff-fixture';

const openAppShellHandoff = vi.hoisted(() => vi.fn());

vi.mock('expo-router', () => ({ Redirect: 'Redirect' }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/settings-search/settings-target', () => ({
  SettingsSearchScrollView: 'ScrollView',
  SettingsTarget: 'SettingsTarget',
}));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/icons', () => ({ KeyRound: 'KeyRound', Monitor: 'Monitor' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/lib/app-shell-handoff', () => ({ openAppShellHandoff }));

let mounted: ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    mounted = TestRenderer.create(<AccountHandoffFixtureRoute />);
  });
  if (!mounted) {
    throw new Error('account handoff fixture route did not mount');
  }
  return mounted;
}

function findRow(renderer: ReactTestRenderer, title: string) {
  const row = renderer.root
    .findAll(node => String(node.type) === 'ConfigureRow')
    .find(item => item.props.title === title);
  if (!row) {
    throw new Error(`ConfigureRow for ${title} not found`);
  }
  return row;
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.unstubAllGlobals();
});

describe('account handoff fixture route', () => {
  it('redirects release builds to login without mounting the fixture', () => {
    vi.stubGlobal('__DEV__', false);

    const renderer = mount();

    expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
    expect(renderer.root.findAllByType('ConfigureRow')).toEqual([]);
  });

  it('renders the account handoff rows and opens their app-shell pages', () => {
    const renderer = mount();

    const rows = [
      {
        title: i18n.t('profile.personalAccessTokens.title'),
        subtitle: i18n.t('profile.personalAccessTokens.rowSubtitle'),
        icon: 'KeyRound',
        page: 'personal-access-tokens',
      },
      {
        title: i18n.t('profile.signedInDevices.title'),
        subtitle: i18n.t('profile.signedInDevices.rowSubtitle'),
        icon: 'Monitor',
        page: 'signed-in-devices',
      },
    ] as const;

    for (const { title, subtitle, icon, page } of rows) {
      const row = findRow(renderer, title);
      expect(row.props).toMatchObject({ icon, subtitle });
      act(() => {
        (row.props.onPress as () => void)();
      });
      expect(openAppShellHandoff).toHaveBeenLastCalledWith(
        { page },
        { label: title, retryOnError: true }
      );
    }
  });
});
