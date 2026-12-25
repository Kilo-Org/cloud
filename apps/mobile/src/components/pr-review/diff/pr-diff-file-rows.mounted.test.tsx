// The header row paints a file's status and its added/removed counts. Android
// mirrors the row in a right-to-left interface, and each count is its own run
// whose leading sign is a neutral — without a left-to-right isolate the RTL
// paragraph takes the sign and `+3` paints as `3+`, so the pair reads backwards.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { FileHeaderRow, MarkViewedToggle } from './pr-diff-file-rows';
import { LTR_ISOLATE_CLOSE, LTR_ISOLATE_OPEN } from '@/lib/bidi';
import {
  applyViewedFilesToggle,
  resetViewedFilesStoreForTests,
} from '@/lib/pr-review/diff/viewed-files-store';

const viewedFilesMocks = vi.hoisted(() => {
  const durable: string[] = [];
  return {
    durable,
    getViewedFiles: vi.fn(() => Promise.resolve([...durable])),
    toggleViewedFile: vi.fn((input: { path: string }) => {
      const index = durable.indexOf(input.path);
      if (index === -1) {
        durable.push(input.path);
      } else {
        durable.splice(index, 1);
      }
      return Promise.resolve();
    }),
    viewedFilesKey: (ref: { owner: string; repo: string; number: number }) =>
      `${ref.owner}/${ref.repo}#${ref.number}`,
  };
});
vi.mock('@/lib/pr-review/viewed-files', () => ({
  getViewedFiles: viewedFilesMocks.getViewedFiles,
  toggleViewedFile: viewedFilesMocks.toggleViewedFile,
  viewedFilesKey: viewedFilesMocks.viewedFilesKey,
}));

const i18nManager = vi.hoisted(() => ({ isRTL: false }));
vi.mock('react-native', () => ({
  I18nManager: i18nManager,
  Pressable: 'Pressable',
  Text: 'Text',
  View: 'View',
}));
vi.mock('@rn-primitives/slot', () => ({ Text: 'Slot.Text' }));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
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

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  i18nManager.isRTL = false;
});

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

describe('FileHeaderRow scoped viewed toggle', () => {
  beforeEach(() => {
    resetViewedFilesStoreForTests();
    viewedFilesMocks.durable.length = 0;
    viewedFilesMocks.getViewedFiles.mockClear();
    viewedFilesMocks.toggleViewedFile.mockClear();
  });

  it('reads its path from the store and stays in sync after a toggle', async () => {
    viewedFilesMocks.durable.push('src/greeting.ts');
    const viewedRef = { owner: 'octocat', repo: 'hello-world', number: 7 };
    const onToggle = vi.fn<(path: string, viewed: boolean) => void>();
    act(() => {
      renderer = TestRenderer.create(
        createElement(FileHeaderRow, {
          file: {
            path: 'src/greeting.ts',
            previousPath: null,
            status: 'modified',
            additions: 3,
            deletions: 1,
            patch: null,
            patchMissing: false,
          },
          expanded: false,
          hasDiff: true,
          viewedToggle: { ref: viewedRef, headSha: 'sha', onToggle },
          onToggleExpand: () => undefined,
        })
      );
    });
    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });
    if (!renderer) {
      throw new Error('the row did not render');
    }
    const toggle = renderer.root.findByType(MarkViewedToggle);
    expect(toggle.props.viewed).toBe(true);

    act(() => {
      (toggle.props.onToggle as () => void)();
    });
    expect(onToggle).toHaveBeenCalledWith('src/greeting.ts', true);

    let toggling: Promise<void> | undefined = undefined;
    act(() => {
      toggling = applyViewedFilesToggle(viewedRef, 'sha', 'src/greeting.ts');
    });
    await act(async () => {
      await toggling;
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });
    expect(renderer.root.findByType(MarkViewedToggle).props.viewed).toBe(false);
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
