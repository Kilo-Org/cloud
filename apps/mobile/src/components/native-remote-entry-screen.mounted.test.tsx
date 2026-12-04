import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { ManagedPersonalAgents, NativeRemoteEntryScreen } from './native-remote-entry-screen';

const mocks = vi.hoisted(() => ({
  token: 'native-token' as string | undefined,
  utsUserId: undefined as string | undefined,
  authEpoch: 1,
  isSigningOut: false,
  organizationId: null as string | null,
  isLoaded: true,
  url: 'http://localhost:8817' as string | undefined,
  client: vi.fn(function NativeClient() {
    return {};
  }),
  demo: vi.fn((_props: { onViewChanges?: (id: string) => void }) => null),
  navigate: vi.fn(),
  unavailable: vi.fn(() => null),
  redirect: vi.fn(() => null),
  credential: vi.fn(),
  fixture: undefined as string | undefined,
  param: undefined as string | undefined,
  hosted: false,
}));
vi.mock('@/lib/auth/uts-session-sync', () => ({
  sessionSyncResourceOrigin: () => 'https://session-sync.kiloapps.io',
}));
vi.mock('@/components/hosted-feature-unavailable', () => ({
  HostedFeatureUnavailable: mocks.unavailable,
}));
vi.mock('@kilocode/cloud-agent-sdk', () => ({ NativeSyncClient: mocks.client }));
vi.mock('expo-router', () => ({
  Redirect: mocks.redirect,
  useLocalSearchParams: () => ({ nativeRemoteFixture: mocks.param }),
  useRouter: () => ({ push: mocks.navigate }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  // The shared `cn` helper reaches `@/i18n`, which installs this plugin.
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/native-remote/native-remote-transcript', () => ({
  NativeRemoteTranscript: 'NativeRemoteTranscript',
}));
vi.mock('@/lib/native-remote/use-native-session', () => ({
  useNativeSession: () => ({ conversation: undefined }),
}));
vi.mock('@/components/native-remote/native-remote-demo', () => ({ NativeRemoteDemo: mocks.demo }));
vi.mock('@/lib/auth/auth-context', () => ({ useAuth: () => mocks }));
vi.mock('@/lib/organization-context', () => ({ useOrganization: () => mocks }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: () => null }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/lib/config', () => ({
  get SESSION_SYNC_URL() {
    return mocks.url;
  },
}));
vi.mock('@/lib/native-remote-credential', () => ({ nativeRemoteCredential: mocks.credential }));
vi.mock('@/lib/native-remote-fixture', () => ({
  nativeRemoteFixtureClient: vi.fn(() => ({})),
  nativeRemoteFixtureSummary: {
    sessionID: 'ses-fixture',
    tenant: { type: 'user', id: 'fixture-owner' },
    live: true,
    createdAt: 1,
  },
  readNativeRemoteFixture: () => mocks.fixture as string | undefined,
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('__DEV__', true);
  mocks.token = 'native-token';
  mocks.utsUserId = undefined;
  mocks.authEpoch = 1;
  mocks.isSigningOut = false;
  mocks.organizationId = null;
  mocks.isLoaded = true;
  mocks.url = 'http://localhost:8817';
  mocks.fixture = undefined;
  mocks.param = undefined;
  mocks.hosted = false;
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function mount(Screen = NativeRemoteEntryScreen): ReactTestRenderer {
  const created: ReactTestRenderer[] = [];
  act(() => {
    created.push(TestRenderer.create(createElement(Screen)));
  });
  const [renderer] = created;
  if (!renderer) {
    throw new Error('Screen did not mount');
  }
  return renderer;
}

it('opens Changes for the selected personal session from managed Agents in a release build', () => {
  vi.stubGlobal('__DEV__', false);
  mocks.token = undefined;
  mocks.url = undefined;
  mocks.utsUserId = 'fixture-user';
  const renderer = mount(ManagedPersonalAgents);
  const open = mocks.demo.mock.lastCall?.[0].onViewChanges;
  if (!open) {
    throw new Error('The transcript does not expose Changes');
  }
  act(() => {
    open('ses-fixture');
  });
  expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({
    pathname: '/(app)/session-changes/[session-id]',
    params: { 'session-id': 'ses-fixture' },
  });
  expect(mocks.client).toHaveBeenCalledWith(
    expect.objectContaining({ baseUrl: 'https://session-sync.kiloapps.io' })
  );
  mocks.organizationId = 'other-org';
  act(() => {
    renderer.update(createElement(ManagedPersonalAgents));
  });
  expect(renderer.root.findAllByType(mocks.demo)).toHaveLength(0);
  expect(mocks.unavailable).toHaveBeenCalled();
  act(() => {
    renderer.unmount();
  });
});

const REFUSALS = {
  production: () => {
    vi.stubGlobal('__DEV__', false);
  },
  endpoint: () => {
    mocks.url = undefined;
  },
  token: () => {
    mocks.token = undefined;
  },
  'sign-out': () => {
    mocks.isSigningOut = true;
  },
};

describe('native remote entry', () => {
  it.each(Object.entries(REFUSALS))('refuses %s without creating a client', (_name, refuse) => {
    refuse();
    const renderer = mount();
    expect(mocks.client).not.toHaveBeenCalled();
    expect(mocks.demo).not.toHaveBeenCalled();
    expect(mocks.redirect).toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('waits for restored scope and forwards the selected organization without replacing credentials', () => {
    mocks.isLoaded = false;
    const renderer = mount();
    expect(mocks.client).not.toHaveBeenCalled();
    mocks.isLoaded = true;
    mocks.organizationId = 'org-owned';
    act(() => {
      renderer.update(createElement(NativeRemoteEntryScreen));
    });
    expect(mocks.demo).toHaveBeenLastCalledWith(
      expect.objectContaining({ organizationID: 'org-owned' }),
      undefined
    );
    mocks.organizationId = null;
    act(() => {
      renderer.update(createElement(NativeRemoteEntryScreen));
    });
    expect(mocks.demo).toHaveBeenLastCalledWith(
      expect.objectContaining({ organizationID: undefined }),
      undefined
    );
    expect(mocks.client).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('preserves organization relay for the incumbent in a hosted-enabled app', () => {
    mocks.hosted = true;
    mocks.organizationId = 'org-owned';
    mount();
    expect(mocks.demo).toHaveBeenLastCalledWith(
      expect.objectContaining({ organizationID: 'org-owned' }),
      undefined
    );
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it('accepts the hosted session without a legacy token and refuses an organization-bound relay', () => {
    mocks.hosted = true;
    mocks.token = undefined;
    mocks.utsUserId = 'owned-fixture';
    const renderer = mount();
    expect(mocks.client).toHaveBeenCalledTimes(1);
    expect(mocks.demo).toHaveBeenLastCalledWith(
      expect.objectContaining({ organizationID: undefined }),
      undefined
    );
    // The hosted grant is personal; the organization-bound exchange needs its own grant.
    mocks.organizationId = 'org-owned';
    act(() => {
      renderer.update(createElement(NativeRemoteEntryScreen));
    });
    expect(mocks.redirect).toHaveBeenCalled();
    expect(mocks.client).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
    mocks.utsUserId = undefined;
  });

  it('keeps refreshes on one client and replaces it for a new account epoch', () => {
    const renderer = mount();
    expect(mocks.client).toHaveBeenCalledTimes(1);
    mocks.token = 'refreshed-native-token';
    act(() => {
      renderer.update(createElement(NativeRemoteEntryScreen));
    });
    expect(mocks.client).toHaveBeenCalledTimes(1);
    mocks.authEpoch = 2;
    act(() => {
      renderer.update(createElement(NativeRemoteEntryScreen));
    });
    expect(mocks.client).toHaveBeenCalledTimes(2);
    vi.stubGlobal('__DEV__', false);
    act(() => {
      renderer.update(createElement(NativeRemoteEntryScreen));
    });
    expect(mocks.redirect).toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('serves the link-selected transcript fixture without an account token', () => {
    // The handler link (`+native-intent.tsx`) selected the fixture state.
    mocks.fixture = 'gaps';
    mocks.token = undefined;
    const renderer = mount();
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.client).not.toHaveBeenCalled();
    expect(renderer.root.findAllByType('NativeRemoteTranscript')).toHaveLength(1);
    act(() => {
      renderer.unmount();
    });
    mocks.fixture = undefined;
  });

  it('serves the param-selected fixture the gate deep link carries', () => {
    mocks.param = 'gaps';
    mocks.token = undefined;
    const renderer = mount();
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.client).not.toHaveBeenCalled();
    expect(renderer.root.findAllByType('NativeRemoteTranscript')).toHaveLength(1);
    act(() => {
      renderer.unmount();
    });
    mocks.param = undefined;
  });

  it('finds no fixture when neither carrier selected one', () => {
    mocks.token = undefined;
    const renderer = mount();
    expect(mocks.redirect).toHaveBeenCalled();
    expect(renderer.root.findAllByType('NativeRemoteTranscript')).toHaveLength(0);
    act(() => {
      renderer.unmount();
    });
  });

  it('never serves a selected fixture in a production build', () => {
    // Both carriers hold a state, and the production guard still refuses first.
    mocks.fixture = 'gaps';
    mocks.param = 'gaps';
    mocks.token = undefined;
    vi.stubGlobal('__DEV__', false);
    const renderer = mount();
    expect(mocks.redirect).toHaveBeenCalled();
    expect(renderer.root.findAllByType('NativeRemoteTranscript')).toHaveLength(0);
    expect(mocks.client).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
    mocks.fixture = undefined;
    mocks.param = undefined;
  });
});
