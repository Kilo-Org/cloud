import { createElement } from 'react';
import { RefreshControl } from '@/components/ui/refresh-control';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ExpandSeparatorItem } from '@/lib/pr-review/diff/pr-diff-list-items';
import {
  EmptyFilesView,
  ExpandSeparatorRow,
  HunkHeaderRow,
  PaginationRow,
} from './pr-diff-hunk-rows';
import { TabStateMessage } from './pr-diff-tab-state-message';

const platformMock = vi.hoisted(() => ({ os: 'ios' as 'ios' | 'android' }));
const accessibilityMock = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: accessibilityMock,
  Platform: {
    get OS() {
      return platformMock.os;
    },
  },
  View: 'View',
  Pressable: 'Pressable',
  RefreshControl: 'RefreshControl',
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  Check: 'Check',
  ChevronDown: 'ChevronDown',
  File: 'File',
  GitCommit: 'GitCommit',
  X: 'X',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#888888' }),
}));

function mountNode(node: React.ReactElement): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(node);
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

function centeredContent(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.find(node => String(node.type) === 'CenteredState');
}

describe('Files pane full-body states', () => {
  it('centers the terminal message without local bottom padding', () => {
    const renderer = mountNode(
      createElement(TabStateMessage, { title: 'Access denied', message: 'No access.' })
    );
    expect(centeredContent(renderer).findByProps({ children: 'No access.' })).toBeDefined();
    expect(
      renderer.root.findAll(
        node =>
          (node.props.style as { paddingBottom?: number } | undefined)?.paddingBottom !== undefined
      )
    ).toHaveLength(0);
  });

  it.each([0, 2])('centers the empty or waiting body for %s reported files', changedFiles => {
    const renderer = mountNode(createElement(EmptyFilesView, { changedFiles }));
    expect(centeredContent(renderer)).toBeDefined();
    const texts = renderer.root.findAll(node => String(node.type) === 'Text');
    expect(
      texts.some(node =>
        String(node.props.children).includes(changedFiles === 0 ? 'No files' : 'loading')
      )
    ).toBe(true);
  });

  it('passes refresh to the single centered scroller in the waiting body', () => {
    const refreshControl = createElement(RefreshControl, { refreshing: false });
    const renderer = mountNode(createElement(EmptyFilesView, { changedFiles: 2, refreshControl }));
    const centered = centeredContent(renderer);
    expect(renderer.root.findAll(node => String(node.type) === 'CenteredState')).toHaveLength(1);
    expect(renderer.root.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(0);
    expect(centered.props.refreshControl).toBe(refreshControl);
    expect(
      centered.findByProps({ children: 'Files are still loading. Pull to refresh.' })
    ).toBeDefined();
  });

  it('keeps the Overview action inside the centered body', () => {
    const onRequestOverview = vi.fn<() => void>();
    const renderer = mountNode(
      createElement(EmptyFilesView, { changedFiles: 0, onRequestOverview })
    );
    const cta = centeredContent(renderer).findByProps({ accessibilityLabel: 'Go to Overview tab' });
    act(() => {
      (cta.props.onPress as () => void)();
    });
    expect(onRequestOverview).toHaveBeenCalledOnce();
  });
});

describe('HunkHeaderRow code direction', () => {
  // The header is a code literal ("@@ -0,0 +1,82 @@"). Under the interface's
  // RTL base direction its runs reorder — the "+"/"-" land on the wrong side of
  // their numbers and the ranges swap ends — so the header names its own
  // left-to-right direction, like the diff lines below it.
  it('names the left-to-right base direction on the header text', () => {
    const renderer = mountNode(createElement(HunkHeaderRow, { header: '@@ -0,0 +1,82 @@' }));

    const [headerText] = renderer.root.findAll(node => String(node.type) === 'Text');
    if (headerText === undefined) {
      throw new Error('expected the hunk header text');
    }
    const style = headerText.props.style as { direction?: string; writingDirection?: string };
    expect(style.direction).toBe('ltr');
    expect(style.writingDirection).toBe('ltr');
  });
});

describe('PaginationRow', () => {
  function renderPaginationRow() {
    const renderer = mountNode(
      createElement(PaginationRow, {
        state: 'no-pages',
        loadedFiles: 1,
        totalFiles: 5,
        onRetry: vi.fn<() => void>(),
        onFetchAll: vi.fn<() => void>(),
      })
    );
    return renderer.root
      .findAll(node => String(node.type) === 'Text')
      .map(node => String(node.props.children));
  }

  // The count handed to i18next picks the plural category. It must be the
  // loaded count, because the catalogs inflect the participle on the loaded
  // number — French says "1 fichier chargé sur 5", not the plural
  // "1 fichiers chargés sur 5" a total-keyed category renders.
  it('keys the plural category on the loaded count, not the total', async () => {
    await i18n.changeLanguage('fr');
    try {
      expect(renderPaginationRow()).toContain('1 fichier chargé sur 5');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('announces the failure as an alert while keeping the retry action', () => {
    platformMock.os = 'ios';
    accessibilityMock.announceForAccessibility.mockClear();
    const onRetry = vi.fn<() => void>();
    const renderer = mountNode(
      createElement(PaginationRow, {
        state: 'error',
        loadedFiles: 2,
        totalFiles: 5,
        onRetry,
        onFetchAll: vi.fn<() => void>(),
      })
    );
    const [retry] = renderer.root.findAll(node => String(node.type) === 'Pressable');
    const [message] = renderer.root.findAll(node => String(node.type) === 'Text');
    if (retry === undefined || message === undefined) {
      throw new Error('expected the pagination retry control and error text');
    }
    expect(retry.props.accessibilityRole).toBe('button');
    const retryOnPress = retry.props.onPress as () => void;
    expect(retryOnPress).toBe(onRetry);
    expect(message.props.accessibilityRole).toBe('alert');
    expect(message.props.accessibilityLiveRegion).toBe('polite');
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledExactlyOnceWith(
      'Failed to load more files — tap to retry'
    );
    retryOnPress();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('ExpandSeparatorRow announcement', () => {
  // The press loads a 20-line window and the loader clamps it to the gap's own
  // end, so a short known gap reveals fewer lines than the default window. The
  // accessible name must carry the revealed count, not the requested one.
  function renderRow(
    state: ExpandSeparatorItem['state'],
    startLine: number,
    endLine: number
  ): { label: string; text: string } {
    const item: ExpandSeparatorItem = {
      kind: 'expand-separator',
      key: `gap:a.ts:${startLine}`,
      filePath: 'a.ts',
      ref: { owner: 'sample', repo: 'review-copy', number: 1, ref: 'head' },
      context: { gapIndex: -1, startLine, endLine },
      state,
    };
    const renderer = mountNode(
      createElement(ExpandSeparatorRow, { item, onLoad: () => undefined })
    );
    const [expand] = renderer.root.findAll(node => node.props.accessibilityRole === 'button');
    const [text] = renderer.root.findAll(node => String(node.type) === 'Text');
    if (expand === undefined || text === undefined) {
      throw new Error('expected the expand control and its text');
    }
    return { label: String(expand.props.accessibilityLabel), text: String(text.props.children) };
  }

  it('names the five lines a short known gap reveals', () => {
    expect(renderRow('idle', 1, 5)).toEqual({
      text: 'Expand 5 lines (1–5)',
      label: 'Expand 5 lines of context',
    });
  });

  it('keys the announced plural category on the revealed count', async () => {
    await i18n.changeLanguage('fr');
    try {
      expect(renderRow('idle', 1, 1)).toEqual({
        text: 'Afficher 1 ligne (1–1)',
        label: 'Afficher 1 ligne de contexte',
      });
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('announces the visible message once the row has loaded part of the gap', () => {
    expect(renderRow('partial', 6, 8)).toEqual({
      text: 'Expand more 3 lines (6–8)',
      label: 'Expand more 3 lines (6–8)',
    });
  });

  it('keeps the count-free message when the gap has no known end', () => {
    expect(renderRow('idle', 12, Number.POSITIVE_INFINITY)).toEqual({
      text: 'Expand context',
      label: 'Expand context',
    });
  });
});
