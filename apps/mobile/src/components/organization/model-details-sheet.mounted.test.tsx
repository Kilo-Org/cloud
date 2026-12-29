import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { i18n } from '@/i18n';
import { type AvailableModel } from '@/lib/organization/model-access';
import { ModelDetailsSheet } from './model-details-sheet';

vi.mock('@/components/ui/sheet', async () => {
  const React = await import('react');
  return {
    Sheet: (props: { visible: boolean; onClose: () => void; children?: ReactNode }) =>
      props.visible
        ? React.createElement(
            'Sheet',
            { visible: props.visible, onClose: props.onClose },
            props.children
          )
        : null,
  };
});
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/tab-screen', () => ({ SheetScrollView: 'SheetScrollView' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

function model(overrides: Partial<AvailableModel> = {}): AvailableModel {
  return {
    id: 'anthropic/claude-sonnet-4',
    name: 'Claude Sonnet 4',
    created: 0,
    description: 'A coding and analysis model.',
    architecture: {
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
      tokenizer: 'test',
    },
    top_provider: { is_moderated: false },
    pricing: {
      prompt: '0.000003',
      completion: '0.000015',
      input_cache_read: '0.0000003',
      input_cache_write: '0.00000375',
    },
    context_length: 200000,
    retires_on: '2026-11-20',
    ...overrides,
  };
}

let renderer: ReactTestRenderer | undefined = undefined;

function mount(current: AvailableModel, visible = true) {
  const onClose = vi.fn<() => void>();
  act(() => {
    renderer = TestRenderer.create(
      createElement(ModelDetailsSheet, { visible, model: current, onClose })
    );
  });
  if (!renderer) {
    throw new Error('Missing ModelDetailsSheet renderer');
  }
  return { root: renderer.root, onClose };
}

function kvRowByLabel(root: ReactTestRenderer['root'], label: string) {
  const row = root.findAllByType('KvRow' as never).find(node => node.props.label === label);
  if (!row) {
    throw new Error(`KvRow ${label} missing`);
  }
  return row.props as Record<string, unknown>;
}

function sectionLabels(root: ReactTestRenderer['root']): unknown[] {
  return root.findAllByType('Section' as never).map(node => node.props.label);
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  act(() => {
    renderer?.unmount();
  });
  renderer = undefined;
});

describe('ModelDetailsSheet', () => {
  it('renders the model metadata, retirement date and reference pricing', () => {
    const current = model();
    const { root, onClose } = mount(current);

    const header = root.findByType('SheetHeader' as never).props as Record<string, unknown>;
    expect(header).toMatchObject({
      title: 'Claude Sonnet 4',
      variant: 'close',
      topInset: 'never',
      underHandle: true,
    });
    expect(typeof header.onDone).toBe('function');
    act(() => {
      (header.onDone as () => void)();
    });
    expect(onClose).toHaveBeenCalledOnce();

    expect(sectionLabels(root)).toEqual([
      i18n.t('prReview.description'),
      i18n.t('common.details'),
      i18n.t('organizationModelAccess.referencePricing'),
    ]);
    expect(
      root.findAllByType('Text' as never).some(node => node.props.children === current.description)
    ).toBe(true);
    expect(kvRowByLabel(root, i18n.t('organizationModelAccess.modelId'))).toMatchObject({
      value: 'anthropic/claude-sonnet-4',
      selectable: true,
      valueDirection: 'ltr',
    });
    expect(kvRowByLabel(root, i18n.t('organizationModelAccess.contextLength')).value).toBe('200K');
    expect(kvRowByLabel(root, i18n.t('organizationModelAccess.inputModalities')).value).toBe(
      '\u2068text\u2069 and \u2068image\u2069'
    );
    expect(kvRowByLabel(root, i18n.t('organizationModelAccess.outputModalities')).value).toBe(
      '\u2068text\u2069'
    );
    expect(kvRowByLabel(root, i18n.t('organizationModelAccess.retiresOn')).value).toBe('Nov 20');
    expect(kvRowByLabel(root, i18n.t('agentChat.messageDetails.input')).value).toBe(
      '\u2066$3.00/1M tokens\u2069'
    );
    expect(kvRowByLabel(root, i18n.t('agentChat.messageDetails.output')).value).toBe(
      '\u2066$15.00/1M tokens\u2069'
    );
    expect(kvRowByLabel(root, i18n.t('agentChat.messageDetails.cacheRead')).value).toBe(
      '\u2066$0.30/1M tokens\u2069'
    );
    expect(kvRowByLabel(root, i18n.t('agentChat.messageDetails.cacheWrite')).value).toBe(
      '\u2066$3.75/1M tokens\u2069'
    );
    expect(
      root
        .findAllByType('Text' as never)
        .some(
          node => node.props.children === i18n.t('organizationModelAccess.referencePricingNote')
        )
    ).toBe(true);
  });

  it('omits a blank description, absent retirement date and zero cache rows', () => {
    const current = model({
      id: 'org/custom-model',
      name: 'Custom model',
      description: '   ',
      context_length: 32000,
      architecture: { input_modalities: [], output_modalities: [], tokenizer: 'test' },
      pricing: { prompt: '0', completion: '0', input_cache_read: '0' },
      retires_on: undefined,
    });
    const { root } = mount(current);

    expect(sectionLabels(root)).not.toContain(i18n.t('prReview.description'));
    expect(kvRowByLabel(root, i18n.t('organizationModelAccess.contextLength')).value).toBe('32K');
    expect(kvRowByLabel(root, i18n.t('organizationModelAccess.inputModalities')).value).toBe('—');
    expect(kvRowByLabel(root, i18n.t('organizationModelAccess.outputModalities')).value).toBe('—');
    expect(root.findAllByType('KvRow' as never).map(node => node.props.label)).not.toContain(
      i18n.t('organizationModelAccess.retiresOn')
    );
    expect(root.findAllByType('KvRow' as never).map(node => node.props.label)).not.toContain(
      i18n.t('agentChat.messageDetails.cacheRead')
    );
    expect(kvRowByLabel(root, i18n.t('agentChat.messageDetails.input')).value).toBe('Free');
    expect(kvRowByLabel(root, i18n.t('agentChat.messageDetails.output')).value).toBe('Free');
  });

  it('presents no sheet while closed', () => {
    const { root } = mount(model(), false);

    expect(root.findAllByType('Sheet' as never)).toHaveLength(0);
  });
});
