// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { findingDetailBackTarget, findingDetailHasLocalHistory } from './finding-detail-back';
import { getSecurityAgentPath } from './security-agent';
import { type TabPressAction } from './tab-press';
import { profileTabPressListeners } from './tab-press-listeners';
import { __resetTabSwitchInputForTests } from './tab-switch-input-gate';

vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));

// The `showBackButton` wiring itself (that `FindingDetailScreen` passes
// `showBackButton` to `ScreenHeader` in the loaded/notFound/error/loading
// states) is not rendered here: the mobile pure vitest project is logic-only
// (node environment, no React mounting). Instead the source-read pin below
// asserts the forced back control stays wired to every `ScreenHeader`, so
// removing it fails the suite.

describe('findingDetailHasLocalHistory', () => {
  it('reports local history when the nested Stack has a screen beneath the detail', () => {
    // findings-list -> detail pushes the detail on top of the list, index > 0.
    expect(findingDetailHasLocalHistory({ index: 2 })).toBe(true);
  });

  it('reports no local history when the detail is the only route (push/deep-link)', () => {
    expect(findingDetailHasLocalHistory({ index: 0 })).toBe(false);
  });

  it('reports no local history when the state is absent', () => {
    expect(findingDetailHasLocalHistory(undefined)).toBe(false);
  });
});

describe('findingDetailBackTarget', () => {
  it('pops when there is local history (findings-list -> finding)', () => {
    expect(findingDetailBackTarget(true, 'personal')).toEqual({ kind: 'pop' });
  });

  it('replaces with the scope findings list when a push/deep-link has no local history', () => {
    expect(findingDetailBackTarget(false, 'personal')).toEqual({
      kind: 'replace',
      href: getSecurityAgentPath('personal', 'findings'),
    });
  });
});

describe('finding detail back control wiring', () => {
  // Source-read fallback: the pure project cannot mount the screen, so pin the
  // forced back control by reading the source. The loaded state renders its own
  // `ScreenHeader`; the undelivered faces (not-found, failed, paused and
  // loading) share one, because none of them can be known before the first
  // paint — that first frame is the loading one. The mounted finding-detail
  // suite pins that this header keeps its subtitle line reserved. This fails if
  // a state stops rendering a header, or if its back control is removed.
  const screenSource = readFileSync(
    fileURLToPath(
      new URL('../components/security-agent/finding-detail-screen.tsx', import.meta.url)
    ),
    'utf8'
  );
  const undeliveredSource = readFileSync(
    fileURLToPath(
      new URL('../components/security-agent/finding-detail-undelivered-body.tsx', import.meta.url)
    ),
    'utf8'
  );
  // Five call sites read the same two files: one counter keeps them in lockstep.
  const count = (source: string, pattern: RegExp) => (source.match(pattern) ?? []).length;

  it('renders the loaded state and the shared undelivered state through a header', () => {
    expect(count(screenSource, /<ScreenHeader\b/g)).toBe(1);
    // One header renders the four faces: not-found, failed, paused and loading.
    expect(count(undeliveredSource, /<ScreenHeader\b/g)).toBe(1);
    expect(count(undeliveredSource, /kind === '(?:not-found|loading|paused)'/g)).toBe(3);
  });

  it('passes showBackButton on every ScreenHeader usage', () => {
    expect(count(screenSource, /\bshowBackButton\b/g)).toBe(1);
    expect(count(undeliveredSource, /\bshowBackButton\b/g)).toBe(1);
  });
});

describe('profile tab anchor', () => {
  // The profile tab stack anchors its root to `index` so a cold push-open
  // builds the stack with the profile root underneath, and a tab re-press
  // returns to the profile root. Pin the anchor by reading the layout source;
  // this fails if `anchor: 'index'` is removed or replaced by the deprecated
  // `initialRouteName` alias.
  const layoutPath = fileURLToPath(
    new URL('../app/(app)/(tabs)/(3_profile)/_layout.tsx', import.meta.url)
  );
  const layoutSource = readFileSync(layoutPath, 'utf8');
  it("declares anchor: 'index'", () => {
    expect(layoutSource).toMatch(/anchor:\s*'index'/);
    expect(layoutSource).not.toMatch(/initialRouteName/);
  });
});

describe('profile tab press', () => {
  // The re-press resets through the shared plan (`planProfileTabPress`), which
  // dispatches a targeted stack pop so the unsaved-changes guard can intercept
  // it; a cross-tab press and a form-sheet leaf are left to the navigator, which
  // keeps the tab's stack. Every press also selects its own tab (`JUMP_TO`), so
  // a press the bar's render still calls focused is not dropped.
  const PROFILE_SEGMENTS = ['(app)', '(tabs)', '(3_profile)'];
  const HOME_SEGMENTS = ['(app)', '(tabs)', '(0_home)'];
  const PROFILE_ROUTE = { name: '(3_profile)' };
  const JUMP_TO_PROFILE = {
    type: 'JUMP_TO',
    payload: { name: '(3_profile)', params: undefined },
  };

  function pressProfileTab({
    segments,
    focused = segments.includes('(3_profile)'),
    stackKey = 'profile-stack',
    stackIndex = 0,
  }: Readonly<{
    segments: string[];
    focused?: boolean;
    stackKey?: string;
    stackIndex?: number;
  }>) {
    const preventDefault = vi.fn<() => void>();
    const dispatch = vi.fn<(action: TabPressAction) => void>();

    profileTabPressListeners(segments)({
      navigation: {
        isFocused: () => focused,
        getState: () => ({
          routes: [{ name: '(3_profile)', state: { key: stackKey, index: stackIndex } }],
        }),
        dispatch,
      },
      route: PROFILE_ROUTE,
    }).tabPress({ preventDefault });

    return { preventDefault, dispatch };
  }

  afterEach(() => {
    __resetTabSwitchInputForTests();
  });

  it('selects the profile tab on a cross-tab press and leaves its stack to the navigator', () => {
    const { preventDefault, dispatch } = pressProfileTab({
      segments: HOME_SEGMENTS,
      stackIndex: 2,
    });

    expect(preventDefault).not.toHaveBeenCalled();
    expect(dispatch.mock.calls).toEqual([[JUMP_TO_PROFILE]]);
  });

  it('selects the profile tab on a re-press at the profile root', () => {
    const { preventDefault, dispatch } = pressProfileTab({ segments: PROFILE_SEGMENTS });

    expect(preventDefault).not.toHaveBeenCalled();
    expect(dispatch.mock.calls).toEqual([[JUMP_TO_PROFILE]]);
  });

  it('pops back to the profile root from a screen above it', () => {
    const { preventDefault, dispatch } = pressProfileTab({
      segments: PROFILE_SEGMENTS,
      stackIndex: 2,
    });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls).toEqual([
      [JUMP_TO_PROFILE],
      [{ type: 'POP_TO_TOP', target: 'profile-stack' }],
    ]);
  });

  it('leaves the stack to the navigator when stale segments show the profile tab', () => {
    const { preventDefault, dispatch } = pressProfileTab({
      segments: PROFILE_SEGMENTS,
      focused: false,
      stackIndex: 2,
    });

    expect(preventDefault).not.toHaveBeenCalled();
    expect(dispatch.mock.calls).toEqual([[JUMP_TO_PROFILE]]);
  });

  it('resets the profile stack when focus was captured before stale segments update', () => {
    const { preventDefault, dispatch } = pressProfileTab({
      segments: HOME_SEGMENTS,
      focused: true,
      stackIndex: 2,
    });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls).toEqual([
      [JUMP_TO_PROFILE],
      [{ type: 'POP_TO_TOP', target: 'profile-stack' }],
    ]);
  });
});
