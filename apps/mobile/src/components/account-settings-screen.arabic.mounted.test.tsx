import { act, type ReactTestRenderer } from '@/test/renderer';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReactQuery from '@tanstack/react-query';

import { i18n } from '@/i18n';
import { AccountSettingsScreen } from '@/components/account-settings-screen';
import { renderWithProviders } from '@/test/render-with-providers';

/**
 * Arabic-render regression check for the Account settings screen.
 *
 * An explorer capture named `account-settings-arabic` reported the screen as
 * blank with no title, rows, or tab bar. The screen's own render path has no
 * language or direction branch, so this test pins the Arabic output: the header
 * title and every row title must come from the Arabic catalog, and the
 * Language row must name the active language in Arabic.
 */

const push = vi.hoisted(() => vi.fn());
const setLanguagePickerBridge = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000001' }));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push }),
}));
// The Language row opens the picker through the guarded hook, so the push spy is
// what both the router mock and the hook mock return.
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
  Monitor: 'Monitor',
  Shield: 'Shield',
  Smartphone: 'Smartphone',
  UserRound: 'UserRound',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/settings-search/settings-target', () => ({
  SettingsSearchScrollView: 'ScrollView',
  SettingsTarget: 'SettingsTarget',
}));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/directional-icons', () => ({ DirectionalLogOut: 'DirectionalLogOut' }));
vi.mock('@/lib/app-shell-handoff', () => ({ openAppShellHandoff: vi.fn() }));
vi.mock('@/lib/auth/push-registration-reconciliation', () => ({
  attemptPushRegistrationReconciliation: vi.fn(),
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1' }),
}));
vi.mock('@/lib/hooks/use-language-preference', () => ({
  getResolvedLanguage: () => 'ar',
  useLanguagePreference: () => ({ preference: 'ar', hasLoaded: true }),
}));
vi.mock('@/lib/picker-bridge', () => ({
  setLanguagePickerBridge,
}));
vi.mock('@/lib/hooks/use-trusted-hosts', () => ({
  useTrustedHosts: () => ({ trustedHosts: [], hasLoaded: true }),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: { signOutBrowserSessions: { mutationOptions: (options: unknown) => options } },
  }),
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  // QueryClientProvider stays real so renderWithProviders keeps working; only the
  // mutation is replaced, so the row's action is never sent.
  const actual = await importOriginal<typeof ReactQuery>();
  return { ...actual, useMutation: () => ({ mutate: vi.fn(), isPending: false }) };
});

let view: Awaited<ReturnType<typeof renderWithProviders>> | undefined = undefined;
async function mountAccount(): Promise<ReactTestRenderer> {
  view = await renderWithProviders(<AccountSettingsScreen />);
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  return view.renderer;
}
function findConfigureRow(renderer: ReactTestRenderer, title: string) {
  const rows = renderer.root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'ConfigureRow'
  );
  const row = rows.find(item => item.props.title === title);
  if (!row) {
    throw new Error(`ConfigureRow for ${title} not found`);
  }
  return row;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
});

afterAll(async () => {
  await i18n.changeLanguage('en');
});

describe('AccountSettingsScreen in Arabic', () => {
  it('renders the Arabic header title and row titles', async () => {
    await i18n.changeLanguage('ar');

    const renderer = await mountAccount();

    expect(renderer.root.findByType('ScreenHeader').props.title).toBe('الحساب');
    expect(findConfigureRow(renderer, 'اللغة').props).toMatchObject({ subtitle: 'العربية' });
    expect(findConfigureRow(renderer, 'المضيفون الموثوقون')).toBeDefined();
    expect(findConfigureRow(renderer, 'مفاتيح المرور').props).toMatchObject({
      subtitle: 'سجّل الدخول بدون كلمة مرور',
    });
    expect(findConfigureRow(renderer, 'جلسات الأجهزة')).toBeDefined();
    expect(findConfigureRow(renderer, i18n.t('profile.personalAccessTokens.title'))).toBeDefined();
    expect(findConfigureRow(renderer, i18n.t('profile.signedInDevices.title'))).toBeDefined();
  });

  it('still opens the language picker from the Arabic Language row', async () => {
    await i18n.changeLanguage('ar');

    const renderer = await mountAccount();

    act(() => {
      (findConfigureRow(renderer, 'اللغة').props.onPress as () => void)();
    });

    expect(push).toHaveBeenCalledWith('/(app)/language-picker');
    expect(setLanguagePickerBridge).toHaveBeenCalledTimes(1);
  });
});
