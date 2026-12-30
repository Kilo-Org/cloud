import { createElement, Fragment, type ReactNode } from 'react';
import { vi } from 'vitest';

import type * as OrganizationsModule from '@kilocode/app-shared/organizations';
import '@/i18n';
import TabsLayout from '@/app/(app)/(tabs)/_layout';
import { AgentSessionListScreen } from './session-list-screen';
import { buildActiveSessionsTrayInput } from '@/lib/active-sessions-live';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { type ActiveSession } from '@/lib/hooks/use-agent-sessions';
import { LiveSessionAttentionProvider } from '@/lib/live-session-attention-context';

const organization = vi.hoisted(() => ({
  organizationId: null as string | null,
  isLoaded: true,
}));

const fetchSessions = vi.hoisted(() => vi.fn<() => Promise<{ sessions: ActiveSession[] }>>());
const attentionKv = vi.hoisted(() => ({
  getItem: vi.fn<() => Promise<string | null>>().mockResolvedValue(null),
  setItem: vi.fn().mockResolvedValue(undefined),
  listEntryValues: vi
    .fn<() => Promise<{ k: string; v: string; updatedAt: number }[]>>()
    .mockResolvedValue([]),
  setItems: vi.fn().mockResolvedValue(undefined),
  removeItems: vi.fn().mockResolvedValue(undefined),
  clearScope: vi.fn().mockResolvedValue(undefined),
}));
const routerNavigate = vi.hoisted(() => vi.fn());
// Mutable so a test can present a different route: the tabs layout reads these
// segments to decide whether a form sheet covers the tab's screen.
const segments = vi.hoisted(() => ({
  current: ['(app)', '(tabs)', '(0_home)'] as readonly string[],
}));
const secureStore = vi.hoisted(() => ({
  getItemAsync: vi.fn<() => Promise<string | null>>().mockResolvedValue(null),
  setItemAsync: vi.fn().mockResolvedValue(undefined),
  deleteItemAsync: vi.fn().mockResolvedValue(undefined),
}));

export { attentionKv, fetchSessions, organization, routerNavigate, secureStore, segments };

vi.mock('@/lib/persist/encrypted-kv', () => attentionKv);
vi.mock('@/lib/hooks/use-session-mutations', () => {
  const renameSession = vi.fn();
  return { useSessionMutations: () => ({ renameSession }) };
});
vi.mock('@/lib/trpc', () => {
  const trpc = {
    activeSessions: {
      list: {
        queryKey: (input: unknown) => [['activeSessions', 'list'], { input, type: 'query' }],
        queryOptions: (input: unknown, options: object) => ({
          queryKey: [['activeSessions', 'list'], { input, type: 'query' }],
          queryFn: fetchSessions,
          ...options,
        }),
      },
    },
  };
  return { useTRPC: () => trpc };
});
vi.mock('@/lib/active-sessions-live-sync', () => ({
  refreshActiveSessionsNow: vi.fn().mockResolvedValue(false),
  refreshActiveSessionsWithFallback: async (
    _queryKey: unknown,
    options: { isCurrent: () => boolean; fallback: () => Promise<void> }
  ) => {
    if (!options.isCurrent()) {
      return false;
    }
    await options.fallback();
    return options.isCurrent();
  },
}));
vi.mock('expo-router', () => ({
  Tabs: Object.assign((props: { children: ReactNode }) => createElement('Tabs', props), {
    Screen: 'TabScreen',
  }),
  usePathname: () => '/',
  useSegments: () => segments.current,
  useLocalSearchParams: () => ({}),
  useRouter: () => ({ navigate: routerNavigate, setParams: vi.fn() }),
  useNavigation: () => ({ isFocused: () => false }),
  useFocusEffect: () => undefined,
  useScrollToTop: () => undefined,
}));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('expo-secure-store', () => secureStore);
vi.mock('@/lib/auth/account-metadata-write', () => ({
  setAccountMetadata: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
// The live list now renders through FlashList v2; without this stub the real
// `@shopify/flash-list` module loads and its internal `Animated` import trips
// the minimal `react-native` mock below.
vi.mock('@shopify/flash-list', () => ({ FlashList: 'FlashList' }));
vi.mock('react-native', () => ({
  // The live Agents header follows the copy's script for its action label's
  // capitals and tracking — right-to-left script copy drops them inside an RTL
  // interface (`keepsLatinDisplay`, session-list-screen.tsx) — so the mock needs
  // the export to exist.
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  Keyboard: { addListener: () => ({ remove: () => undefined }) },
  View: 'View',
  FlatList: 'FlatList',
  Pressable: 'Pressable',
  RefreshControl: 'RefreshControl',
  ScrollView: 'ScrollView',
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock('@/components/ui/icons', () => ({
  Bot: 'Bot',
  History: 'History',
  Search: 'Search',
  Plus: 'Plus',
  House: 'House',
  MessageCircle: 'MessageCircle',
  MessageSquare: 'MessageSquare',
  UserRound: 'UserRound',
}));
vi.mock('@/components/ui/blur-bar', () => ({ BlurBar: 'BlurBar' }));
// The screen imports the eyebrow's LTR display class constant
// (`@/components/ui/text`); this suite asserts header/count props, not
// class strings, so the mock only needs the export to exist.
vi.mock('@/components/ui/text', () => ({
  EYEBROW_LATIN_DISPLAY: 'uppercase tracking-[1.5px]',
  Text: 'Text',
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/context-control', () => ({
  CONTEXT_CONTROL_INLINE_MIN_DP: 21,
  ContextControl: 'ContextControl',
}));
vi.mock('@/components/ui/section-header', () => ({ SectionHeader: 'SectionHeader' }));
vi.mock('@/components/agents/session-preview-overlay', () => ({
  SessionPreviewOverlay: () => null,
}));
vi.mock('@/components/agents/remote-session-row', () => ({ RemoteSessionRow: 'RemoteSessionRow' }));
vi.mock('@/components/ui/fab', async () => {
  const actual = (await vi.importActual('@/components/ui/fab')) as Record<string, unknown>;
  return { ...actual, FAB_MARGIN: 0, FAB_SIZE: 0 };
});
// `agent-sessions-section` (drawn by the live list screen) animates the card
// switch with Reanimated and reads the motion policy, whose real module reaches
// `expo-battery` -> `expo-modules-core`; neither native module loads in the
// node-mounted harness.
vi.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: 'AnimatedView' },
  LinearTransition: 'LinearTransition',
  FadeIn: { duration: () => ({}) },
}));
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({ reducedMotion: false, scrollAnimated: true }),
  selectReducedMotionEntrance: (_reducedMotion: boolean, crossfade: unknown) => crossfade,
}));
vi.mock('@/components/agents/session-list-search-header', () => ({
  SessionListSearchHeader: 'SessionListSearchHeader',
}));
vi.mock('@/components/agents/platform-filter-modal', () => ({
  SessionFilterModal: 'SessionFilterModal',
}));
vi.mock('@/components/agents/session-filter-button', () => ({
  SessionFilterButton: 'SessionFilterButton',
}));
vi.mock('@/components/agents/use-agent-session-navigator', () => ({
  useAgentSessionNavigator: () => vi.fn(),
}));
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y: vi.fn() }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000', mutedForeground: '#666666' }),
}));

export function key(organizationId: string | null = null) {
  return [
    ['activeSessions', 'list'],
    { input: buildActiveSessionsTrayInput(organizationId), type: 'query' },
  ];
}

export function sessions(
  statuses: ActiveSession['status'][],
  organizationId: string | null = null
): ActiveSession[] {
  return statuses.map((status, index) => ({
    id: `${organizationId ?? 'personal'}-${index}`,
    connectionId: 'cli',
    title: `Session ${index}`,
    status,
    organizationId,
  }));
}

export function CountSurfaces() {
  return createElement(
    LiveSessionAttentionProvider,
    null,
    createElement(Fragment, null, createElement(TabsLayout), createElement(AgentSessionListScreen))
  );
}

vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-surface', () => ({
  StateSurfaceInsets: 'StateSurfaceInsets',
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    token: 'account',
    hasSession: true,
    isLoading: false,
    isSigningOut: false,
    authEpoch: currentAuthEpoch(),
  }),
}));
vi.mock('@/lib/organization-context', () => ({ useOrganization: () => organization }));
vi.mock('@/lib/hooks/use-organization-queries', async () => {
  // The billing step's role rule is the shared package's, not this harness's;
  // the memberships here carry no role, so every reader resolves to the copy
  // that names the person who can change the plan.
  const { canManageOrganizationBilling } = await vi.importActual<typeof OrganizationsModule>(
    '@kilocode/app-shared/organizations'
  );
  const orgs = ['org-a', 'org-b'].map(organizationId => ({
    organizationId,
    organizationName: organizationId,
  }));
  return {
    isMoneyRole: canManageOrganizationBilling,
    useOrgBoundary: () => ({
      orgs,
      org: orgs.find(org => org.organizationId === organization.organizationId),
      isResolving: false,
      isError: false,
      refetch: vi.fn(),
    }),
  };
});
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));
vi.mock('@/lib/hooks/use-user-web-connection-state', () => ({
  useUserWebConnectionState: () => false,
  useUserWebConnectionHealth: () => ({ isConnected: true, reconnectExhausted: false }),
}));
vi.mock('@/components/agents/user-web-connection-provider', () => ({
  useUserWebConnection: () => ({ retryConnection: vi.fn() }),
}));
