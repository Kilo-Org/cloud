import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  KILO_HOSTED_REVIEW_COMPUTE_REASON,
  type ReviewComputeChoice,
} from '@/lib/code-reviewer-compute';

import { ComputeSection } from './compute-section';

vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('@/components/ui/card', () => ({
  Card: (props: { children?: ReactNode }) => createElement('CardMock', null, props.children),
}));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: (props: { label: string; children?: ReactNode }) =>
    createElement('RadioGroupMock', { label: props.label }, props.children),
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: (props: { children?: ReactNode }) =>
    createElement('RowGroupMock', null, props.children),
}));
vi.mock('@/components/ui/choice-row', () => ({
  ChoiceRow: (props: Record<string, unknown>) => createElement('ChoiceRowMock', props),
}));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: (props: { message?: string }) =>
    createElement('AccessibleStatusMock', { message: props.message }),
}));
vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('TextMock', null, props.children),
}));

const CHOICES: ReviewComputeChoice[] = [
  { allocation: 'aws-ec2-8g', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
  {
    allocation: 'aws-ec2-4g',
    label: 'AWS EC2 · 2 vCPU · 4 GiB',
    unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
  },
];

function render(props: Parameters<typeof ComputeSection>[0]) {
  const ref: { current?: TestRenderer.ReactTestRenderer } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(ComputeSection, props));
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

function rows(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(node => String(node.type) === 'ChoiceRowMock');
}

type OnSelect = (allocation: SandboxAllocation | null) => void;

describe('ComputeSection', () => {
  it('renders Kilo default and offered BYOC choices, keeping unavailable reasons', () => {
    const renderer = render({
      choices: CHOICES,
      savedAllocation: null,
      value: null,
      canEdit: true,
      busyAllocation: undefined,
      onSelect: vi.fn<OnSelect>(),
    });

    const all = rows(renderer);
    expect(all).toHaveLength(3);
    expect(all[0]?.props).toMatchObject({
      label: i18n.t('organization.auditLog.detail.dataCollection.followSetting'),
      selected: true,
      disabled: false,
    });
    expect(all[1]?.props).toMatchObject({
      label: 'AWS EC2 · 2 vCPU · 8 GiB',
      selected: false,
      disabled: false,
    });
    expect(all[2]?.props).toMatchObject({
      label: 'AWS EC2 · 2 vCPU · 4 GiB',
      disabled: true,
      description: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
    });
  });

  it('reports selections for Kilo default and an offered allocation', () => {
    const onSelect = vi.fn<OnSelect>();
    const renderer = render({
      choices: CHOICES,
      savedAllocation: null,
      value: null,
      canEdit: true,
      busyAllocation: undefined,
      onSelect,
    });
    const all = rows(renderer);
    act(() => {
      const press = all[0]?.props.onPress as (() => void) | undefined;
      press?.();
    });
    expect(onSelect).toHaveBeenLastCalledWith(null);
    act(() => {
      const press = all[1]?.props.onPress as (() => void) | undefined;
      press?.();
    });
    expect(onSelect).toHaveBeenLastCalledWith('aws-ec2-8g');
  });

  it('disables every choice for a read-only member', () => {
    const renderer = render({
      choices: CHOICES,
      savedAllocation: null,
      value: null,
      canEdit: false,
      busyAllocation: undefined,
      onSelect: vi.fn<OnSelect>(),
    });

    for (const row of rows(renderer)) {
      expect(row.props.disabled).toBe(true);
    }
  });

  it('marks the saving allocation busy and disables the other rows', () => {
    const renderer = render({
      choices: CHOICES,
      savedAllocation: 'aws-ec2-8g',
      value: 'aws-ec2-8g',
      canEdit: true,
      busyAllocation: null,
      onSelect: vi.fn<OnSelect>(),
    });

    const all = rows(renderer);
    expect(all[0]?.props).toMatchObject({ busy: true, disabled: true });
    expect(all[1]?.props).toMatchObject({ disabled: true });
  });

  it('keeps an unavailable saved allocation visible, selected, and clearable to Kilo default', () => {
    const onSelect = vi.fn<OnSelect>();
    const renderer = render({
      choices: [
        ...CHOICES,
        {
          allocation: 'vercel-small',
          label: 'vercel-small',
          unavailableReason: 'This compute allocation is no longer offered',
        },
      ],
      savedAllocation: 'vercel-small',
      value: 'vercel-small',
      canEdit: true,
      busyAllocation: undefined,
      onSelect,
    });

    const all = rows(renderer);
    const retired = all.find(row => row.props.label === 'vercel-small');
    expect(retired?.props).toMatchObject({
      selected: true,
      disabled: true,
      description: i18n.t('codeReviewer.compute.reasonNoLongerOffered'),
    });
    expect(
      renderer.root.find(node => String(node.type) === 'AccessibleStatusMock').props.message
    ).toContain(i18n.t('codeReviewer.compute.reasonNoLongerOffered'));

    act(() => {
      const press = all[0]?.props.onPress as (() => void) | undefined;
      press?.();
    });
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('shows the Kilo-hosted reason for a saved container allocation', () => {
    const renderer = render({
      choices: [
        {
          allocation: 'cloudflare-containers-standard-3',
          label: 'Cloudflare Containers · 2 vCPU / 8 GiB',
          unavailableReason: KILO_HOSTED_REVIEW_COMPUTE_REASON,
        },
      ],
      savedAllocation: 'cloudflare-containers-standard-3',
      value: 'cloudflare-containers-standard-3',
      canEdit: true,
      busyAllocation: undefined,
      onSelect: vi.fn<OnSelect>(),
    });

    const container = rows(renderer).find(row =>
      String(row.props.label).startsWith('Cloudflare Containers')
    );
    expect(container?.props.description).toBe(i18n.t('codeReviewer.compute.reasonKiloHosted'));
  });
});
