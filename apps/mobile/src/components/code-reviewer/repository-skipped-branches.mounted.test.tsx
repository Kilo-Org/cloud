/* eslint-disable max-lines -- one mounted suite covers the section, sheet states, validation, merge and discard guard */

import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { type ComponentProps, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import { RepositorySkippedBranches } from './repository-skipped-branches';

type ConfirmRequest = {
  title?: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm?: () => void;
};

const state = vi.hoisted(() => ({
  confirmRequests: [] as ConfirmRequest[],
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/agents/session-page-sheet', () => ({
  SessionPageSheet: 'SessionPageSheet',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/input', () => ({ Input: 'TextInput' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/icons', () => ({ GitBranch: 'GitBranch' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (request: ConfirmRequest) => {
      state.confirmRequests.push(request);
    },
    dialog: null,
  }),
}));
vi.mock('@/lib/format', () => ({ formatNumber: String }));
vi.mock('@/lib/input-suggestions', () => ({ REWRITTEN_INPUT_AUTO_CORRECT: false }));
vi.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}));

type Props = ComponentProps<typeof RepositorySkippedBranches>;

const REPOSITORIES = [
  { id: 1, fullName: 'acme/api' },
  { id: 2, fullName: 'acme/web' },
] as const;

const EXCLUSIONS: RepositoryExcludedBaseBranchesInput[] = [
  { repositoryId: 1, repoFullName: 'acme/api', branches: ['main', 'develop'] },
  { repositoryId: 2, repoFullName: 'acme/web', branches: ['release'] },
];

function nodesByType(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

function rowFrame(renderer: TestRenderer.ReactTestRenderer, title: string) {
  const node = nodesByType(renderer, 'RowFrame').find(
    candidate => (candidate.props as { title?: string }).title === title
  );
  if (!node) {
    throw new Error(`no RowFrame titled ${title}`);
  }
  return node;
}

function branchRowTitles(renderer: TestRenderer.ReactTestRenderer): string[] {
  return nodesByType(renderer, 'RowFrame')
    .filter(node => (node.props as { trailing?: { kind?: string } }).trailing?.kind === 'action')
    .map(node => String((node.props as { title?: string }).title));
}

function sheetHeader(renderer: TestRenderer.ReactTestRenderer) {
  const [header] = nodesByType(renderer, 'SheetHeader');
  if (!header) {
    throw new Error('no SheetHeader rendered');
  }
  return header;
}

function hasSheet(renderer: TestRenderer.ReactTestRenderer): boolean {
  return nodesByType(renderer, 'SessionPageSheet').length > 0;
}

function statusMessage(renderer: TestRenderer.ReactTestRenderer): unknown {
  return nodesByType(renderer, 'AccessibleStatus')[0]?.props.message;
}

function mount(overrides: Partial<Props> = {}) {
  const onSave = vi
    .fn<(next: RepositoryExcludedBaseBranchesInput[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  act(() => {
    rendererRef.current = TestRenderer.create(
      createElement(RepositorySkippedBranches, {
        repositories: REPOSITORIES,
        exclusions: EXCLUSIONS,
        disabled: false,
        onSave,
        ...overrides,
      })
    );
  });
  const renderer = rendererRef.current;
  if (!renderer) {
    throw new Error('RepositorySkippedBranches did not mount');
  }
  return { renderer, onSave };
}

function openSheet(renderer: TestRenderer.ReactTestRenderer, repository = 'acme/api') {
  act(() => {
    (rowFrame(renderer, repository).props as { onPress?: () => void }).onPress?.();
  });
}

function inputNode(renderer: TestRenderer.ReactTestRenderer) {
  const [input] = nodesByType(renderer, 'TextInput');
  if (!input) {
    throw new Error('no branch input rendered');
  }
  return input;
}

function changeInput(renderer: TestRenderer.ReactTestRenderer, value: string) {
  const onChangeText = inputNode(renderer).props.onChangeText as
    | ((text: string) => void)
    | undefined;
  if (!onChangeText) {
    throw new Error('branch input has no change handler');
  }
  act(() => {
    onChangeText(value);
  });
}

function pressAdd(renderer: TestRenderer.ReactTestRenderer) {
  const addLabel = i18n.t('codeReviewer.repoSkippedBranches.addAction');
  const button = nodesByType(renderer, 'Button').find(
    node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === addLabel
  );
  if (!button) {
    throw new Error('no Add branch button rendered');
  }
  act(() => {
    (button.props as { onPress?: () => void }).onPress?.();
  });
}

function removeBranch(renderer: TestRenderer.ReactTestRenderer, branch: string) {
  const row = rowFrame(renderer, branch);
  const onPress = (row.props as { trailing?: { onPress?: () => void } }).trailing?.onPress;
  if (!onPress) {
    throw new Error(`branch ${branch} has no remove action`);
  }
  act(() => {
    onPress();
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function pressSave(renderer: TestRenderer.ReactTestRenderer) {
  act(() => {
    (sheetHeader(renderer).props as { onDone?: () => void }).onDone?.();
  });
  await flush();
}

beforeEach(() => {
  state.confirmRequests = [];
});

afterEach(async () => {
  if (i18n.language !== 'en') {
    await i18n.changeLanguage('en');
  }
});

describe('RepositorySkippedBranches section', () => {
  it('lists each selected repository with its branch-count subtitle and opens the sheet', () => {
    const { renderer } = mount();

    expect(rowFrame(renderer, 'acme/api')).toBeDefined();
    expect(rowFrame(renderer, 'acme/web')).toBeDefined();
    expect(
      (rowFrame(renderer, 'acme/api').props as { subtitle?: { text?: string } }).subtitle?.text
    ).toBe(
      i18n.t('codeReviewer.repoSkippedBranches.branchCount', {
        count: 2,
        displayCount: '2',
      })
    );
    expect(
      (rowFrame(renderer, 'acme/web').props as { subtitle?: { text?: string } }).subtitle?.text
    ).toBe(
      i18n.t('codeReviewer.repoSkippedBranches.branchCount', {
        count: 1,
        displayCount: '1',
      })
    );

    expect(hasSheet(renderer)).toBe(false);
    openSheet(renderer);
    expect(hasSheet(renderer)).toBe(true);
    const headerProps = sheetHeader(renderer).props as { eyebrow?: string; title?: string };
    expect(headerProps.eyebrow).toBe('acme/api');
    expect(headerProps.title).toBe(i18n.t('codeReviewer.repoSkippedBranches.sheetTitle'));
  });

  it('matches numeric and string repository ids strictly when showing each row', () => {
    const { renderer } = mount({
      repositories: [
        { id: 17, fullName: 'acme/numeric' },
        { id: '17', fullName: 'acme/string' },
      ],
      exclusions: [
        { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['main'] },
        { repositoryId: '17', repoFullName: 'acme/string', branches: ['release', 'hotfix'] },
      ],
    });

    expect(
      (rowFrame(renderer, 'acme/numeric').props as { subtitle?: { text?: string } }).subtitle?.text
    ).toBe(
      i18n.t('codeReviewer.repoSkippedBranches.branchCount', {
        count: 1,
        displayCount: '1',
      })
    );
    expect(
      (rowFrame(renderer, 'acme/string').props as { subtitle?: { text?: string } }).subtitle?.text
    ).toBe(
      i18n.t('codeReviewer.repoSkippedBranches.branchCount', {
        count: 2,
        displayCount: '2',
      })
    );
  });
});

describe('RepositorySkippedBranchesSheet states and editing', () => {
  it('shows the empty state when the repository has no skipped branches', () => {
    const { renderer } = mount({
      exclusions: [{ repositoryId: 1, repoFullName: 'acme/api', branches: [] }],
    });
    openSheet(renderer);

    expect(nodesByType(renderer, 'EmptyState')).toHaveLength(1);
    expect(branchRowTitles(renderer)).toEqual([]);
  });

  it('validates blank, invalid, duplicate and case-sensitive branch names and trims accepted input', () => {
    const { renderer } = mount({ exclusions: [] });
    openSheet(renderer);

    changeInput(renderer, '   ');
    pressAdd(renderer);
    expect(statusMessage(renderer)).toBe(i18n.t('codeReviewer.repoSkippedBranches.errorBlank'));
    expect(branchRowTitles(renderer)).toEqual([]);

    for (const invalid of ['feat branch', 'bad\u0007name', 'a'.repeat(256)]) {
      changeInput(renderer, invalid);
      pressAdd(renderer);
      expect(statusMessage(renderer)).toBe(i18n.t('codeReviewer.repoSkippedBranches.errorInvalid'));
      expect(branchRowTitles(renderer)).toEqual([]);
    }

    changeInput(renderer, '  main  ');
    pressAdd(renderer);
    expect(branchRowTitles(renderer)).toEqual(['main']);
    expect(statusMessage(renderer)).toBeNull();

    changeInput(renderer, 'main');
    pressAdd(renderer);
    expect(statusMessage(renderer)).toBe(i18n.t('codeReviewer.repoSkippedBranches.errorDuplicate'));
    expect(branchRowTitles(renderer)).toEqual(['main']);

    changeInput(renderer, 'Main');
    pressAdd(renderer);
    expect(branchRowTitles(renderer)).toEqual(['main', 'Main']);
  });

  it('saves the edited list through merge while preserving other repositories', async () => {
    const { renderer, onSave } = mount();
    openSheet(renderer, 'acme/api');

    changeInput(renderer, 'release');
    pressAdd(renderer);
    expect(branchRowTitles(renderer)).toEqual(['main', 'develop', 'release']);

    await pressSave(renderer);

    expect(onSave).toHaveBeenCalledWith([
      {
        repositoryId: 1,
        repoFullName: 'acme/api',
        branches: ['main', 'develop', 'release'],
      },
      { repositoryId: 2, repoFullName: 'acme/web', branches: ['release'] },
    ]);
    expect(hasSheet(renderer)).toBe(false);
  });

  it('removes the repository entry when the last skipped branch is removed', async () => {
    const { renderer, onSave } = mount({
      exclusions: [
        { repositoryId: 1, repoFullName: 'acme/api', branches: ['main'] },
        { repositoryId: 2, repoFullName: 'acme/web', branches: ['release'] },
      ],
    });
    openSheet(renderer, 'acme/api');

    removeBranch(renderer, 'main');
    expect(branchRowTitles(renderer)).toEqual([]);
    expect(nodesByType(renderer, 'EmptyState')).toHaveLength(1);

    await pressSave(renderer);

    const saved = onSave.mock.calls[0]?.[0];
    expect(saved).toEqual([{ repositoryId: 2, repoFullName: 'acme/web', branches: ['release'] }]);
    expect(saved?.some(entry => entry.branches.length === 0)).toBe(false);
  });

  it('keeps the draft open with an inline error when saving fails', async () => {
    const { renderer, onSave } = mount({
      exclusions: [{ repositoryId: 1, repoFullName: 'acme/api', branches: ['main'] }],
    });
    onSave.mockRejectedValueOnce(new Error('network down'));
    openSheet(renderer, 'acme/api');

    changeInput(renderer, 'release');
    pressAdd(renderer);
    await pressSave(renderer);

    expect(hasSheet(renderer)).toBe(true);
    expect(branchRowTitles(renderer)).toEqual(['main', 'release']);
    expect(statusMessage(renderer)).toBe(i18n.t('codeReviewer.repoSkippedBranches.saveFailed'));
  });

  it('shows the saving state while the save is in flight and closes after it resolves', async () => {
    const { renderer, onSave } = mount({
      exclusions: [{ repositoryId: 1, repoFullName: 'acme/api', branches: ['main'] }],
    });
    const gate = Promise.withResolvers<undefined>();
    onSave.mockReturnValueOnce(gate.promise);
    openSheet(renderer, 'acme/api');

    changeInput(renderer, 'release');
    pressAdd(renderer);
    act(() => {
      (sheetHeader(renderer).props as { onDone?: () => void }).onDone?.();
    });
    await flush();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(
      (sheetHeader(renderer).props as { doneBusy?: boolean; doneDisabled?: boolean }).doneBusy
    ).toBe(true);
    expect((sheetHeader(renderer).props as { doneDisabled?: boolean }).doneDisabled).toBe(true);
    expect(hasSheet(renderer)).toBe(true);

    gate.resolve(undefined);
    await flush();
    expect(hasSheet(renderer)).toBe(false);
  });

  it('asks with useConfirmDialog before discarding dirty edits, and closes clean ones directly', () => {
    const { renderer } = mount({
      exclusions: [{ repositoryId: 1, repoFullName: 'acme/api', branches: ['main'] }],
    });
    openSheet(renderer, 'acme/api');

    // Clean Cancel closes without asking.
    act(() => {
      (sheetHeader(renderer).props as { onCancel?: () => void }).onCancel?.();
    });
    expect(state.confirmRequests).toHaveLength(0);
    expect(hasSheet(renderer)).toBe(false);

    // Dirty Cancel and Android Back ask first; Keep editing keeps the draft.
    openSheet(renderer, 'acme/api');
    removeBranch(renderer, 'main');
    act(() => {
      (sheetHeader(renderer).props as { onCancel?: () => void }).onCancel?.();
    });
    expect(hasSheet(renderer)).toBe(true);
    expect(state.confirmRequests).toHaveLength(1);
    const request = state.confirmRequests[0];
    expect(request?.title).toBe(i18n.t('common.discardChangesTitle'));
    expect(request?.confirmLabel).toBe(i18n.t('common.discard'));
    expect(request?.cancelLabel).toBe(i18n.t('common.keepEditing'));

    const dismissAnswers: (boolean | undefined)[] = [];
    act(() => {
      const sheet = nodesByType(renderer, 'SessionPageSheet')[0];
      dismissAnswers.push(
        (sheet?.props as { onRequestDismiss?: () => boolean } | undefined)?.onRequestDismiss?.()
      );
    });
    expect(dismissAnswers[0]).toBe(false);
    expect(state.confirmRequests).toHaveLength(2);

    act(() => {
      request?.onConfirm?.();
    });
    expect(hasSheet(renderer)).toBe(false);
  });
});
