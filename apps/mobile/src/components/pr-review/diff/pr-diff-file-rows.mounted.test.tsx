/* eslint-disable max-lines -- the RTL row tests and the per-row viewed subscription/toggle suites share one harness */
// The header row paints a file's status and its added/removed counts. Android
// mirrors the row in a right-to-left interface, and each count is its own run
// whose leading sign is a neutral — without a left-to-right isolate the RTL
// paragraph takes the sign and `+3` paints as `3+`, so the pair reads backwards.

import { createElement, Profiler, type ReactElement, useState } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { collapseOnMarkViewed } from '@/lib/pr-review/diff/collapse-on-mark-viewed';
import {
  FileHeaderRow,
  MarkViewedToggle,
  PatchMissingRow,
  ScopedMarkViewedToggle,
} from './pr-diff-file-rows';
import { LTR_ISOLATE_CLOSE, LTR_ISOLATE_OPEN } from '@/lib/bidi';

const i18nManager = vi.hoisted(() => ({ isRTL: false }));
const viewedStore = vi.hoisted(() => ({
  paths: new Set<string>(),
  listeners: new Set<() => void>(),
  subscribeCalls: [] as string[],
  unsubscribes: 0,
}));
vi.mock('@/lib/pr-review/diff/viewed-files-store', () => ({
  subscribeViewedFiles: (_ref: unknown, headSha: string, listener: () => void) => {
    viewedStore.subscribeCalls.push(headSha);
    viewedStore.listeners.add(listener);
    return () => {
      viewedStore.unsubscribes += 1;
      viewedStore.listeners.delete(listener);
    };
  },
  isViewedFileSnapshot: (_ref: unknown, _headSha: string, path: string) =>
    viewedStore.paths.has(path),
  applyViewedFilesToggle: (_ref: unknown, _headSha: string, path: string) => {
    if (viewedStore.paths.has(path)) {
      viewedStore.paths.delete(path);
    } else {
      viewedStore.paths.add(path);
    }
    for (const listener of viewedStore.listeners) {
      listener();
    }
    return Promise.resolve();
  },
}));
vi.mock('@/lib/pr-review/viewed-files', () => ({
  viewedFilesKey: (ref: { owner: string; repo: string; number: number }) =>
    `${ref.owner}/${ref.repo}#${ref.number}`,
}));
vi.mock('react-native', () => ({
  I18nManager: i18nManager,
  Pressable: 'Pressable',
  Text: 'Text',
  View: 'View',
}));
vi.mock('@rn-primitives/slot', () => ({ Text: 'Slot.Text' }));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
  Eye: 'Eye',
  EyeOff: 'EyeOff',
  File: 'File',
  FileMinus: 'FileMinus',
  FilePlus: 'FilePlus',
  Link2: 'Link2',
}));
vi.mock('@/lib/a11y/selectable-row', () => ({
  selectableRowA11y: () => ({ accessibilityRole: 'button', accessibilityState: {} }),
}));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#888888', info: '#0000ff', foreground: '#000000' }),
}));

const ADDITIONS_RUN = `${LTR_ISOLATE_OPEN}+3${LTR_ISOLATE_CLOSE}`;
const DELETIONS_RUN = `${LTR_ISOLATE_OPEN}-1${LTR_ISOLATE_CLOSE}`;

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

const VIEW_REF = {
  platform: 'github' as const,
  owner: 'octocat',
  repo: 'hello-world',
  number: 7,
};
const HEAD_SHA = 'sha';
const VIEWED_TOGGLE = { ref: VIEW_REF, headSha: HEAD_SHA };

beforeEach(() => {
  viewedStore.paths.clear();
  viewedStore.listeners.clear();
  viewedStore.subscribeCalls.length = 0;
  viewedStore.unsubscribes = 0;
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  i18nManager.isRTL = false;
});

function makeFile(path: string) {
  return {
    path,
    previousPath: null,
    status: 'modified',
    additions: 3,
    deletions: 1,
    patch: '@@ -1 +1 @@\n-export const greeting = "Hi";\n+export const greeting = "Hello";',
    patchMissing: false,
  };
}

function mountElement(element: ReactElement): TestRenderer.ReactTestRenderer {
  const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    holder.current = TestRenderer.create(element);
  });
  if (!holder.current) {
    throw new Error('renderer was not created');
  }
  renderer = holder.current;
  return holder.current;
}

function viewedToggleFor(path: string): TestRenderer.ReactTestInstance {
  if (!renderer) {
    throw new Error('the row did not render');
  }
  const matches = renderer.root.findAll(
    node =>
      Object.is(node.type, 'Pressable') &&
      String(node.props.accessibilityLabel ?? '').includes(path)
  );
  const [match] = matches;
  if (matches.length !== 1 || !match) {
    throw new Error(`expected one viewed toggle for ${path}, found ${matches.length}`);
  }
  return match;
}

function pressToggleFor(path: string): void {
  const toggle = viewedToggleFor(path);
  act(() => {
    (toggle.props.onPress as () => void)();
  });
}

type RowCommitCounts = Map<string, number>;

function ProfiledRows({ commits }: { commits: RowCommitCounts }) {
  const record = (row: string) => () => {
    commits.set(row, (commits.get(row) ?? 0) + 1);
  };
  return (
    <>
      <Profiler id="file-a" onRender={record('file-a')}>
        <FileHeaderRow
          file={makeFile('a.ts')}
          expanded={false}
          hasDiff
          viewedToggle={VIEWED_TOGGLE}
          onToggleExpand={() => undefined}
        />
      </Profiler>
      <Profiler id="file-b" onRender={record('file-b')}>
        <FileHeaderRow
          file={makeFile('b.ts')}
          expanded={false}
          hasDiff
          viewedToggle={VIEWED_TOGGLE}
          onToggleExpand={() => undefined}
        />
      </Profiler>
      <Profiler id="patch-c" onRender={record('patch-c')}>
        <PatchMissingRow file={makeFile('c.bin')} viewedToggle={VIEWED_TOGGLE} githubUrl={null} />
      </Profiler>
    </>
  );
}

function CollapseHarness({
  path,
  initialExpanded,
  capture,
}: {
  path: string;
  initialExpanded: Record<string, boolean>;
  capture: { current: Record<string, boolean> | undefined };
}) {
  const [expanded, setExpanded] = useState(initialExpanded);
  capture.current = expanded;
  return (
    <FileHeaderRow
      file={makeFile(path)}
      expanded={expanded[path] ?? false}
      hasDiff
      viewedToggle={{
        ref: VIEW_REF,
        headSha: HEAD_SHA,
        onToggleViewed: currentlyViewed => {
          setExpanded(prev => collapseOnMarkViewed(prev, path, currentlyViewed));
        },
      }}
      onToggleExpand={() => undefined}
    />
  );
}

/** The host `Text` nodes, whose children are the strings the row paints. */
function hostTexts(): TestRenderer.ReactTestInstance[] {
  if (!renderer) {
    throw new Error('the row did not render');
  }
  return renderer.root.findAll(
    node => Object.is(node.type, 'Text') && typeof node.props.children === 'string'
  );
}

function mountRow(status = 'modified'): void {
  i18nManager.isRTL = true;
  act(() => {
    renderer = TestRenderer.create(
      createElement(FileHeaderRow, {
        file: {
          path: 'src/greeting.ts',
          previousPath: null,
          status,
          additions: 3,
          deletions: 1,
          patch: '@@ -1 +1 @@\n-export const greeting = "Hi";\n+export const greeting = "Hello";',
          patchMissing: false,
        },
        expanded: false,
        hasDiff: true,
        viewedToggle: null,
        onToggleExpand: () => undefined,
      })
    );
  });
}

describe('FileHeaderRow diff stats under an RTL interface', () => {
  it('keeps each signed count in its own isolated left-to-right run', () => {
    mountRow();
    const hosts = hostTexts();
    const additions = hosts.find(node => node.props.children === ADDITIONS_RUN);
    const deletions = hosts.find(node => node.props.children === DELETIONS_RUN);

    expect(additions).toBeDefined();
    expect(deletions).toBeDefined();
  });

  it('keeps each count muted and at the small row size', () => {
    mountRow();
    const hosts = hostTexts();
    for (const run of [ADDITIONS_RUN, DELETIONS_RUN]) {
      const host = hosts.find(node => node.props.children === run);
      expect(host?.props.className).toContain('text-muted-foreground');
      expect(host?.props.className).toContain('text-xs');
    }
  });
});

/**
 * Each status paints from its own key. A mode-only change and an edited file
 * are different statuses, so their labels must differ; before this change the
 * catalog gave both the same word.
 */
describe('FileHeaderRow status label in French', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('paints the changed and the modified status with different labels', async () => {
    await i18n.changeLanguage('fr');

    mountRow('modified');
    const modified = i18n.t('prReview.fileStatus.modified');
    expect(hostTexts().some(node => node.props.children === modified)).toBe(true);
    act(() => renderer?.unmount());

    mountRow('changed');
    const changed = i18n.t('prReview.fileStatus.changed');
    expect(changed).not.toBe(modified);
    expect(hostTexts().some(node => node.props.children === changed)).toBe(true);
  });
});

describe('FileHeaderRow status label in Lithuanian', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('paints the changed and the modified status with different labels', async () => {
    await i18n.changeLanguage('lt');

    mountRow('modified');
    const modified = i18n.t('prReview.fileStatus.modified');
    expect(hostTexts().some(node => node.props.children === modified)).toBe(true);
    act(() => renderer?.unmount());

    mountRow('changed');
    const changed = i18n.t('prReview.fileStatus.changed');
    expect(changed).not.toBe(modified);
    expect(hostTexts().some(node => node.props.children === changed)).toBe(true);
  });
});

describe('FileHeaderRow deleted status display', () => {
  it.each(['deleted', 'removed'])(
    'renders the translated deleted label and delete icon for %s',
    status => {
      mountRow(status);
      expect(hostTexts().some(node => node.props.children === i18n.t('common.deleted'))).toBe(true);
      expect(hostTexts().some(node => node.props.children === status)).toBe(false);
      expect(renderer?.root.findAll(node => Object.is(node.type, 'FileMinus'))).not.toEqual([]);
    }
  );

  it('renders unknown statuses unchanged', () => {
    mountRow('custom-status');
    expect(hostTexts().some(node => node.props.children === 'custom-status')).toBe(true);
  });
});

describe('ScopedMarkViewedToggle per-row viewed subscription', () => {
  it('re-renders only the toggled file row and leaves sibling rows untouched', () => {
    const commits: RowCommitCounts = new Map();
    const mounted = mountElement(createElement(ProfiledRows, { commits }));
    commits.clear();

    pressToggleFor('a.ts');

    expect(commits.get('file-a')).toBeGreaterThan(0);
    expect(commits.has('file-b')).toBe(false);
    expect(commits.has('patch-c')).toBe(false);
    expect(viewedStore.paths.has('a.ts')).toBe(true);
    expect(
      mounted.root.findAll(
        node =>
          Object.is(node.type, 'Pressable') &&
          String(node.props.accessibilityLabel ?? '').includes('a.ts')
      )[0]?.props.accessibilityLabel
    ).toContain(i18n.t('prReview.fileRows.unmarkViewed', { path: 'a.ts' }));
  });

  it('updates synchronously when a recycled cell changes path without resubscribing', () => {
    viewedStore.paths.add('b.ts');
    const mounted = mountElement(
      createElement(FileHeaderRow, {
        file: makeFile('a.ts'),
        expanded: false,
        hasDiff: true,
        viewedToggle: VIEWED_TOGGLE,
        onToggleExpand: () => undefined,
      })
    );
    expect(viewedStore.subscribeCalls).toHaveLength(1);
    expect(viewedToggleFor('a.ts')).toBeDefined();
    expect(mounted.root.find(node => Object.is(node.type, MarkViewedToggle)).props.viewed).toBe(
      false
    );

    act(() => {
      mounted.update(
        createElement(FileHeaderRow, {
          file: makeFile('b.ts'),
          expanded: false,
          hasDiff: true,
          viewedToggle: VIEWED_TOGGLE,
          onToggleExpand: () => undefined,
        })
      );
    });

    expect(viewedStore.subscribeCalls).toHaveLength(1);
    expect(viewedStore.unsubscribes).toBe(0);
    expect(mounted.root.find(node => Object.is(node.type, MarkViewedToggle)).props.viewed).toBe(
      true
    );
    expect(mounted.root.find(node => Object.is(node.type, MarkViewedToggle)).props.path).toBe(
      'b.ts'
    );
  });

  it('creates no viewed-files subscription for a session diff with no viewed toggle', () => {
    mountElement(
      <>
        <FileHeaderRow
          file={makeFile('a.ts')}
          expanded={false}
          hasDiff
          viewedToggle={null}
          onToggleExpand={() => undefined}
        />
        <PatchMissingRow file={makeFile('c.bin')} viewedToggle={null} githubUrl={null} />
      </>
    );

    expect(viewedStore.subscribeCalls).toHaveLength(0);
    expect(renderer?.root.findAll(node => Object.is(node.type, ScopedMarkViewedToggle))).toEqual(
      []
    );
  });

  it('renders MarkViewedToggle directly without an extra wrapper View', () => {
    const mounted = mountElement(
      createElement(ScopedMarkViewedToggle, {
        viewRef: VIEW_REF,
        headSha: HEAD_SHA,
        path: 'a.ts',
      })
    );

    const scoped = mounted.root.find(node => Object.is(node.type, ScopedMarkViewedToggle));
    const children = scoped.children.filter(
      (child): child is TestRenderer.ReactTestInstance => typeof child !== 'string'
    );
    expect(children).toHaveLength(1);
    expect(children[0]?.type).toBe(MarkViewedToggle);
    expect(scoped.findAll(node => Object.is(node.type, 'View'))).toEqual([]);
  });
});

describe('ScopedMarkViewedToggle collapse-on-mark wiring', () => {
  it('collapses an expanded file when marked viewed and never re-expands on unmark', () => {
    const initial = { 'a.ts': true };
    const capture: { current: Record<string, boolean> | undefined } = { current: undefined };
    mountElement(
      createElement(CollapseHarness, { path: 'a.ts', initialExpanded: initial, capture })
    );
    expect(capture.current).toBe(initial);

    pressToggleFor('a.ts');
    const collapsed = capture.current;
    expect(collapsed).not.toBe(initial);
    expect(collapsed?.['a.ts']).toBe(false);
    expect(viewedStore.paths.has('a.ts')).toBe(true);

    pressToggleFor('a.ts');
    expect(viewedStore.paths.has('a.ts')).toBe(false);
    expect(capture.current).toBe(collapsed);
    expect(capture.current?.['a.ts']).toBe(false);
  });

  it('keeps the expanded map reference when marking an already-collapsed file viewed', () => {
    const initial = { 'a.ts': false };
    const capture: { current: Record<string, boolean> | undefined } = { current: undefined };
    mountElement(
      createElement(CollapseHarness, { path: 'a.ts', initialExpanded: initial, capture })
    );

    pressToggleFor('a.ts');

    expect(viewedStore.paths.has('a.ts')).toBe(true);
    expect(capture.current).toBe(initial);
    expect(capture.current?.['a.ts']).toBe(false);
  });
});
