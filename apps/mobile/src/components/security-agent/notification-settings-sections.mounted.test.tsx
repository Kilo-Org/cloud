// The personal notification settings screen titles each of its two switches
// after the notification it turns on ("Email me about new findings", "Email me
// about SLA warnings"), so a section heading above a single switch only restates
// it. The organization screen titles both switches "Email organization owners",
// so a heading is the only thing that tells the two of them apart.

import { SECURITY_SEVERITIES } from '@kilocode/app-shared/security-agent';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PillGroup } from '@/components/security-agent/settings-pill-group';
import { Section } from '@/components/ui/section';
import { i18n } from '@/i18n';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { act, TestRenderer } from '@/test/renderer';

import { NotificationSettingsScreen } from './notification-settings-screen';

vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000000' }));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  Pressable: 'Pressable',
  Switch: 'Switch',
  Platform: { OS: 'android' },
  useColorScheme: () => 'light',
  Alert: { alert: vi.fn() },
  I18nManager: { isRTL: false },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  useNavigation: () => ({
    dispatch: vi.fn(),
    goBack: vi.fn(),
    // `useSettledReplace` hears the navigator's transition events; this suite's
    // config is enabled, so the bounce never dispatches.
    addListener: () => () => undefined,
  }),
  usePreventRemove: () => undefined,
  // The screen's disabled-config redirect only runs on focus, and the config
  // these cases mount is enabled, so it never redirects here.
  useFocusEffect: () => undefined,
}));
vi.mock('sonner-native', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/haptics', () => ({ selectionHaptic: () => undefined }));
vi.mock('@/components/ui/icons', () => ({ Bell: 'Bell', Check: 'Check', Clock3: 'Clock3' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useMutedDisabledInk: () => '#fff',
  useThemeColors: () => ({
    mutedForeground: '#000',
    primaryForeground: '#fff',
    primary: '#00f',
  }),
}));
const loadedConfig: Record<string, unknown> = {
  isEnabled: true,
  newFindingNotificationsEnabled: true,
  newFindingNotificationMinSeverity: 'high',
  slaNotificationsEnabled: true,
  slaNotificationMinSeverity: 'medium',
  slaNotificationWarningDays: 7,
};

const config = vi.hoisted(() => ({
  data: null as Record<string, unknown> | null,
  isLoading: false,
  isError: false,
  isPending: false,
  fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
  error: null as unknown,
  refetch: vi.fn(),
}));
const platformError = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));

vi.mock('@/lib/hooks/use-security-agent', () => ({
  useSecurityAgentCapability: () => ({
    canManage: true,
    status: 'allowed',
    isLoading: false,
    isFetching: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useSecurityAgentConfig: () => config,
  useSaveSecurityAgentConfig: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useTrackSecurityAgentInteraction: () => ({ mutate: vi.fn() }),
}));
vi.mock('@rn-primitives/dialog', () => ({
  Action: 'AlertDialog.Action',
  Cancel: 'AlertDialog.Cancel',
  Content: 'AlertDialog.Content',
  Description: 'AlertDialog.Description',
  Overlay: 'AlertDialog.Overlay',
  Portal: 'AlertDialog.Portal',
  Root: 'AlertDialog.Root',
  Title: 'AlertDialog.Title',
}));
vi.mock('@/components/destructive-confirm-dialog', () => ({
  DestructiveConfirmDialog: () => null,
}));
vi.mock('@/components/ui/input', () => ({ Input: 'Input' }));
// `PreferenceRow` puts its busy spinner in the row's tile; the shared
// indicator reaches the reduced-motion policy (expo-battery, reanimated), so
// the row's graph needs it stubbed to load under the test renderer.
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: () => null }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: (props: { children?: unknown }) => props.children ?? null,
  radioItemA11y: ({
    label,
    checked,
    disabled,
  }: {
    label: string;
    checked: boolean;
    disabled: boolean;
  }) => ({
    accessibilityRole: 'radio',
    accessibilityLabel: label,
    accessibilityState: { checked, disabled, busy: false },
  }),
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/platform-error-screen', () => ({
  PlatformErrorScreen: (props: Record<string, unknown>) => {
    platformError.props = props;
    return null;
  },
}));
vi.mock('@/components/security-agent/settings-save-button', () => ({
  SettingsSaveButton: () => null,
}));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));

const PERSONAL_SCOPE = 'personal';
const ORGANIZATION_SCOPE = '00000000-0000-4000-8000-000000000001';

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

beforeEach(() => {
  config.data = loadedConfig;
  config.isError = false;
  config.fetchStatus = 'idle';
  config.isPending = false;
  config.error = null;
  platformError.props = null;
});

afterEach(() => {
  act(() => {
    renderer?.unmount();
  });
  renderer = undefined;
});

function mount(scope: string): TestRenderer.ReactTestRenderer {
  act(() => {
    renderer = TestRenderer.create(createElement(NotificationSettingsScreen, { scope }));
  });
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

/**
 * The section headings the tree paints, in order. A switch's accessible label
 * is composed from the same strings on separate lines, so it cannot stand in
 * for the heading itself.
 */
function sectionHeadings(screen: TestRenderer.ReactTestRenderer): string[] {
  const sectionKeys = new Set([
    i18n.t('securityAgent.notifications.newFindingSection'),
    i18n.t('securityAgent.notifications.slaSection'),
  ]);
  return screen.root
    .findAllByType('Text')
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string' && sectionKeys.has(child));
}

describe('personal scope', () => {
  it('offers the shared security severities in contract order', () => {
    const screen = mount(PERSONAL_SCOPE);
    const [picker] = screen.root.findAllByType(PillGroup);
    if (!picker) {
      throw new Error('severity picker was not rendered');
    }
    const options = picker.props.options as readonly { value: string; label: string }[];

    expect(options.map(option => option.value)).toEqual([...SECURITY_SEVERITIES]);
    expect(options).toEqual([
      { value: 'critical', label: i18n.t('common.critical') },
      { value: 'high', label: i18n.t('securityAgent.filter.severityHigh') },
      { value: 'medium', label: i18n.t('securityAgent.filter.severityMedium') },
      { value: 'low', label: i18n.t('securityAgent.filter.severityLow') },
    ]);
  });

  it('titles each switch after its notification and shows no section heading', () => {
    const screen = mount(PERSONAL_SCOPE);
    const copy = screen.root.findAllByType('Text').map(node => node.props.children);

    expect(copy).toContain(i18n.t('securityAgent.notifications.newFindingPersonalTitle'));
    expect(copy).toContain(i18n.t('securityAgent.notifications.slaPersonalTitle'));
    expect(sectionHeadings(screen)).toEqual([]);
  });

  it('separates the two switch groups by the section gap', () => {
    const screen = mount(PERSONAL_SCOPE);

    // One contract body for every scope: the 21pt section gap separates the two
    // switch groups, while the blocks inside one section sit 10.5pt apart.
    expect(screen.root.findByType('TabScreenScrollView').props.contentContainerClassName).toBe(
      SCREEN_BODY_CLASS
    );
    // Each switch is its own `Section`; the severity pickers add their own, so
    // only the sections that hold a switch count here.
    const switchSections = screen.root
      .findAllByType(Section)
      .filter(section => section.findAllByType('Switch').length > 0);
    expect(switchSections).toHaveLength(2);
  });
});

describe('organization scope', () => {
  it('heads each switch with its notification section, because both read the same recipient', () => {
    const screen = mount(ORGANIZATION_SCOPE);
    const names = screen.root.findAllByType('Switch').map(node => node.props.accessibilityLabel);

    expect(names).toHaveLength(2);
    expect(names[0]).toContain(i18n.t('securityAgent.notifications.newFindingSection'));
    expect(names[1]).toContain(i18n.t('securityAgent.notifications.slaSection'));
    expect(names[1]).not.toContain(i18n.t('securityAgent.notifications.newFindingSection'));
    expect(sectionHeadings(screen)).toEqual([
      i18n.t('securityAgent.notifications.newFindingSection'),
      i18n.t('securityAgent.notifications.slaSection'),
    ]);
  });

  it('keeps the standard group gap, next to its headings', () => {
    const screen = mount(ORGANIZATION_SCOPE);

    // The same contract body the personal scope uses: a labelled section adds
    // its eyebrow, not a different inset or gap.
    expect(screen.root.findByType('TabScreenScrollView').props.contentContainerClassName).toBe(
      SCREEN_BODY_CLASS
    );
  });
});

describe('config load failure', () => {
  beforeEach(() => {
    config.data = null;
    config.isError = true;
    config.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    platformError.props = null;
  });

  afterEach(() => {
    config.data = loadedConfig;
    config.isError = false;
    config.error = null;
    platformError.props = null;
  });

  it('titles the failure with the screen and leaves the description to the variant', () => {
    mount(ORGANIZATION_SCOPE);

    const error = platformError.props;
    if (!error) {
      throw new Error('failed first read did not render the failure screen');
    }
    // The failed read is named once, in the error's own title. A message here
    // would repeat the same words above the variant's cause.
    expect(error.errorTitle).toBe(i18n.t('securityAgent.notifications.couldNotLoad'));
    expect(error.message).toBeUndefined();
    expect(error.variant).toBe('server');
  });
});
