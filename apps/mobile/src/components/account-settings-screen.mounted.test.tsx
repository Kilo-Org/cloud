/* eslint-disable max-lines -- the reconnect entry shares the mounted account settings fixtures */
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { i18n } from '@/i18n';
import { AccountSettingsScreen } from '@/components/account-settings-screen';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { PREFERENCE_SETTINGS_SOURCES } from '@/lib/settings-search/preference-sources';
import { renderWithProviders } from '@/test/render-with-providers';
import type * as ReactQuery from '@tanstack/react-query';

const push = vi.hoisted(() => vi.fn());
const setLanguagePickerBridge = vi.hoisted(() => vi.fn());
const confirm = vi.hoisted(() => vi.fn());
const signOutWeb = vi.hoisted(() => vi.fn());
const reconnectError = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
const connection = vi.hoisted(() => ({
  enabled: false,
  token: undefined as string | undefined,
  reconnect: vi.fn(),
}));
vi.mock('@/lib/auth/token-issuer', () => ({
  get MOBILE_GUIDED_RECONNECT() {
    return connection.enabled;
  },
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    token: connection.token,
    isSigningOut: false,
    reconnectWithUts: connection.reconnect,
  }),
}));
// The signed-in account read: a test flips one field to reach the state it
// exercises, and the default is the resolved account every other case sees.
const currentUser = vi.hoisted(() => ({
  isLoading: false,
  isFetchError: false,
  refetch: vi.fn(),
}));

vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push }),
}));
// The picker rows push through the guarded hook; the plain rows keep `useRouter`,
// so both resolve to the same spy and the assertions observe one call each.
vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => push,
}));
vi.mock('@/components/ui/icons', () => ({
  Ban: 'Ban',
  Cpu: 'Cpu',
  FileText: 'FileText',
  Flag: 'Flag',
  Globe: 'Globe',
  KeyRound: 'KeyRound',
  Lock: 'Lock',
  Shield: 'Shield',
  Smartphone: 'Smartphone',
  UserRound: 'UserRound',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/settings-search/settings-target', () => ({
  SettingsSearchScrollView: 'ScrollView',
  SettingsTarget: 'SettingsTarget',
}));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/directional-icons', () => ({ DirectionalLogOut: 'DirectionalLogOut' }));
vi.mock('@/lib/auth/push-registration-reconciliation', () => ({
  attemptPushRegistrationReconciliation: vi.fn(),
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({
    userId: 'user-1',
    isLoading: currentUser.isLoading,
    isFetchError: currentUser.isFetchError,
    refetch: currentUser.refetch,
  }),
}));
vi.mock('@/lib/hooks/use-language-preference', () => ({
  getResolvedLanguage: () => 'en',
  useLanguagePreference: () => ({ preference: 'device', hasLoaded: true }),
}));
vi.mock('@/lib/picker-bridge', () => ({
  setLanguagePickerBridge,
}));
vi.mock('@/lib/hooks/use-trusted-hosts', () => ({
  useTrustedHosts: () => ({ trustedHosts: [], hasLoaded: true }),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: reconnectError },
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm, dialog: null }),
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  // QueryClientProvider stays real so renderWithProviders keeps working; only the
  // mutation is replaced, so the row's action can be observed without a server.
  const actual = await importOriginal<typeof ReactQuery>();
  return { ...actual, useMutation: () => ({ mutate: signOutWeb, isPending: false }) };
});
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: { signOutBrowserSessions: { mutationOptions: (options: unknown) => options } },
  }),
}));

async function mountAccount(settingsTarget?: string): Promise<ReactTestRenderer> {
  const view = await renderWithProviders(<AccountSettingsScreen settingsTarget={settingsTarget} />);
  onTestFinished(view.unmount);
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  return view.renderer;
}
function findConfigureRows(renderer: ReactTestRenderer) {
  return renderer.root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'ConfigureRow'
  );
}
function findConfigureRow(renderer: ReactTestRenderer, title: string) {
  const row = findConfigureRows(renderer).find(item => item.props.title === title);
  if (!row) {
    throw new Error(`ConfigureRow for ${title} not found`);
  }
  return row;
}
function findStateNodes(renderer: ReactTestRenderer, type: 'QueryError' | 'RowSkeleton') {
  return renderer.root.findAll(node => String(node.type) === type);
}
function settingsTargetAncestors(node: ReactTestInstance): ReactTestInstance[] {
  const ancestors: ReactTestInstance[] = [];
  for (let parent = node.parent; parent !== null; parent = parent.parent) {
    if (String(parent.type) === 'SettingsTarget') {
      ancestors.push(parent);
    }
  }
  return ancestors;
}

// The test renderer types host props as `unknown`; this names the one shape the
// mocked wrapper receives.
type SettingsTargetProps = { item: { id: string } };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  currentUser.isLoading = false;
  currentUser.isFetchError = false;
  connection.enabled = false;
  connection.token = undefined;
});

describe('AccountSettingsScreen', () => {
  it('offers reconnect only for opted-in incumbent sessions and starts it on press', async () => {
    const title = i18n.t('login.reconnectThisAccount');
    connection.token = 'fixture-incumbent';
    const disabled = await mountAccount();
    expect(findConfigureRows(disabled).some(row => row.props.title === title)).toBe(false);

    connection.enabled = true;
    connection.token = undefined;
    const managed = await mountAccount();
    expect(findConfigureRows(managed).some(row => row.props.title === title)).toBe(false);

    connection.token = 'fixture-incumbent';
    connection.reconnect.mockResolvedValue(undefined);
    const incumbent = await mountAccount();
    await act(async () => {
      (findConfigureRow(incumbent, title).props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(connection.reconnect).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
  });

  it('keeps the browser hint stable in progress and offers a retry after a wrong browser account', async () => {
    connection.enabled = true;
    connection.token = 'fixture-incumbent';
    const attempt = Promise.withResolvers<undefined>();
    connection.reconnect.mockReturnValueOnce(attempt.promise).mockResolvedValueOnce(undefined);
    const renderer = await mountAccount();
    const title = i18n.t('login.reconnectThisAccount');
    const browserHint: unknown = findConfigureRow(renderer, title).props.subtitle;
    const press = findConfigureRow(renderer, title).props.onPress as () => void;
    act(() => {
      press();
    });
    expect(findConfigureRow(renderer, title).props).toMatchObject({
      disabled: true,
      subtitle: browserHint,
      trailing: { props: { animating: true } },
    });
    await act(async () => {
      attempt.reject(new MobileUtsError('account_mismatch'));
      await Promise.resolve();
    });
    expect(reconnectError).toHaveBeenCalledWith(
      expect.stringMatching(/clear the cookies for the Kilo sign-in site/i)
    );
    expect(findConfigureRow(renderer, title).props).toMatchObject({
      disabled: false,
      subtitle: browserHint,
    });
    await act(async () => {
      press();
      await Promise.resolve();
    });
    expect(connection.reconnect).toHaveBeenCalledTimes(2);
    expect(reconnectError).toHaveBeenCalledTimes(1);
  });

  it('renders the Language, Trusted hosts, Passkeys, and Device sessions rows', async () => {
    const renderer = await mountAccount();

    const language = findConfigureRow(renderer, 'Language');
    expect(language.props).toMatchObject({ icon: 'Globe', subtitle: 'Device · English' });
    expect(findConfigureRow(renderer, 'Trusted hosts')).toBeDefined();
    expect(findConfigureRow(renderer, 'Passkeys').props).toMatchObject({
      icon: 'KeyRound',
      subtitle: 'Sign in without a password',
    });
    expect(findConfigureRow(renderer, 'Device sessions')).toBeDefined();
  });

  it('opens the app language picker from the Language row', async () => {
    const renderer = await mountAccount();

    act(() => {
      (findConfigureRow(renderer, 'Language').props.onPress as () => void)();
    });

    expect(push).toHaveBeenCalledWith('/(app)/language-picker');
    expect(setLanguagePickerBridge).toHaveBeenCalledTimes(1);
    expect(setLanguagePickerBridge).toHaveBeenCalledWith({
      onApplied: expect.any(Function),
    });
  });

  it('opens trusted hosts, passkeys, and device sessions from their rows', async () => {
    const renderer = await mountAccount();

    act(() => {
      (findConfigureRow(renderer, 'Trusted hosts').props.onPress as () => void)();
    });
    expect(push).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/trusted-hosts');

    act(() => {
      (findConfigureRow(renderer, 'Passkeys').props.onPress as () => void)();
    });
    expect(push).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/passkeys');

    act(() => {
      (findConfigureRow(renderer, 'Device sessions').props.onPress as () => void)();
    });
    expect(push).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/device-sessions');
  });

  it('opens the account surfaces the web already had', async () => {
    const renderer = await mountAccount();

    const destinations = [
      ['Edit profile', '/(app)/(tabs)/(3_profile)/profile-edit'],
      ['Sign-in methods', '/(app)/(tabs)/(3_profile)/login-methods'],
      ['Provider keys', '/(app)/(tabs)/(3_profile)/provider-keys'],
      ['Your data', '/(app)/(tabs)/(3_profile)/data-export'],
      ['Blocked and muted people', '/(app)/(tabs)/(3_profile)/blocked-people'],
    ] as const;

    for (const [title, href] of destinations) {
      act(() => {
        (findConfigureRow(renderer, title).props.onPress as () => void)();
      });
      expect(push).toHaveBeenCalledWith(href);
    }
  });

  it('opens the reports this reader filed from the Reports row', async () => {
    const renderer = await mountAccount();

    const reports = findConfigureRow(renderer, 'Reports');
    expect(reports.props).toMatchObject({ icon: 'Flag' });

    act(() => {
      (reports.props.onPress as () => void)();
    });
    expect(push).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/report-receipts');
  });

  it('asks before revoking every web session', async () => {
    const renderer = await mountAccount();

    act(() => {
      (findConfigureRow(renderer, 'Sign out of all web sessions').props.onPress as () => void)();
    });

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Sign out of all web sessions?',
        confirmLabel: 'Sign out',
        onConfirm: expect.any(Function),
      })
    );
    expect(signOutWeb).not.toHaveBeenCalled();

    const asked = confirm.mock.calls.at(-1)?.[0] as { onConfirm: () => void } | undefined;
    if (!asked) {
      throw new Error('missing confirmation dialog');
    }
    act(() => {
      asked.onConfirm();
    });
    expect(signOutWeb).toHaveBeenCalledTimes(1);
  });

  it('reserves the rows with skeletons while the account read is pending', async () => {
    currentUser.isLoading = true;
    const renderer = await mountAccount();

    expect(findConfigureRows(renderer)).toEqual([]);
    expect(findStateNodes(renderer, 'RowSkeleton').length).toBeGreaterThan(0);
  });

  it('offers a failed account read a retry in place of the rows', async () => {
    currentUser.isFetchError = true;
    const renderer = await mountAccount();

    expect(findConfigureRows(renderer)).toEqual([]);
    const [retry] = findStateNodes(renderer, 'QueryError');
    if (!retry) {
      throw new Error('missing retry state');
    }

    act(() => {
      (retry.props.onRetry as () => void)();
    });
    expect(currentUser.refetch).toHaveBeenCalledTimes(1);
  });

  it('renders the rows and neither state once the account read resolves', async () => {
    const renderer = await mountAccount();

    expect(findConfigureRows(renderer).map(row => row.props.title)).toEqual([
      'Edit profile',
      'Sign-in methods',
      'Language',
      'Trusted hosts',
      'Passkeys',
      'Provider keys',
      'Your data',
      'Blocked and muted people',
      'Reports',
      'Device sessions',
      'Sign out of all web sessions',
    ]);
    expect(findStateNodes(renderer, 'QueryError')).toEqual([]);
    expect(findStateNodes(renderer, 'RowSkeleton')).toEqual([]);
  });

  it('wraps every rendered row in the search target its source publishes', async () => {
    const renderer = await mountAccount();
    const source = PREFERENCE_SETTINGS_SOURCES.find(
      candidate => candidate.path === '/(app)/(tabs)/(3_profile)/account'
    );
    if (!source) {
      throw new Error('account settings source missing');
    }

    const rows = findConfigureRows(renderer);
    expect(rows.map(renderedRow => String(renderedRow.props.title))).toEqual(
      source.settings.map(setting => i18n.t(setting.label))
    );

    // Each real row names the definition the index publishes. A row added
    // without its SettingsTarget has no ancestor and fails here even though a
    // flattened id list would still match.
    const sourceByLabel = new Map(
      source.settings.map(setting => [i18n.t(setting.label), setting] as const)
    );
    for (const renderedRow of rows) {
      const title = String(renderedRow.props.title);
      const [target] = settingsTargetAncestors(renderedRow);
      expect(target, `"${title}" renders without a SettingsTarget`).toBeDefined();
      expect(target?.props.item).toBe(sourceByLabel.get(title));
    }

    expect(sourceByLabel.get(i18n.t('profile.signOutWeb.title'))?.id).toBe(
      'account.browser-sign-out'
    );
  });

  it('reveals the browser sign-out row without asking or revoking sessions', async () => {
    // A search result only reveals its row; the mutation stays behind the
    // row's own confirmation dialog.
    const renderer = await mountAccount('account.browser-sign-out');

    expect(confirm).not.toHaveBeenCalled();
    expect(signOutWeb).not.toHaveBeenCalled();
    const signOutRow = findConfigureRow(renderer, i18n.t('profile.signOutWeb.title'));
    const [target] = settingsTargetAncestors(signOutRow);
    const targetProps = target?.props as SettingsTargetProps | undefined;
    expect(targetProps?.item.id).toBe('account.browser-sign-out');
    expect(target?.props.onPress).toBeUndefined();
  });
});
