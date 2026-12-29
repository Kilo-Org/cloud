/* eslint-disable max-lines -- cohesive mounted suite for the Code Reviewer compute section states */
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  type ReviewComputeCapabilities,
  type ReviewComputeChoice,
  type ReviewComputeState,
} from '@/lib/code-reviewer-compute';
import { type ConfigPatch, type ReviewComputeAllocation } from '@/lib/code-reviewer-config';

import {
  ReviewerComputeSection,
  ReviewerComputeSectionSkeleton,
  ReviewerComputeSectionView,
} from './reviewer-compute-section';

const harness = vi.hoisted(() => ({
  offers: {
    data: undefined as unknown,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
  calls: [] as unknown[][],
}));

vi.mock('@/lib/hooks/use-reviewer-compute', () => ({
  useReviewerComputeOffers: (...args: unknown[]) => {
    harness.calls.push(args);
    return harness.offers;
  },
}));
vi.mock('@/components/ui/section', async () => {
  const { createElement: h } = await import('react');
  return {
    Section: ({ children, ...props }: { children?: ReactNode }) => h('Section', props, children),
  };
});
vi.mock('@/components/ui/card', async () => {
  const { createElement: h } = await import('react');
  return { Card: ({ children, ...props }: { children?: ReactNode }) => h('Card', props, children) };
});
vi.mock('@/components/ui/button', async () => {
  const { createElement: h } = await import('react');
  return {
    Button: ({ children, ...props }: { children?: ReactNode }) => h('Button', props, children),
  };
});
vi.mock('@/components/ui/choice-row', async () => {
  const { createElement: h } = await import('react');
  return { ChoiceRow: (props: Record<string, unknown>) => h('ChoiceRow', props) };
});
vi.mock('@/components/ui/radio-group', async () => {
  const { createElement: h } = await import('react');
  return {
    RadioGroup: ({ children, ...props }: { children?: ReactNode }) =>
      h('RadioGroup', props, children),
  };
});
vi.mock('@/components/ui/row-group', async () => {
  const { createElement: h } = await import('react');
  return {
    RowGroup: ({ children, ...props }: { children?: ReactNode }) => h('RowGroup', props, children),
  };
});
vi.mock('@/components/ui/row-skeleton', async () => {
  const { createElement: h } = await import('react');
  return { RowSkeleton: (props: Record<string, unknown>) => h('RowSkeleton', props) };
});
vi.mock('@/components/ui/text', async () => {
  const { createElement: h } = await import('react');
  return {
    Text: ({ children, ...props }: { children?: ReactNode }) => h('Text', props, children),
  };
});

const CHOICES: readonly ReviewComputeChoice[] = [
  { allocation: 'aws-ec2-8g', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
  { allocation: 'aws-ec2-16g', label: 'AWS EC2 · 4 vCPU · 16 GiB' },
];

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  act(() => {
    renderer?.unmount();
  });
  renderer = undefined;
  vi.clearAllMocks();
});

beforeEach(() => {
  harness.offers.data = undefined;
  harness.offers.isLoading = false;
  harness.offers.isError = false;
  harness.offers.refetch.mockReset();
  harness.calls.length = 0;
});

function renderView({
  state,
  canEdit = true,
  isSaving = false,
  onSelect = vi.fn<(allocation: ReviewComputeAllocation | null) => void>(),
  onRetry = vi.fn<() => void>(),
}: {
  state: ReviewComputeState;
  canEdit?: boolean;
  isSaving?: boolean;
  onSelect?: (allocation: ReviewComputeAllocation | null) => void;
  onRetry?: () => void;
}) {
  act(() => {
    const element = createElement(ReviewerComputeSectionView, {
      state,
      canEdit,
      isSaving,
      onSelect,
      onRetry,
    });
    renderer = TestRenderer.create(element);
  });
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function choiceRows(current: TestRenderer.ReactTestRenderer) {
  return current.root.findAllByType('ChoiceRow').map(node => node.props);
}

describe('ReviewerComputeSectionView', () => {
  it('paints nothing in the hidden state', () => {
    const current = renderView({ state: { status: 'hidden' } });

    expect(current.toJSON()).toBeNull();
  });

  it('reserves the loaded rows while a saved choice loads', () => {
    const current = renderView({
      state: { status: 'loading', savedAllocation: 'aws-ec2-8g' },
    });

    expect(current.root.findAllByType('RowSkeleton').length).toBe(2);
    expect(current.root.findByType('Section').props.label).toBe(i18n.t('cloudAgent.compute.title'));
    const texts = current.root.findAllByType('Text').map(node => node.props.children);
    expect(texts).toContain(i18n.t('codeReviewer.compute.description'));
  });

  it('renders the skeleton component directly', () => {
    act(() => {
      renderer = TestRenderer.create(createElement(ReviewerComputeSectionSkeleton));
    });

    expect(renderer?.root.findAllByType('RowSkeleton')).toHaveLength(2);
    expect(
      renderer?.root
        .findAllByType('RowSkeleton')
        .every(node => node.props.className === 'opacity-60')
    ).toBe(true);
  });

  it('offers Kilo default and the review-capable choices and saves a selection', () => {
    const onSelect = vi.fn<(allocation: ReviewComputeAllocation | null) => void>();
    const current = renderView({
      state: { status: 'ready', choices: CHOICES, savedAllocation: null, savedReason: null },
      onSelect,
    });

    const rows = choiceRows(current);
    expect(rows.map(row => row.label)).toEqual([
      i18n.t('organization.auditLog.detail.dataCollection.followSetting'),
      'AWS EC2 · 2 vCPU · 8 GiB',
      'AWS EC2 · 4 vCPU · 16 GiB',
    ]);
    expect(rows[0]?.selected).toBe(true);
    expect(rows[1]?.selected).toBe(false);

    act(() => {
      (rows[1]?.onPress as (() => void) | undefined)?.();
    });
    expect(onSelect).toHaveBeenCalledWith('aws-ec2-8g');

    act(() => {
      (rows[0]?.onPress as (() => void) | undefined)?.();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('keeps an unavailable saved choice visible with its reason and clearable to Kilo default', () => {
    const onSelect = vi.fn<(allocation: ReviewComputeAllocation | null) => void>();
    const current = renderView({
      state: {
        status: 'ready',
        choices: [
          {
            allocation: 'aws-ec2-8g',
            label: 'AWS EC2 · 2 vCPU · 8 GiB',
            unavailableReason: 'Repository unsupported',
          },
          CHOICES[1] as ReviewComputeChoice,
        ],
        savedAllocation: 'aws-ec2-8g',
        savedReason: 'Repository unsupported',
      },
      onSelect,
    });

    const rows = choiceRows(current);
    const saved = rows.find(row => row.label === 'AWS EC2 · 2 vCPU · 8 GiB');
    expect(saved?.selected).toBe(true);
    expect(saved?.disabled).toBe(true);
    expect(saved?.description).toBe('Repository unsupported');

    const kiloDefault = rows.find(
      row => row.label === i18n.t('organization.auditLog.detail.dataCollection.followSetting')
    );
    expect(kiloDefault?.selected).toBe(false);
    expect(kiloDefault?.disabled).toBe(false);

    act(() => {
      (kiloDefault?.onPress as (() => void) | undefined)?.();
    });
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('shows the offers error with retry and still lets the saved choice clear', () => {
    const onSelect = vi.fn<(allocation: ReviewComputeAllocation | null) => void>();
    const onRetry = vi.fn<() => void>();
    const current = renderView({
      state: {
        status: 'error',
        savedAllocation: 'aws-ec2-8g',
        savedChoice: {
          allocation: 'aws-ec2-8g',
          label: 'AWS EC2 · 2 vCPU · 8 GiB',
          unavailableReason: 'Compute offers could not load',
        },
      },
      onSelect,
      onRetry,
    });

    expect(current.root.findAllByType('Card')).toHaveLength(1);
    const retry = current.root.findByType('Button');
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    const rows = choiceRows(current);
    const saved = rows.find(row => row.label === 'AWS EC2 · 2 vCPU · 8 GiB');
    expect(saved?.selected).toBe(true);
    expect(saved?.disabled).toBe(false);
    expect(saved?.description).toBeUndefined();

    const kiloDefault = rows.find(
      row => row.label === i18n.t('organization.auditLog.detail.dataCollection.followSetting')
    );
    act(() => {
      (kiloDefault?.onPress as (() => void) | undefined)?.();
    });
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('disables every control for a read-only member and keeps the current selection visible', () => {
    const current = renderView({
      state: {
        status: 'ready',
        choices: CHOICES,
        savedAllocation: 'aws-ec2-8g',
        savedReason: null,
      },
      canEdit: false,
    });

    const rows = choiceRows(current);
    expect(rows.every(row => row.disabled === true)).toBe(true);
    expect(rows.find(row => row.label === 'AWS EC2 · 2 vCPU · 8 GiB')?.selected).toBe(true);
    const texts = current.root.findAllByType('Text').map(node => node.props.children);
    expect(texts).toContain(i18n.t('codeReviewer.compute.readOnly'));
  });

  it('disables every control while a save is in flight', () => {
    const current = renderView({
      state: { status: 'ready', choices: CHOICES, savedAllocation: null, savedReason: null },
      isSaving: true,
    });

    expect(choiceRows(current).every(row => row.disabled === true)).toBe(true);
  });
});

describe('ReviewerComputeSection', () => {
  const capabilities: ReviewComputeCapabilities = {
    enabled: true,
    options: [
      {
        allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' },
      },
    ],
  };

  it('never enables the offers query or paints for a personal scope', () => {
    act(() => {
      renderer = TestRenderer.create(
        createElement(ReviewerComputeSection, {
          scope: 'personal',
          platform: 'github',
          savedAllocation: null,
          canEdit: true,
          onSave: vi.fn<(patch: ConfigPatch) => void>(),
        })
      );
    });

    expect(harness.calls).toEqual([['personal', 'github', { enabled: false }]]);
    expect(renderer?.toJSON()).toBeNull();
  });

  it('queries organization offers and forwards selections and explicit clears', () => {
    harness.offers.data = capabilities;
    const onSave = vi.fn<(patch: ConfigPatch) => void>();
    act(() => {
      renderer = TestRenderer.create(
        createElement(ReviewerComputeSection, {
          scope: 'org_1',
          platform: 'github',
          savedAllocation: null,
          canEdit: true,
          onSave,
        })
      );
    });

    expect(harness.calls).toEqual([['org_1', 'github', { enabled: true }]]);
    const rows = choiceRows(renderer as TestRenderer.ReactTestRenderer);
    act(() => {
      (rows[1]?.onPress as (() => void) | undefined)?.();
    });
    expect(onSave).toHaveBeenCalledWith({ sandboxAllocation: 'aws-ec2-8g' });
  });
});
