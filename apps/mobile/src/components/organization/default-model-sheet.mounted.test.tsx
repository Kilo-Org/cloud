import { createElement, type ReactNode } from 'react';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { DefaultModelSheetView } from './default-model-sheet';

const ORG_AUTO_MODEL_ID = KILO_AUTO_MODEL_TIERS.organization.id;
const CLAUDE = { id: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' };
const GPT = { id: 'openai/gpt-5', name: 'GPT-5' };
const OPTIONS = [CLAUDE, GPT, { id: ORG_AUTO_MODEL_ID, name: 'Organization Auto' }];

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/i18n', () => ({ i18n: { language: 'en', t: (key: string) => key } }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock('@shopify/flash-list', async () => {
  const { createElement: h, forwardRef, Fragment, useImperativeHandle } = await import('react');
  return {
    FlashList: forwardRef(
      (
        props: {
          data?: unknown[];
          keyExtractor?: (item: unknown, index: number) => string;
          renderItem?: (info: { item: unknown; index: number }) => ReactNode;
        },
        ref
      ) => {
        useImperativeHandle(ref, () => ({ scrollToOffset: () => undefined }), []);
        return h(
          'FlashList',
          props,
          (props.data ?? []).map((item, index) =>
            h(
              Fragment,
              { key: props.keyExtractor?.(item, index) ?? index },
              props.renderItem?.({ item, index })
            )
          )
        );
      }
    ),
  };
});
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/search-field', () => ({ SearchField: 'SearchField' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ Search: 'Search' }));
vi.mock('@/lib/screen-insets', () => ({ useSideInsetStyle: () => ({}) }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({ background: '#fff' }) }));
vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useSaveOrgDefaultModel: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@/lib/hooks/use-surface-feedback', () => ({
  useSurfaceFeedback: () => ({
    feedback: { status: 'idle' },
    failure: null,
    begin: vi.fn(),
    clearWhere: vi.fn(),
  }),
}));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

type ViewProps = Parameters<typeof DefaultModelSheetView>[0];

function mountView(overrides: Partial<ViewProps> = {}): ReactTestInstance {
  act(() => {
    renderer = TestRenderer.create(
      createElement(DefaultModelSheetView, {
        options: OPTIONS,
        currentDefaultModel: null,
        canEdit: true,
        onSave: () => undefined,
        onReset: () => undefined,
        onClose: () => undefined,
        ...overrides,
      })
    );
  });
  if (!renderer) {
    throw new Error('missing sheet view renderer');
  }
  return renderer.root;
}

function buttons(root: ReactTestInstance) {
  return root.findAllByType('Button' as never);
}

function saveButton(root: ReactTestInstance) {
  const buttonsList = buttons(root);
  const save = buttonsList.at(-1);
  if (!save) {
    throw new Error('missing Save button');
  }
  return save;
}

function resetButton(root: ReactTestInstance) {
  const buttonsList = buttons(root);
  return buttonsList.length > 1 ? buttonsList[0] : undefined;
}

function texts(root: ReactTestInstance): string[] {
  return root
    .findAllByType('Text' as never)
    .map(node => node.props.children)
    .filter((value): value is string => typeof value === 'string');
}

describe('DefaultModelSheetView', () => {
  it('excludes Organization Auto from the selectable rows and saves the chosen model', () => {
    const onSave = vi.fn<(modelId: string) => void>();
    const root = mountView({ onSave });

    const rows = root.findAllByType('ChoiceRow' as never);
    expect(rows).toHaveLength(2);
    expect(rows.map(row => row.props.label)).toEqual(['Claude Sonnet 4.5', 'GPT-5']);
    expect(saveButton(root).props.disabled).toBe(true);
    expect(resetButton(root)).toBeUndefined();

    const firstRow = rows[0];
    if (!firstRow) {
      throw new Error('missing first model row');
    }
    act(() => {
      (firstRow.props.onPress as () => void)();
    });
    expect(saveButton(root).props.disabled).toBe(false);
    act(() => {
      (saveButton(root).props.onPress as () => void)();
    });
    expect(onSave).toHaveBeenCalledWith(CLAUDE.id);
  });

  it('shows Reset when a default is pinned and resets to the global default', () => {
    const onReset = vi.fn<() => void>();
    const root = mountView({ currentDefaultModel: CLAUDE.id, onReset });

    const reset = resetButton(root);
    if (!reset) {
      throw new Error('missing Reset button');
    }
    expect(reset.props.disabled).toBe(false);
    act(() => {
      (reset.props.onPress as () => void)();
    });
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('shows the localized Organization Auto label, notice and disabled actions', () => {
    const onSave = vi.fn<(modelId: string) => void>();
    const onReset = vi.fn<() => void>();
    const root = mountView({ currentDefaultModel: ORG_AUTO_MODEL_ID, onSave, onReset });

    expect(texts(root)).toContain('models.auto.organization');
    const statuses = root.findAllByType('AccessibleStatus' as never);
    expect(
      statuses.some(
        status => status.props.message === 'organizationModelAccess.defaultModel.orgAutoNotice'
      )
    ).toBe(true);
    expect(root.findAllByType('ChoiceRow' as never).map(row => row.props.label)).toEqual([
      'Claude Sonnet 4.5',
      'GPT-5',
    ]);
    expect(saveButton(root).props.disabled).toBe(true);
    expect(resetButton(root)?.props.disabled).toBe(true);
    act(() => {
      (saveButton(root).props.onPress as () => void)();
    });
    expect(onSave).not.toHaveBeenCalled();
    expect(onReset).not.toHaveBeenCalled();
  });

  it('renders read-only copy and disables editing for a viewer without permission', () => {
    const root = mountView({ canEdit: false, currentDefaultModel: GPT.id });

    const statuses = root.findAllByType('AccessibleStatus' as never);
    expect(
      statuses.some(status => status.props.message === 'organizationModelAccess.readOnly')
    ).toBe(true);
    expect(root.findAllByType('ChoiceRow' as never).every(row => row.props.disabled)).toBe(true);
    expect(saveButton(root).props.disabled).toBe(true);
    expect(resetButton(root)?.props.disabled).toBe(true);
  });

  it('renders skeleton rows while loading', () => {
    const root = mountView({ isLoading: true });

    expect(root.findAllByType('RowSkeleton' as never).length).toBeGreaterThan(0);
    expect(root.findAllByType('ChoiceRow' as never)).toHaveLength(0);
    expect(root.findAllByType('SearchField' as never)).toHaveLength(0);
  });

  it('renders a retryable error state', () => {
    const onRetry = vi.fn<() => void>();
    const root = mountView({ isError: true, onRetry });

    const error = root.findAllByType('QueryError' as never)[0];
    if (!error) {
      throw new Error('missing QueryError');
    }
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders the empty state when the organization has no allowed models', () => {
    const root = mountView({ options: [] });

    const empty = root.findAllByType('EmptyState' as never)[0];
    expect(empty?.props.title).toBe('organizationModelAccess.defaultModel.emptyTitle');
    expect(root.findAllByType('ChoiceRow' as never)).toHaveLength(0);
  });

  it('filters the model rows through the search field and shows no matches', () => {
    const root = mountView();
    const search = root.findByType('SearchField' as never);

    act(() => {
      (search.props.onChangeText as (value: string) => void)('gpt');
    });
    expect(root.findAllByType('ChoiceRow' as never).map(row => row.props.label)).toEqual(['GPT-5']);

    act(() => {
      (root.findByType('SearchField' as never).props.onChangeText as (value: string) => void)(
        'missing'
      );
    });
    const empty = root.findAllByType('EmptyState' as never)[0];
    expect(empty?.props.title).toBe('organizationModelAccess.defaultModel.noMatchesTitle');
  });
});
