/* eslint-disable max-lines -- one mounted suite covers the section's scope gating, states, picker choices and saved-allocation preservation */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { type ReviewComputeCapabilities } from '@/lib/code-reviewer-compute';
import {
  ComputeAllocationSection,
  ComputeAllocationSectionView,
} from './compute-allocation-section';

const offersHook = vi.hoisted(() => ({
  calls: [] as { scope: string; repositoryType: string }[],
  data: undefined as unknown,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  I18nManager: { isRTL: false },
  ScrollView: 'ScrollView',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1, scale: 3 }),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  AlertTriangle: 'AlertTriangle',
  Server: 'Server',
}));
vi.mock('@/components/ui/radio-group', () => ({ RadioGroup: 'RadioGroup' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/code-reviewer-config', () => ({
  isPersonal: (scope: string) => scope === 'personal',
}));
vi.mock('@/lib/hooks/use-review-compute-offers', () => ({
  useReviewComputeOffers: (scope: string, repositoryType: string) => {
    offersHook.calls.push({ scope, repositoryType });
    return {
      data: offersHook.data,
      isError: offersHook.isError,
      isFetching: offersHook.isFetching,
      refetch: offersHook.refetch,
    };
  },
}));

const ALLOCATION_REQUESTS = {
  'aws-ec2-4g': {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'c7i.large',
  },
  'aws-ec2-8g': {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'm7i.large',
  },
  'cloudflare-containers-standard-3': {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
} as const;

type TestAllocation = keyof typeof ALLOCATION_REQUESTS;
type TestOption = ReviewComputeCapabilities['options'][number];

function option(
  allocation: TestAllocation,
  extra: Partial<Pick<TestOption, 'unavailableReason' | 'repositoryUnavailableReason'>> = {}
): TestOption {
  return { allocation: ALLOCATION_REQUESTS[allocation], ...extra };
}

function capabilities(options: ReviewComputeCapabilities['options']): ReviewComputeCapabilities {
  return { enabled: true, options };
}

const mounted: (() => void)[] = [];

async function renderView(
  overrides: Partial<Parameters<typeof ComputeAllocationSectionView>[0]> = {}
) {
  const onSelect = vi.fn<() => void>();
  const onRetryOffers = vi.fn<() => void>();
  const view = await renderWithProviders(
    createElement(ComputeAllocationSectionView, {
      capabilities: undefined,
      offersState: 'ready',
      savedAllocation: null,
      canEdit: true,
      isSaving: false,
      onSelect,
      onRetryOffers,
      ...overrides,
    })
  );
  mounted.push(view.unmount);
  return { root: view.renderer.root, onSelect, onRetryOffers };
}

function textValues(root: Awaited<ReturnType<typeof renderView>>['root']): string[] {
  return root
    .findAllByType('Text')
    .map(node => node.props.children)
    .filter((value): value is string => typeof value === 'string');
}

function configureRow(root: Awaited<ReturnType<typeof renderView>>['root']) {
  return root.findAllByType('ConfigureRow')[0];
}

function choiceRow(root: Awaited<ReturnType<typeof renderView>>['root'], label: string) {
  return root.findAllByType('ChoiceRow').find(row => row.props.label === label);
}

async function press(node: unknown) {
  if (!node) {
    throw new Error('expected a pressable node');
  }
  const props = (node as { props: Record<string, unknown> }).props;
  await act(async () => {
    (props.onPress as () => void)();
    await Promise.resolve();
  });
}

beforeEach(() => {
  offersHook.calls.length = 0;
  offersHook.data = undefined;
  offersHook.isError = false;
  offersHook.isFetching = false;
  offersHook.refetch.mockReset();
});

afterEach(() => {
  for (const unmount of mounted.splice(0)) {
    unmount();
  }
});

describe('ComputeAllocationSection scope gating', () => {
  it('renders nothing and never queries offers for a personal scope', async () => {
    const view = await renderWithProviders(
      createElement(ComputeAllocationSection, {
        scope: 'personal',
        repositoryType: 'github',
        savedAllocation: null,
        canEdit: true,
        isSaving: false,
        onSelect: vi.fn<() => void>(),
      })
    );
    mounted.push(view.unmount);

    expect(offersHook.calls).toEqual([]);
    expect(view.renderer.toJSON()).toBeNull();
  });

  it('queries review offers for an organization with the review capability input', async () => {
    offersHook.data = capabilities([]);
    const view = await renderWithProviders(
      createElement(ComputeAllocationSection, {
        scope: 'org-1',
        repositoryType: 'bitbucket',
        savedAllocation: null,
        canEdit: true,
        isSaving: false,
        onSelect: vi.fn<() => void>(),
      })
    );
    mounted.push(view.unmount);

    expect(offersHook.calls).toEqual([{ scope: 'org-1', repositoryType: 'bitbucket' }]);
  });
});

describe('ComputeAllocationSection states', () => {
  it('shows a loading skeleton when no saved allocation exists yet', async () => {
    const { root } = await renderView({ offersState: 'loading' });

    const skeletons = root.findAllByType('Skeleton');
    expect(skeletons).toHaveLength(2);
    expect(skeletons.every(node => String(node.props.className).includes('bg-muted-soft'))).toBe(
      true
    );
    expect(root.findAllByType('RowSkeleton')).toHaveLength(1);
    expect(root.findAllByType('ConfigureRow')).toHaveLength(0);
  });

  it('renders nothing when no review offer exists and nothing is saved', async () => {
    const { root } = await renderView({
      capabilities: capabilities([option('cloudflare-containers-standard-3')]),
    });

    expect(root.findAllByType('Section')).toHaveLength(0);
    expect(root.findAllByType('ConfigureRow')).toHaveLength(0);
  });

  it('renders the Kilo default label on the happy path', async () => {
    const { root } = await renderView({
      capabilities: capabilities([option('aws-ec2-4g')]),
    });

    expect(configureRow(root)?.props.subtitle).toBe(
      i18n.t('organization.auditLog.detail.dataCollection.followSetting')
    );
  });

  it('shows an inline retry when the offers read fails and keeps a saved allocation clearable', async () => {
    const { root, onSelect, onRetryOffers } = await renderView({
      offersState: 'error',
      savedAllocation: 'aws-ec2-8g',
    });

    expect(configureRow(root)?.props.subtitle).toBe('AWS EC2 · 2 vCPU · 8 GiB');
    expect(textValues(root)).toContain(i18n.t('codeReviewer.compute.loadFailed'));

    const retry = root
      .findAllByType('Button')
      .find(node => node.props.accessibilityLabel === i18n.t('common.retry'));
    await press(retry);
    expect(onRetryOffers).toHaveBeenCalledTimes(1);

    await press(configureRow(root));
    expect(root.findByType('Sheet').props.visible).toBe(true);
    const defaultRow = choiceRow(
      root,
      i18n.t('organization.auditLog.detail.dataCollection.followSetting')
    );
    expect(defaultRow?.props.disabled).toBe(false);
    await press(defaultRow);
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('keeps a saved allocation clearable while offers are loading', async () => {
    const { root, onSelect } = await renderView({
      offersState: 'loading',
      savedAllocation: 'aws-ec2-8g',
    });

    expect(configureRow(root)?.props.subtitle).toBe('AWS EC2 · 2 vCPU · 8 GiB');
    await press(configureRow(root));
    const defaultRow = choiceRow(
      root,
      i18n.t('organization.auditLog.detail.dataCollection.followSetting')
    );
    await press(defaultRow);
    expect(onSelect).toHaveBeenCalledWith(null);
  });
});

describe('ComputeAllocationSection picker choices', () => {
  it('lists only eligible BYOC offers, disables unavailable offers, and saves a choice', async () => {
    const { root, onSelect } = await renderView({
      capabilities: capabilities([
        option('aws-ec2-4g'),
        option('aws-ec2-8g', {
          unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
        }),
        option('cloudflare-containers-standard-3'),
      ]),
    });

    const labels = root.findAllByType('ChoiceRow').map(row => row.props.label);
    expect(labels).toEqual([
      i18n.t('organization.auditLog.detail.dataCollection.followSetting'),
      'AWS EC2 · 2 vCPU · 4 GiB',
      'AWS EC2 · 2 vCPU · 8 GiB',
    ]);
    expect(labels).not.toContain('Cloudflare Containers · 2 vCPU / 8 GiB');
    expect(root.findByType('Sheet').props.snapPoints).toBeUndefined();
    expect(root.findByType('ScrollView').props.className).toContain('max-h-');

    const unavailable = choiceRow(root, 'AWS EC2 · 2 vCPU · 8 GiB');
    expect(unavailable?.props.disabled).toBe(true);
    expect(unavailable?.props.description).toBe(
      'Connect AWS BYOC in Cloud Agent settings to use AWS compute'
    );

    await press(choiceRow(root, 'AWS EC2 · 2 vCPU · 4 GiB'));
    expect(onSelect).toHaveBeenCalledWith('aws-ec2-4g');
  });

  it('preserves a saved-but-unoffered allocation with its reason and allows clearing it', async () => {
    const { root, onSelect } = await renderView({
      capabilities: capabilities([option('aws-ec2-4g')]),
      savedAllocation: 'aws-ec2-16g',
    });

    const reason = i18n.t('codeReviewer.compute.reason.notOffered');
    expect(configureRow(root)?.props.subtitle).toBe('AWS EC2 · 4 vCPU · 16 GiB');
    expect(textValues(root)).toContain(i18n.t('codeReviewer.compute.savedUnavailable'));
    expect(textValues(root)).toContain(reason);
    const warning = root
      .findAllByType('Text')
      .find(node => node.props.children === i18n.t('codeReviewer.compute.savedUnavailable'));
    expect(warning?.props.style).toEqual({ textAlign: 'auto' });

    const saved = choiceRow(root, 'AWS EC2 · 4 vCPU · 16 GiB');
    expect(saved?.props.selected).toBe(true);
    expect(saved?.props.disabled).toBe(true);
    expect(saved?.props.description).toBe(reason);

    const defaultRow = choiceRow(
      root,
      i18n.t('organization.auditLog.detail.dataCollection.followSetting')
    );
    expect(defaultRow?.props.selected).toBe(false);
    expect(defaultRow?.props.disabled).toBe(false);
    await press(defaultRow);
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('preserves a saved-but-ineligible allocation with its real label and reason', async () => {
    const { root } = await renderView({
      capabilities: capabilities([
        option('aws-ec2-4g'),
        option('cloudflare-containers-standard-3', {
          unavailableReason:
            'Kilo-hosted containers cannot publish pull request reviews. Choose a BYOC allocation.',
        }),
      ]),
      savedAllocation: 'cloudflare-containers-standard-3',
    });

    const reason = i18n.t('codeReviewer.compute.reason.kiloHosted');
    expect(configureRow(root)?.props.subtitle).toBe('Cloudflare Containers · 2 vCPU / 8 GiB');
    expect(textValues(root)).toContain(i18n.t('codeReviewer.compute.savedUnavailable'));
    expect(textValues(root)).toContain(reason);

    const saved = choiceRow(root, 'Cloudflare Containers · 2 vCPU / 8 GiB');
    expect(saved?.props.selected).toBe(true);
    expect(saved?.props.disabled).toBe(true);
    expect(saved?.props.description).toBe(reason);
  });

  it('disables the trigger and choices for a read-only organization', async () => {
    const { root, onSelect } = await renderView({
      capabilities: capabilities([option('aws-ec2-4g')]),
      savedAllocation: 'aws-ec2-4g',
      canEdit: false,
    });

    expect(configureRow(root)?.props.disabled).toBe(true);
    const rows = root.findAllByType('ChoiceRow');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(row => row.props.disabled === true)).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
