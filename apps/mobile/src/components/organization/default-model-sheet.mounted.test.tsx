/* eslint-disable max-lines -- one mounted suite covers the row and every sheet state over a small mock harness. */
import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { type ComponentProps, createElement, type ReactNode } from 'react';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DefaultModelRow, DefaultModelSheet } from './default-model-sheet';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));
const layoutState = vi.hoisted(() => ({
  windowHeight: 800,
  insets: { top: 0, bottom: 0, left: 0, right: 0 },
}));

vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  useWindowDimensions: () => ({
    height: layoutState.windowHeight,
    width: 360,
    scale: 1,
    fontScale: 1,
  }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => layoutState.insets,
}));
vi.mock('@/lib/layout', () => ({ SCREEN_BODY_CLASS: '' }));
vi.mock('@/lib/server-error-copy', () => ({ knownServerErrorMessage: () => null }));
vi.mock('@/lib/organization/model-access', () => ({
  prepareSearchFields: (fields: readonly (string | undefined)[]) => fields,
  prepareSearchQuery: (query: string) => query.trim().toLocaleLowerCase(),
  matchesPreparedSearch: (fields: readonly (string | undefined)[], query: string) =>
    query === '' || fields.some(field => (field ?? '').toLocaleLowerCase().includes(query)),
}));
vi.mock('@/components/ui/sheet', async () => {
  const React = await import('react');
  return {
    Sheet: (props: { visible: boolean; children?: ReactNode }) =>
      props.visible ? React.createElement('Sheet', props, props.children) : null,
  };
});
vi.mock('@shopify/flash-list', async () => {
  const React = await import('react');
  return {
    FlashList: (props: {
      data: readonly unknown[];
      keyExtractor: (item: unknown) => string;
      renderItem: (info: { item: unknown; index: number }) => ReactNode;
      style?: unknown;
    }) =>
      React.createElement(
        'FlashList',
        { data: props.data, style: props.style },
        props.data.map((item, index) =>
          React.createElement(
            React.Fragment,
            { key: props.keyExtractor(item) },
            props.renderItem({ item, index })
          )
        )
      ),
  };
});
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/icons', () => ({ SearchX: 'SearchX', Settings2: 'Settings2' }));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: 'RowGroup',
  RowGroupItem: 'RowGroupItem',
  rowGroupPosition: ({ first, last }: { first: boolean; last: boolean }) => {
    if (first && last) {
      return 'only';
    }
    if (first) {
      return 'first';
    }
    if (last) {
      return 'last';
    }
    return 'middle';
  },
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/search-field', () => ({ SearchField: 'SearchField' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

const ORGANIZATION_AUTO_ID = KILO_AUTO_MODEL_TIERS.organization.id;
const MODELS = [
  { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
  { id: 'openai/gpt-5', name: 'GPT-5' },
];
const ORGANIZATION_AUTO_MODEL = { id: ORGANIZATION_AUTO_ID, name: 'Organization Auto' };

type SheetProps = ComponentProps<typeof DefaultModelSheet>;

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount(overrides: Partial<SheetProps> = {}): ReactTestInstance {
  const props: SheetProps = {
    visible: true,
    onClose: () => undefined,
    currentModel: undefined,
    models: MODELS,
    loading: false,
    error: false,
    onRetry: () => undefined,
    canEdit: true,
    onSave: () => Promise.resolve(),
    ...overrides,
  };
  act(() => {
    renderer = TestRenderer.create(createElement(DefaultModelSheet, props));
  });
  if (!renderer) {
    throw new Error('Missing sheet renderer');
  }
  return renderer.root;
}

function choice(root: ReactTestInstance, testID: string): ReactTestInstance {
  const matches = root
    .findAllByType('ChoiceRow' as never)
    .filter(node => node.props.testID === testID);
  if (matches.length !== 1) {
    throw new Error(`Expected one ChoiceRow ${testID}, received ${matches.length}`);
  }
  return matches[0] as ReactTestInstance;
}

function sheetButton(root: ReactTestInstance): ReactTestInstance {
  return root.findByType('Button' as never);
}

function status(root: ReactTestInstance): ReactTestInstance {
  return root.findByType('AccessibleStatus' as never);
}

function textValues(root: ReactTestInstance): unknown[] {
  return root.findAllByType('Text' as never).map(node => node.props.children);
}

function press(node: ReactTestInstance): void {
  (node.props.onPress as () => void)();
}

function changeText(node: ReactTestInstance, text: string): void {
  (node.props.onChangeText as (next: string) => void)(text);
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  layoutState.windowHeight = 800;
  layoutState.insets = { top: 0, bottom: 0, left: 0, right: 0 };
});

describe('DefaultModelSheet states', () => {
  it('renders the sheet with a close header, no dismiss gesture, and loading rows', () => {
    const root = mount({ loading: true });
    const sheet = root.findByType('Sheet' as never);

    expect(sheet.props.dismissGestures).toBe(false);
    expect(typeof sheet.props.onRequestDismiss).toBe('function');
    expect(root.findByType('SheetHeader' as never).props).toMatchObject({
      topInset: 'never',
      underHandle: true,
    });
    expect(root.findAllByType('RowSkeleton' as never)).toHaveLength(4);
    expect(root.findAllByType('SearchField' as never)).toHaveLength(0);
    expect(root.findAllByType('Button' as never)).toHaveLength(0);
  });

  it('shows the catalog load error with retry', () => {
    const onRetry = vi.fn<() => void>();
    const root = mount({ error: true, onRetry });

    const queryError = root.findByType('QueryError' as never);
    expect(queryError.props.message).toBe('organizationModelAccess.loadError');
    expect(queryError.props.onRetry).toBe(onRetry);
  });

  it('shows the empty catalog state while keeping the global default choice', () => {
    const root = mount({ models: [] });

    const empty = root.findByType('EmptyState' as never);
    expect(empty.props.title).toBe('common.noModelsAvailable');
    expect(empty.props.description).toBe('organizationModelAccess.defaultModelEmptyDescription');
    expect(choice(root, 'default-model-option-global')).toBeDefined();
    expect(root.findAllByType('SearchField' as never)).toHaveLength(0);
  });

  it('shows a no-match state when search filters every model out', () => {
    const root = mount();
    const search = root.findByType('SearchField' as never);

    act(() => {
      changeText(search, 'zzz');
    });

    const empty = root.findByType('EmptyState' as never);
    expect(empty.props.title).toBe('organizationModelAccess.modelsEmpty');
  });
});

describe('DefaultModelSheet compact layout', () => {
  it('keeps the save action outside the bounded scroll with bottom safe-area clearance', () => {
    layoutState.windowHeight = 640;
    layoutState.insets = { top: 24, bottom: 34, left: 0, right: 0 };
    const root = mount();

    const scroll = root.findByType('ScrollView' as never);
    const scrollStyle = scroll.props.style as { maxHeight: number };
    expect(scrollStyle.maxHeight).toBe(640 - 24 - 34 - 180);
    expect(scroll.findAllByType('Button' as never)).toHaveLength(0);
    expect(sheetButton(root).props.disabled).toBe(true);

    const list = root.findByType('FlashList' as never);
    const listStyle = list.props.style as { height: number; flex: number };
    expect(listStyle.height).toBe(120);
    expect(listStyle.flex).toBe(0);
    expect(
      root
        .findAllByType('View' as never)
        .some(node => (node.props.style as { height?: number } | undefined)?.height === 34)
    ).toBe(true);
  });

  it('gives the empty catalog a taller bounded band on a compact window', () => {
    layoutState.windowHeight = 640;
    const root = mount({ models: [] });

    expect(root.findByType('EmptyState' as never)).toBeDefined();
    expect(
      root
        .findAllByType('View' as never)
        .some(node => (node.props.style as { height?: number } | undefined)?.height === 160)
    ).toBe(true);
  });
});

describe('DefaultModelSheet selection and save', () => {
  it('commits a concrete model and reports the saved state', async () => {
    const onSave = vi.fn(() => Promise.resolve());
    const root = mount({ onSave });
    expect(sheetButton(root).props.disabled).toBe(true);

    act(() => {
      press(choice(root, 'default-model-option-openai/gpt-5'));
    });
    expect(sheetButton(root).props.disabled).toBe(false);

    await act(async () => {
      press(sheetButton(root));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSave).toHaveBeenCalledWith({
      behavior: 'specific',
      specific_model: 'openai/gpt-5',
    });
    expect(status(root).props.message).toBe('organizationModelAccess.defaultModelSaved');
    expect(status(root).props.tone).toBe('status');
  });

  it('commits a reset to the global default', async () => {
    const onSave = vi.fn(() => Promise.resolve());
    const root = mount({ currentModel: 'anthropic/claude-sonnet-4', onSave });

    act(() => {
      press(choice(root, 'default-model-option-global'));
    });
    await act(async () => {
      press(sheetButton(root));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSave).toHaveBeenCalledWith({ behavior: 'global' });
  });

  it('keeps choices and commit disabled when the reader cannot edit', () => {
    const onSave = vi.fn(() => Promise.resolve());
    const root = mount({ canEdit: false, onSave });

    expect(choice(root, 'default-model-option-global').props.disabled).toBe(true);
    expect(choice(root, 'default-model-option-openai/gpt-5').props.disabled).toBe(true);
    expect(sheetButton(root).props.disabled).toBe(true);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('never offers Organization Auto and requires an explicit replacement', () => {
    const root = mount({
      currentModel: ORGANIZATION_AUTO_ID,
      models: [ORGANIZATION_AUTO_MODEL, ...MODELS],
    });

    expect(textValues(root)).toContain(
      'organizationModelAccess.defaultModelOrganizationAutoNotice'
    );
    expect(root.findAllByType('ChoiceRow' as never).map(node => node.props.testID)).not.toContain(
      `default-model-option-${ORGANIZATION_AUTO_ID}`
    );
    expect(sheetButton(root).props.disabled).toBe(true);

    act(() => {
      press(choice(root, 'default-model-option-anthropic/claude-sonnet-4'));
    });
    expect(sheetButton(root).props.disabled).toBe(false);
  });

  it('shows the failure message when the save rejects', async () => {
    const root = mount({
      currentModel: 'anthropic/claude-sonnet-4',
      onSave: () => Promise.reject(new Error('nope')),
    });

    act(() => {
      press(choice(root, 'default-model-option-openai/gpt-5'));
    });
    await act(async () => {
      press(sheetButton(root));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(status(root).props.message).toBe('organizationGuardrails.statusFailed');
    expect(status(root).props.tone).toBe('error');
  });

  it('renders the saved state from the fixture flag', () => {
    const root = mount({ currentModel: 'anthropic/claude-sonnet-4', initialSaved: true });

    expect(status(root).props.message).toBe('organizationModelAccess.defaultModelSaved');
  });
});

describe('DefaultModelRow', () => {
  it('shows the global default when unset and only opens for an editor', () => {
    const onPress = vi.fn<() => void>();
    act(() => {
      renderer = TestRenderer.create(
        createElement(DefaultModelRow, {
          currentModel: undefined,
          models: MODELS,
          canEdit: false,
          onPress,
        })
      );
    });
    if (!renderer) {
      throw new Error('Missing row renderer');
    }
    const readOnly = renderer.root.findByType('ConfigureRow' as never);
    expect(readOnly.props.subtitle).toBe('organizationModelAccess.defaultModelGlobal');
    expect(readOnly.props.onPress).toBeUndefined();
  });

  it('names the current concrete model and is pressable for an editor', () => {
    const onPress = vi.fn<() => void>();
    act(() => {
      renderer = TestRenderer.create(
        createElement(DefaultModelRow, {
          currentModel: 'openai/gpt-5',
          models: MODELS,
          canEdit: true,
          onPress,
        })
      );
    });
    if (!renderer) {
      throw new Error('Missing row renderer');
    }
    const editable = renderer.root.findByType('ConfigureRow' as never);
    expect(editable.props.subtitle).toBe('GPT-5');
    expect(editable.props.onPress).toBe(onPress);
  });
});
