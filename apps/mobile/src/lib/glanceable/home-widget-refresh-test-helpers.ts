import { buildHomeWidgetData, type HomeWidgetData } from '@kilocode/app-shared/home-widget';
import { beforeEach, vi } from 'vitest';

import { _resetHomeWidgetRefreshForTests } from './home-widget-refresh';

const mocks = vi.hoisted(() => {
  const configure = vi.fn();
  const clear = vi.fn();
  const getOperationEpoch = vi.fn(() => 0);
  const disableBackground = vi.fn();
  const clearUtsRefusal = vi.fn();
  return {
    captureException: vi.fn(),
    addBreadcrumb: vi.fn(),
    uts: false,
    utsSupported: false,
    issue: vi.fn(),
    legacyCredential: vi.fn(),
    owner: vi.fn(),
    revoke: vi.fn(),
    configure,
    clear,
    getOperationEpoch,
    disableBackground,
    clearUtsRefusal,
    data: null as HomeWidgetData | null,
    orgConfirmationEpoch: 0,
    native: {
      configure,
      clear,
      getOperationEpoch,
      disableBackground,
      clearUtsRefusal,
      prepareUtsWidgetGrant: vi.fn(),
      isCurrent: vi.fn().mockResolvedValue(true),
      getData: vi.fn(),
      setFixtureMode: vi.fn(),
      widgetsChanged: vi.fn(),
    },
  };
});

vi.mock('@sentry/react-native', () => ({
  captureException: mocks.captureException,
  addBreadcrumb: mocks.addBreadcrumb,
}));

vi.mock('expo', () => ({
  requireOptionalNativeModule: () => mocks.native,
  requireNativeModule: () => mocks.native,
}));
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'http://localhost:3000',
  WEB_BASE_URL: 'http://localhost:3000',
}));
vi.mock('@/lib/auth/token-issuer', () => ({
  get MOBILE_USES_UTS() {
    return mocks.uts;
  },
}));
vi.mock('@/lib/auth/uts-widget-key', () => ({ widgetUtsSupported: () => mocks.utsSupported }));
vi.mock('@/lib/auth/uts-config', () => ({
  mobileUtsConfig: () => ({ environment: 'development' }),
}));
vi.mock('@/lib/auth/uts-session', () => ({
  issueMobileWidgetGrant: mocks.issue,
  widgetGrantOwner: mocks.owner,
}));
vi.mock('@/lib/auth/uts-protocol', () => ({ revokeMobileGrant: mocks.revoke }));

vi.mock('@/glanceable-android/live-update', () => ({
  setWidgetSnapshot: vi.fn(),
  end: vi.fn(),
}));

vi.mock('@/lib/auth/token-owner', () => ({ isSignOutTeardownActive: () => false }));
vi.mock('@/lib/auth/trpc-unauthorized', () => ({ isExpectedAuthFailure: () => false }));
vi.mock('@/lib/trpc', () => ({
  trpcClient: { activeSessions: { widgetCredential: { query: mocks.legacyCredential } } },
}));
vi.mock('@/lib/trpc-error', () => ({
  isTrpcClientError: () => false,
  readTrpcErrorField: () => undefined,
}));

vi.mock('./cleanup', () => ({
  getTerminalBlankEpoch: () => 0,
  getGlanceableOrgConfirmationEpoch: () => mocks.orgConfirmationEpoch,
  isGlanceableOrgLost: () => false,
}));

vi.mock('./fixture-hold', () => ({ isGlanceableFixtureHeld: () => false }));

vi.mock('./home-widget-copy', () => ({ getHomeWidgetCopy: () => ({ locale: 'en' }) }));

vi.mock('./scope', () => ({
  getActiveUserId: vi.fn().mockResolvedValue(null),
  getSelectedOrganizationId: vi.fn().mockResolvedValue(null),
}));

vi.mock('./home-widget-data', () => ({
  getLastHomeWidgetData: () => mocks.data,
  rememberHomeWidgetData: vi.fn(() => true),
  subscribeHomeWidgetData: () => () => undefined,
}));

const CONTEXT = { userId: 'user-1', organizationId: 'org-1' };

type NativePayload = {
  scopeKey: string;
  data: HomeWidgetData;
  home: { awaitingUpdate: boolean; scheduledAt: string | null };
  refreshAt: number;
  presentationTimeline: { at: number }[];
};

/** The JSON text the native bridge parses, as `configure` received it. */
function configuredPayload(index: number): NativePayload {
  const call = mocks.configure.mock.calls[index];
  if (call === undefined) {
    throw new Error(`native configure was not called ${index + 1} times`);
  }
  return JSON.parse(String(call[0])) as NativePayload;
}

beforeEach(() => {
  _resetHomeWidgetRefreshForTests();
  mocks.uts = false;
  mocks.utsSupported = false;
  mocks.issue.mockReset();
  mocks.legacyCredential.mockReset().mockResolvedValue({
    token: 'synthetic-legacy-widget',
    expiresAt: Date.now() + 30 * 86_400_000,
  });
  mocks.revoke.mockReset().mockResolvedValue(undefined);
  mocks.owner.mockReset().mockReturnValue('native:development:widget-reference');
  mocks.native.prepareUtsWidgetGrant.mockReset().mockResolvedValue('exchange');
  mocks.captureException.mockReset();
  mocks.addBreadcrumb.mockReset();
  mocks.configure.mockReset().mockResolvedValue(undefined);
  mocks.clear.mockReset().mockResolvedValue(undefined);
  mocks.disableBackground.mockReset().mockResolvedValue(undefined);
  mocks.clearUtsRefusal.mockReset().mockResolvedValue(undefined);
  mocks.getOperationEpoch.mockReturnValue(0);
  mocks.orgConfirmationEpoch = 0;
  // A real snapshot for the signed-in scope: the module under test runs the
  // shared policy over it, so every credential case still configures a payload
  // production could build.
  mocks.data = buildHomeWidgetData({
    userId: CONTEXT.userId,
    organizationId: CONTEXT.organizationId,
    now: Date.now(),
    sessions: [{ status: 'running' }],
  });
});

export { configuredPayload, CONTEXT, mocks };
