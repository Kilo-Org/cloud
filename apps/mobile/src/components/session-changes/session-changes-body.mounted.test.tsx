/* eslint-disable max-lines -- comparison metadata states share the fixture helpers. */
// The read-only session diff paints a full-bleed notice band above the file
// list. On a landscape phone the body must sit inside the side safe area
// without the band losing its fill: the band keeps `bg-secondary` and the
// hairline and takes the inset as padding, and the bar inside it keeps its own
// `px-4` page gutter, so the two add up instead of the band's inline padding
// swallowing the gutter.

import { type ComponentProps, createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type SessionChangesSnapshot } from '@/lib/session-changes-review';
import { SessionChangesBody } from './session-changes-body';

const state = vi.hoisted(() => ({ insets: { left: 0, right: 0 } }));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false, doLeftAndRightSwapInRTL: true },
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({
    top: 0,
    bottom: 0,
    left: state.insets.left,
    right: state.insets.right,
  }),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/pr-review/diff/pr-diff-file-list-loading', () => ({
  PrDiffFileListLoading: 'PrDiffFileListLoading',
}));
vi.mock('@/components/session-changes/session-changes-file-list', () => ({
  SessionChangesFileList: 'SessionChangesFileList',
}));
vi.mock('@/components/session-changes/session-changes-file-view', () => ({
  SessionChangesFileView: 'SessionChangesFileView',
}));
vi.mock('@/components/session-changes/session-diff-file-list', () => ({
  SessionDiffFileList: 'SessionDiffFileList',
}));
vi.mock('@/components/ui/icons', () => ({
  AlertTriangle: 'AlertTriangle',
  FileDiff: 'FileDiff',
  GitBranch: 'GitBranch',
  UserRound: 'UserRound',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666666', warn: '#956011' }),
}));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
const noop = () => undefined;

const READ_ONLY_FILE = {
  path: 'src/app.ts',
  previousPath: null,
  status: 'modified',
  additions: 3,
  deletions: 1,
  patch: null,
  patchMissing: true,
};

/** The body's read-only session diff: one saved file, no Cloud Agent capture. */
function readOnlyProps(): ComponentProps<typeof SessionChangesBody> {
  return {
    sessionPending: false,
    sessionFailed: false,
    onRetrySession: noop,
    readOnly: true,
    legacyFiles: [READ_ONLY_FILE],
    legacyTooLarge: false,
    legacyUnavailable: false,
    legacyPending: false,
    legacyFailed: false,
    legacyReauthorizationRequired: false,
    reauthorizing: false,
    reauthorizeError: null,
    onReauthorize: noop,
    onRetryLegacy: noop,
    changesPending: false,
    changesFailed: false,
    onRetryChanges: noop,
    files: [],
    truncated: false,
    refreshing: false,
    onRefresh: noop,
    openFile: null,
    onOpenFile: noop,
    patchState: null,
    filePending: false,
    fileFailed: false,
    commentsForFile: [],
    commentsDisabledReason: undefined,
    onTapLine: noop,
    onRetryFile: noop,
  };
}

beforeEach(() => {
  state.insets = { left: 0, right: 0 };
});

function unmountBody() {
  act(() => renderer?.unmount());
  renderer = undefined;
}

afterEach(unmountBody);

function mountBody(props = readOnlyProps()): TestRenderer.ReactTestRenderer {
  act(() => {
    renderer = TestRenderer.create(createElement(SessionChangesBody, props));
  });
  return renderer as TestRenderer.ReactTestRenderer;
}

it('renders unavailable session changes without an empty list or retry', () => {
  const { root } = mountBody({ ...readOnlyProps(), legacyFiles: null, legacyUnavailable: true });
  expect(
    root.findAll(node => String(node.type) === 'EmptyState').map(node => node.props.title)
  ).toEqual([i18n.t('agentChat.modelSelector.unavailable')]);
  expect(root.findAll(node => String(node.type) === 'QueryError')).toEqual([]);
});

it('offers a new authorization for a grant that lacks the diff scope', () => {
  const { root } = mountBody({
    ...readOnlyProps(),
    legacyFiles: null,
    legacyFailed: false,
    legacyReauthorizationRequired: true,
    onReauthorize: () => undefined,
  });
  const [empty] = root.findAll(node => Object.is(node.type, 'EmptyState'));
  const action = empty?.props.action as
    | ReactElement<{ label: string; icon: unknown; disabled: boolean; onPress: () => void }>
    | undefined;
  expect(action?.props.label).toBe(i18n.t('modelChat.mcpOAuth.signIn'));
  expect(action?.props.icon).toBeDefined();
  expect(action?.props.disabled).toBe(false);
  expect(action?.props.onPress).toBeInstanceOf(Function);
});

/** The notice paragraph, the padded bar around it, and the full-bleed band above. */
function noticeNodes(root: TestRenderer.ReactTestInstance) {
  const [paragraph] = root.findAll(
    node => String(node.type) === 'Text' && node.props.testID === 'session-changes-read-only'
  );
  if (!paragraph) {
    throw new Error('Read-only notice is missing');
  }
  const bar = paragraph.parent;
  const band = bar?.parent;
  if (!bar || !band) {
    throw new Error('Read-only notice has no bar and band');
  }
  return { bar, band };
}

it('clears the landscape side insets under a full-bleed notice band', () => {
  state.insets.left = 47;
  const { bar, band } = noticeNodes(mountBody().root);

  // The 8 dp on the other side is the shared helper's corner clearance for a
  // side status area that leaves the top inset at zero.
  expect(band.props.style).toEqual({ paddingLeft: 47, paddingRight: 8 });
  // The fill and divider stay on the element that takes the inset, so the band
  // still spans the window and the strip beside the cutout keeps its color.
  expect(band.props.className).toContain('bg-secondary');
  expect(band.props.className).toContain('border-b');
  expect(band.props.className).toContain('border-hair-soft');
  // The bar keeps the page gutter, so the text clears the cutout by 47 + 14.
  expect(bar.props.className).toContain('px-4');
});

it('leaves the notice band without an inset in portrait', () => {
  const { bar, band } = noticeNodes(mountBody().root);

  expect(band.props.style).toBeUndefined();
  expect(band.props.className).toContain('bg-secondary');
  expect(bar.props.className).toContain('px-4');
});

const CLOUD_FILE: SessionChangesSnapshot['files'][number] = {
  path: 'src/app.ts',
  status: 'modified',
  additions: 1,
  deletions: 1,
  tracked: true,
  binary: false,
  countsComplete: true,
  revision: 4,
};

function snapshot({
  baseRef = 'main',
  baseRefFallback,
  repositories,
  files = [CLOUD_FILE],
}: {
  baseRef?: string;
  baseRefFallback?: { requested: string; used: string };
  repositories?: SessionChangesSnapshot['repositories'];
  files?: SessionChangesSnapshot['files'];
} = {}): SessionChangesSnapshot {
  return {
    schemaVersion: 2,
    capturedAt: '2026-11-12T10:00:00.000Z',
    revision: 4,
    comparison: {
      baseRef,
      mergeBase: 'a'.repeat(40),
      head: 'b'.repeat(40),
      ...(baseRefFallback === undefined ? {} : { baseRefFallback }),
    },
    ...(repositories === undefined ? {} : { repositories }),
    truncated: false,
    files,
  };
}

function cloudAgentProps(
  snapshotValue: SessionChangesSnapshot
): ComponentProps<typeof SessionChangesBody> {
  return {
    ...readOnlyProps(),
    readOnly: false,
    legacyFiles: null,
    files: snapshotValue.files,
    snapshot: snapshotValue,
  };
}

function mountSnapshot(options: Parameters<typeof snapshot>[0]): TestRenderer.ReactTestInstance {
  return mountBody(cloudAgentProps(snapshot(options))).root;
}

function textContent(node: TestRenderer.ReactTestInstance): string {
  return node.children
    .map(child => (typeof child === 'string' ? child : textContent(child)))
    .join('');
}

function metaSummary(root: TestRenderer.ReactTestInstance): string | null {
  const match = root.findAll(
    node =>
      String(node.type) === 'Text' &&
      node.props.testID === 'session-changes-comparison-meta-summary'
  )[0];
  return match === undefined ? null : textContent(match);
}

function metaFallback(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance | null {
  return (
    root.findAll(
      node =>
        node.props.testID === 'session-changes-comparison-meta-fallback' &&
        typeof node.type === 'string'
    )[0] ?? null
  );
}

function expectFallbackNotice(root: TestRenderer.ReactTestInstance) {
  const fallback = metaFallback(root);
  expect(fallback?.props.accessibilityLiveRegion).toBe('polite');
  const text = textContent(fallback as TestRenderer.ReactTestInstance);
  expect(text).toContain('release/old');
  expect(text).toContain('main');
}

it('shows the formatted compared base branch without the remote-tracking prefix', () => {
  const root = mountSnapshot({ baseRef: 'refs/remotes/origin/feature/a' });

  expect(metaSummary(root)).toContain('feature/a');
  expect(metaSummary(root)).not.toContain('refs/remotes/origin');
});

it('shows the repository count instead of one base branch for multi-repository captures', () => {
  const repository = (path: string) => ({
    path,
    repoFullName: 'acme/app',
    comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
    truncated: false,
  });
  const root = mountSnapshot({
    baseRef: 'main',
    repositories: [repository('api'), repository('web')],
    baseRefFallback: { requested: 'release/old', used: 'main' },
  });

  expect(metaSummary(root)).toBe('2 repositories');
  expect(metaSummary(root)).not.toContain('Base branch');
  expectFallbackNotice(root);
});

it('uses just the dual form for two repositories in Arabic', async () => {
  const repository = (path: string) => ({
    path,
    repoFullName: 'acme/app',
    comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
    truncated: false,
  });
  await i18n.changeLanguage('ar');
  try {
    const root = mountSnapshot({
      baseRef: 'main',
      repositories: [repository('api'), repository('web')],
    });
    expect(metaSummary(root)).toBe('مستودعان');
  } finally {
    await i18n.changeLanguage('en');
  }
});

it('keeps the fallback notice with the empty changed-files state', () => {
  const root = mountSnapshot({
    files: [],
    baseRefFallback: { requested: 'release/old', used: 'main' },
  });

  expect(root.findAll(node => String(node.type) === 'EmptyState')).toHaveLength(1);
  expectFallbackNotice(root);
});

it('hides the comparison band during loading, failure, read-only, and open-file states', () => {
  const value = snapshot({ baseRef: 'main' });
  const states: ComponentProps<typeof SessionChangesBody>[] = [
    { ...cloudAgentProps(value), changesPending: true },
    { ...cloudAgentProps(value), changesFailed: true },
    { ...readOnlyProps(), snapshot: value },
    { ...cloudAgentProps(value), openFile: CLOUD_FILE },
  ];
  for (const props of states) {
    const { root } = mountBody(props);
    expect(root.findAll(node => node.props.testID === 'session-changes-comparison-meta')).toEqual(
      []
    );
    unmountBody();
  }
});

it('clears landscape side insets under the full-bleed comparison band', () => {
  state.insets.left = 47;
  const root = mountSnapshot({ baseRef: 'main' });
  const band = root.findByProps({ testID: 'session-changes-comparison-meta' });

  expect(band.props.style).toEqual({ paddingLeft: 47, paddingRight: 8 });
  expect(band.props.className).toContain('bg-secondary');
  expect(band.props.className).toContain('border-b');
  expect(
    band.findAll(
      node =>
        typeof node.props.className === 'string' &&
        node.props.className.includes('px-4') &&
        node.props.className.includes('py-2')
    )
  ).toHaveLength(1);
});
