import { buildOpaqueScopeKey } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { applyHomeWidgetResponse } from './home-widget-native-response';

const mocks = vi.hoisted(() => ({
  endLiveUpdate: vi.fn(),
  setWidgetSnapshot: vi.fn(),
  rememberHomeWidgetData: vi.fn(),
  isCurrent: vi.fn(() => true),
  endAllSessionCards: vi.fn(),
}));

vi.mock('../../../modules/home-widget-refresh/bridge', () => ({
  reportHomeWidgetRefreshError: vi.fn(),
}));
vi.mock('@/glanceable-android/live-update', () => ({
  end: mocks.endLiveUpdate,
  setWidgetSnapshot: mocks.setWidgetSnapshot,
}));
vi.mock('@/glanceable-android/session-follow', () => ({
  endAllSessionCards: mocks.endAllSessionCards,
}));
vi.mock('./cleanup', () => ({
  getTerminalBlankEpoch: () => 0,
  isGlanceableOrgLost: () => false,
}));
vi.mock('./fixture-hold', () => ({ isGlanceableFixtureHeld: () => false }));
vi.mock('./home-widget-data', () => ({
  rememberHomeWidgetData: mocks.rememberHomeWidgetData,
}));
vi.mock('./home-widget-refresh', () => ({
  HomeWidgetRefresh: { isCurrent: mocks.isCurrent },
}));
vi.mock('./scope', () => ({
  getActiveUserId: () => 'user-1',
  getSelectedOrganizationId: () => 'org-1',
}));
vi.mock('@/lib/auth/auth-epoch', () => ({ currentAuthEpoch: () => 3 }));
vi.mock('@/lib/auth/sign-out-state', () => ({ isSignOutActive: () => false }));

const SCOPE_KEY = buildOpaqueScopeKey({ userId: 'user-1', organizationId: 'org-1' });
const CONTEXT = { scopeKey: SCOPE_KEY, accountEpoch: 0, generation: 'gen-1' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isCurrent.mockResolvedValue(true);
});

describe('applyHomeWidgetResponse terminal privacy', () => {
  it('cancels the aggregate and every followed session notification', async () => {
    await expect(applyHomeWidgetResponse({ terminal: 'privacy' }, CONTEXT)).resolves.toBe(true);

    expect(mocks.setWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(mocks.endLiveUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.endAllSessionCards).toHaveBeenCalledTimes(1);
  });

  it('does not cancel followed session notifications when a fence rejects the response', async () => {
    mocks.isCurrent.mockResolvedValue(false);

    await expect(applyHomeWidgetResponse({ terminal: 'privacy' }, CONTEXT)).resolves.toBe(false);

    expect(mocks.endLiveUpdate).not.toHaveBeenCalled();
    expect(mocks.endAllSessionCards).not.toHaveBeenCalled();
    expect(mocks.setWidgetSnapshot).not.toHaveBeenCalled();
  });

  it('does not cancel followed session notifications for a non-terminal response', async () => {
    mocks.rememberHomeWidgetData.mockResolvedValue(true);

    await applyHomeWidgetResponse({ snapshot: { scopeKey: SCOPE_KEY } }, CONTEXT);

    expect(mocks.endLiveUpdate).not.toHaveBeenCalled();
    expect(mocks.endAllSessionCards).not.toHaveBeenCalled();
  });
});
