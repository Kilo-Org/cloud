import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { DefaultModelSheet, DefaultModelSheetView } from './default-model-sheet';

const mutation = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  isPending: false,
}));

vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useConfigureOrgDefaultBehavior: () => mutation,
}));
vi.mock('@/components/ui/sheet', async () => {
  const React = await import('react');
  return {
    Sheet: (props: { visible: boolean; children?: unknown }) =>
      props.visible ? React.createElement('Sheet', null, props.children as never) : null,
  };
});
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/screen-footer', () => ({ ScreenFooter: 'ScreenFooter' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/radio-group', () => ({ RadioGroup: 'RadioGroup' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ PackageSearch: 'PackageSearch' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));

const noop = () => undefined;

const CANDIDATES = [
  { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
  { id: 'openai/gpt-4.1', name: 'GPT-4.1' },
];

let renderer: ReactTestRenderer | undefined = undefined;

async function mount(element: ReturnType<typeof createElement>) {
  const view = await renderWithProviders(element);
  renderer = view.renderer;
  return view.renderer.root;
}

function propsOf(node: ReactTestRenderer['root']): Record<string, unknown> {
  return node.props as Record<string, unknown>;
}

function buttons(root: ReactTestRenderer['root']) {
  return root.findAll(node => Object.is(node.type, 'Button'));
}

function buttonWithText(root: ReactTestRenderer['root'], label: string) {
  return buttons(root).find(button =>
    button.findAll(node => Object.is(node.type, 'Text')).some(node => node.props.children === label)
  );
}

function press(node: ReactTestInstance | undefined) {
  if (node === undefined) {
    throw new Error('test node not found');
  }
  (node.props.onPress as () => void)();
}

beforeEach(() => {
  mutation.mutateAsync.mockReset();
  mutation.mutateAsync.mockResolvedValue(undefined);
  mutation.isPending = false;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('DefaultModelSheetView states', () => {
  const baseProps = {
    visible: true,
    candidates: CANDIDATES,
    phase: 'ready' as const,
    selectedModel: 'openai/gpt-4.1',
    canEdit: true,
    saving: false,
    onSelectModel: vi.fn<() => void>(),
    onSave: vi.fn<() => void>(),
    onReset: vi.fn<() => void>(),
    onRetry: vi.fn<() => void>(),
    onClose: noop,
  };

  it('shows loading skeletons and disables saving', async () => {
    const root = await mount(
      createElement(DefaultModelSheetView, {
        ...baseProps,
        phase: 'loading',
        currentDefaultModel: 'anthropic/claude-sonnet-4',
      })
    );

    expect(root.findAll(node => Object.is(node.type, 'RowSkeleton'))).toHaveLength(3);
    expect(propsOf(buttonWithText(root, i18n.t('common.save')) ?? root).disabled).toBe(true);
  });

  it('shows the empty state and still offers the global reset for an active auto default', async () => {
    const onReset = vi.fn<() => void>();
    const root = await mount(
      createElement(DefaultModelSheetView, {
        ...baseProps,
        candidates: [],
        currentDefaultModel: 'kilo-auto/org',
        selectedModel: '',
        onReset,
      })
    );

    const empty = root.find(node => Object.is(node.type, 'EmptyState'));
    expect(empty.props.title).toBe(i18n.t('common.noModelsAvailable'));
    const reset = buttonWithText(root, i18n.t('organizationModelAccess.defaultModelSheet.reset'));
    expect(reset).toBeDefined();
    act(() => {
      press(reset);
    });
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('shows the error state with a retry action', async () => {
    const onRetry = vi.fn<() => void>();
    const root = await mount(
      createElement(DefaultModelSheetView, {
        ...baseProps,
        phase: 'error',
        currentDefaultModel: 'anthropic/claude-sonnet-4',
        onRetry,
      })
    );

    const error = root.find(node => Object.is(node.type, 'QueryError'));
    expect(error.props.title).toBe(i18n.t('organizationModelAccess.defaultModelSheet.loadError'));
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('selects a candidate and saves or resets when editable', async () => {
    const onSelectModel = vi.fn<() => void>();
    const onSave = vi.fn<() => void>();
    const onReset = vi.fn<() => void>();
    const root = await mount(
      createElement(DefaultModelSheetView, {
        ...baseProps,
        currentDefaultModel: 'kilo-auto/org',
        onSelectModel,
        onSave,
        onReset,
      })
    );

    const rows = root.findAll(node => Object.is(node.type, 'ChoiceRow'));
    expect(rows.map(row => row.props.label)).toEqual(['Claude Sonnet 4', 'GPT-4.1']);
    expect(rows[1]?.props.selected).toBe(true);
    act(() => {
      press(rows[0]);
    });
    expect(onSelectModel).toHaveBeenCalledWith('anthropic/claude-sonnet-4');

    const save = buttonWithText(root, i18n.t('common.save'));
    const reset = buttonWithText(root, i18n.t('organizationModelAccess.defaultModelSheet.reset'));
    expect(save?.props.disabled).toBe(false);
    expect(reset?.props.disabled).toBe(false);
    act(() => {
      press(save);
      press(reset);
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('keeps all actions read-only for a viewer', async () => {
    const root = await mount(
      createElement(DefaultModelSheetView, {
        ...baseProps,
        canEdit: false,
        currentDefaultModel: 'kilo-auto/org',
      })
    );

    const rows = root.findAll(node => Object.is(node.type, 'ChoiceRow'));
    expect(rows.every(row => row.props.disabled === true)).toBe(true);
    const save = buttonWithText(root, i18n.t('common.save'));
    const reset = buttonWithText(root, i18n.t('organizationModelAccess.defaultModelSheet.reset'));
    expect(save?.props.disabled).toBe(true);
    expect(reset?.props.disabled).toBe(true);
  });
});

describe('DefaultModelSheet connected behavior', () => {
  it('filters Organization Auto and saves a specific model', async () => {
    const onClose = vi.fn<() => void>();
    const root = await mount(
      createElement(DefaultModelSheet, {
        visible: true,
        organizationId: 'org-1',
        canEdit: true,
        currentDefaultModel: 'kilo-auto/org',
        models: [
          { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
          { id: 'kilo-auto/org', name: 'Organization Auto' },
          { id: 'openai/gpt-4.1', name: 'GPT-4.1' },
        ],
        onClose,
      })
    );

    const rows = root.findAll(node => Object.is(node.type, 'ChoiceRow'));
    expect(rows.map(row => row.props.label)).toEqual(['Claude Sonnet 4', 'GPT-4.1']);
    act(() => {
      press(rows[0]);
    });
    const save = buttonWithText(root, i18n.t('common.save'));
    expect(save?.props.disabled).toBe(false);
    await act(async () => {
      press(save);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mutation.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      behavior: 'specific',
      specific_model: 'anthropic/claude-sonnet-4',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('resets an active Organization Auto default to the global default', async () => {
    const onClose = vi.fn<() => void>();
    const root = await mount(
      createElement(DefaultModelSheet, {
        visible: true,
        organizationId: 'org-1',
        canEdit: true,
        currentDefaultModel: 'kilo-auto/org',
        models: [{ id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' }],
        onClose,
      })
    );

    const reset = buttonWithText(root, i18n.t('organizationModelAccess.defaultModelSheet.reset'));
    await act(async () => {
      press(reset);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mutation.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      behavior: 'global',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
