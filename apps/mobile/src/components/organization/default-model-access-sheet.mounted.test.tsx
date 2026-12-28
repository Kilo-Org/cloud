import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  type DefaultModelAccessMode,
  type DefaultModelAccessPolicy,
} from '@/lib/organization/default-model-access-policy';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { DefaultModelAccessSheet } from './default-model-access-sheet';

vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/organization/org-list-error-view', () => ({
  selectOrgListErrorView: () => ({ variant: 'neutral', showRetry: true }),
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/radio-group', () => ({ RadioGroup: 'RadioGroup' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/layout', () => ({ SCREEN_BODY_CLASS: '' }));

const SELECTED_POLICY: DefaultModelAccessPolicy = {
  type: 'model_access',
  data: {
    mode: 'selected',
    model_allow_list: ['anthropic/claude-sonnet-4', 'openai/gpt-5'],
    provider_allow_list: ['anthropic'],
  },
};

const onClose = vi.fn<() => void>();
const onRetry = vi.fn<() => void>();
const onSave = vi.fn<(mode: DefaultModelAccessMode) => void>();

beforeEach(() => {
  onClose.mockReset();
  onRetry.mockReset();
  onSave.mockReset();
});

function renderSheet(
  overrides: {
    policy?: DefaultModelAccessPolicy;
    isPending?: boolean;
    isError?: boolean;
    error?: unknown;
    canEdit?: boolean;
    saving?: boolean;
  } = {}
) {
  return renderWithProviders(
    createElement(DefaultModelAccessSheet, {
      visible: true,
      onClose,
      policy: overrides.policy,
      isPending: overrides.isPending ?? false,
      isError: overrides.isError ?? false,
      error: overrides.error ?? null,
      isFetching: false,
      canEdit: overrides.canEdit ?? true,
      saving: overrides.saving ?? false,
      onRetry,
      onSave,
    })
  );
}

describe('DefaultModelAccessSheet', () => {
  it('shows skeleton rows while the settings load', async () => {
    const { renderer, unmount } = await renderSheet({ isPending: true });
    const root = renderer.root;
    expect(root.findAll(node => Object.is(node.type, 'RowSkeleton')).length).toBe(3);
    expect(root.findAll(node => Object.is(node.type, 'ChoiceRow'))).toHaveLength(0);
    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(0);
    const [header] = root.findAll(node => Object.is(node.type, 'SheetHeader'));
    if (!header) {
      throw new Error('expected SheetHeader');
    }
    expect(header.props.variant).toBe('close');
    expect(header.props.doneLabel).toBeUndefined();
    expect(header.props.doneDisabled).toBe(false);
    act(() => {
      (header.props.onDone as () => void)();
    });
    expect(onClose).toHaveBeenCalledOnce();
    act(() => {
      unmount();
    });
  });

  it('shows a retryable error instead of choices when the read fails', async () => {
    const { renderer, unmount } = await renderSheet({
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Failure' } },
    });
    const root = renderer.root;
    const [error] = root.findAll(node => Object.is(node.type, 'QueryError'));
    if (!error) {
      throw new Error('expected QueryError');
    }
    expect(root.findAll(node => Object.is(node.type, 'ChoiceRow'))).toHaveLength(0);
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledOnce();
    const [header] = root.findAll(node => Object.is(node.type, 'SheetHeader'));
    if (!header) {
      throw new Error('expected SheetHeader');
    }
    expect(header.props.variant).toBe('close');
    expect(header.props.doneLabel).toBeUndefined();
    act(() => {
      unmount();
    });
  });

  it('renders the unset default state and saves the default mode', async () => {
    const { renderer, unmount } = await renderSheet();
    const root = renderer.root;
    const rows = root.findAll(node => Object.is(node.type, 'ChoiceRow'));
    expect(rows).toHaveLength(3);
    expect(rows[0]?.props.selected).toBe(true);
    expect(rows[0]?.props.label).toBe(i18n.t('organization.groups.defaults.modeDefault'));
    const [header] = root.findAll(node => Object.is(node.type, 'SheetHeader'));
    if (!header) {
      throw new Error('expected SheetHeader');
    }
    expect(header.props.doneLabel).toBe(i18n.t('common.save'));
    act(() => {
      (header.props.onDone as () => void)();
    });
    expect(onSave).toHaveBeenCalledExactlyOnceWith('default');
    act(() => {
      unmount();
    });
  });

  it('renders a saved selected policy, preserves it, and switches modes explicitly', async () => {
    const { renderer, unmount } = await renderSheet({ policy: SELECTED_POLICY });
    const root = renderer.root;
    const rows = root.findAll(node => Object.is(node.type, 'ChoiceRow'));
    expect(rows).toHaveLength(4);
    expect(rows[3]?.props.selected).toBe(true);
    expect(rows[3]?.props.description).toBe('Models: 2, Providers: 1');
    const selectedRow = rows[3];
    if (!selectedRow) {
      throw new Error('expected selected mode row');
    }
    act(() => {
      (selectedRow.props.onPress as () => void)();
    });
    const [header] = root.findAll(node => Object.is(node.type, 'SheetHeader'));
    if (!header) {
      throw new Error('expected SheetHeader');
    }
    act(() => {
      (header.props.onDone as () => void)();
    });
    expect(onSave).toHaveBeenCalledExactlyOnceWith('selected');

    const allRow = rows[1];
    if (!allRow) {
      throw new Error('expected all mode row');
    }
    act(() => {
      (allRow.props.onPress as () => void)();
    });
    const [updatedHeader] = root.findAll(node => Object.is(node.type, 'SheetHeader'));
    if (!updatedHeader) {
      throw new Error('expected SheetHeader');
    }
    act(() => {
      (updatedHeader.props.onDone as () => void)();
    });
    expect(onSave).toHaveBeenLastCalledWith('all');
    act(() => {
      unmount();
    });
  });

  it('shows a read-only notice to billing managers without a save action', async () => {
    const { renderer, unmount } = await renderSheet({
      policy: SELECTED_POLICY,
      canEdit: false,
    });
    const root = renderer.root;
    const [header] = root.findAll(node => Object.is(node.type, 'SheetHeader'));
    if (!header) {
      throw new Error('expected SheetHeader');
    }
    expect(header.props.variant).toBe('close');
    expect(header.props.doneLabel).toBeUndefined();
    const texts = root.findAll(node => Object.is(node.type, 'Text'));
    expect(
      texts.some(node => node.props.children === i18n.t('organization.groups.defaults.readOnly'))
    ).toBe(true);
    for (const row of root.findAll(node => Object.is(node.type, 'ChoiceRow'))) {
      expect(row.props.disabled).toBe(true);
    }
    expect(onSave).not.toHaveBeenCalled();
    act(() => {
      (header.props.onDone as () => void)();
    });
    expect(onClose).toHaveBeenCalledOnce();
    act(() => {
      unmount();
    });
  });

  it('disables the save and choices while saving', async () => {
    const { renderer, unmount } = await renderSheet({ saving: true });
    const root = renderer.root;
    const [header] = root.findAll(node => Object.is(node.type, 'SheetHeader'));
    if (!header) {
      throw new Error('expected SheetHeader');
    }
    expect(header.props.doneBusy).toBe(true);
    expect(header.props.doneDisabled).toBe(true);
    for (const row of root.findAll(node => Object.is(node.type, 'ChoiceRow'))) {
      expect(row.props.disabled).toBe(true);
    }
    act(() => {
      unmount();
    });
  });
});
