import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import ServiceAccountsFixtureRoute from '../../app/(auth)/service-accounts-fixture';

const params = vi.hoisted((): { state?: string } => ({}));

vi.mock('expo-router', () => ({
  Redirect: 'Redirect',
  useLocalSearchParams: () => params,
}));

vi.mock('@/components/organization/service-accounts-screen', () => ({
  ServiceAccountsListView: 'ServiceAccountsListView',
}));

vi.mock('@/components/organization/service-account-form', () => ({
  ServiceAccountFormView: 'ServiceAccountFormView',
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/icons', () => ({ Plus: 'Plus' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000' }),
}));

let mounted: ReactTestRenderer | undefined = undefined;

function mount(): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(createElement(ServiceAccountsFixtureRoute));
  });
  if (!mounted) {
    throw new Error('service accounts fixture did not mount');
  }
  return mounted;
}

beforeEach(() => {
  params.state = undefined;
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.unstubAllGlobals();
});

describe('service accounts fixture route', () => {
  it('redirects release builds to login without mounting the fixture', () => {
    vi.stubGlobal('__DEV__', false);
    params.state = 'happy';

    const renderer = mount();

    expect(renderer.root.findByType('Redirect').props.href).toBe('/(auth)/login');
    expect(renderer.root.findAllByType('ServiceAccountsListView')).toEqual([]);
    expect(renderer.root.findAllByType('ServiceAccountFormView')).toEqual([]);
  });

  it('renders the loading state as a still skeleton without a live Skeleton owner', () => {
    vi.stubGlobal('__DEV__', true);
    params.state = 'loading';

    const renderer = mount();

    expect(
      renderer.root.findByProps({ testID: 'service-accounts-fixture-loading' }).props.testID
    ).toBe('service-accounts-fixture-loading');
    expect(renderer.root.findAllByType('ServiceAccountsListView')).toEqual([]);
    expect(renderer.root.findAllByType('RowGroup')).toHaveLength(2);
  });

  it.each([
    ['happy', 'happy'],
    ['empty', 'empty'],
    ['error', 'error'],
    ['permission-denied', 'permission-denied'],
  ] as const)('renders the %s list state', (state, expected) => {
    vi.stubGlobal('__DEV__', true);
    params.state = state;

    const renderer = mount();
    const view = renderer.root.findByType('ServiceAccountsListView');

    expect(view.props.state).toBe(expected);
    if (state === 'happy') {
      expect(view.props.accounts).toHaveLength(2);
    }
    if (state === 'error') {
      expect(view.props.error).toBeDefined();
    }
  });

  it('renders the create and edit form states with their field seeds', () => {
    vi.stubGlobal('__DEV__', true);
    params.state = 'form-create';
    const create = mount().root.findByType('ServiceAccountFormView');
    expect(create.props.title).toBe(i18n.t('organization.serviceAccounts.create'));
    expect(create.props.status).toBeUndefined();
    expect(create.props.onDelete).toBeUndefined();
    expect(create.props.initial).toMatchObject({ name: '', description: '' });

    mounted?.unmount();
    mounted = undefined;
    params.state = 'form-edit';
    const edit = mount().root.findByType('ServiceAccountFormView');
    expect(edit.props.title).toBe(i18n.t('organization.serviceAccounts.edit'));
    expect(edit.props.status).toBe('active');
    expect(typeof edit.props.onDelete).toBe('function');
    expect(typeof edit.props.onToggleStatus).toBe('function');
    expect(edit.props.initial).toMatchObject({
      name: 'CI Eval Runner',
      dailyLimit: '50',
      monthlyLimit: '1000',
    });
  });

  it('falls back to the happy list for an unknown development state', () => {
    vi.stubGlobal('__DEV__', true);
    params.state = 'unknown';

    const renderer = mount();
    expect(renderer.root.findByType('ServiceAccountsListView').props.state).toBe('happy');
  });
});
