import { createElement } from 'react';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { type ComputeCharges, type ComputeChargesGroupBy } from '@/lib/hooks/use-compute-charges';
import { type UsageScope } from '@/lib/hooks/use-usage-analytics';
import { type UsageRange } from '@/lib/hooks/usage-window';
import { ComputeChargesSection } from './compute-charges-section';

export type HookArgs = {
  scope: UsageScope;
  range: UsageRange;
  groupBy: ComputeChargesGroupBy;
  page: number;
};

export const PERSONAL: UsageScope = { kind: 'personal' };
export const ORG: UsageScope = { kind: 'organization', organizationId: 'org-1', orgWide: true };
export const MEMBERSHIP_SCOPE: UsageScope = {
  kind: 'personal',
  includeOrgs: true,
  organizationId: 'org-2',
};
export const ALL_ORGS: UsageScope = {
  kind: 'all-organizations',
  organizationIds: ['org-1', 'org-child-1'],
};

export function charges(overrides: Partial<ComputeCharges> = {}): ComputeCharges {
  return {
    rows: [
      {
        day: '2026-12-18',
        sessionId: 'workspace_session_1',
        memberId: 'user-1',
        memberName: 'Ada Lovelace',
        skuId: 'sku-1',
        skuName: 'Medium sandbox',
        rateCentsPerSecond: 0.2,
        seconds: 3600,
        amountMicrodollars: 7_200_000,
      },
    ],
    hasMore: true,
    truncated: false,
    payer: { type: 'user', id: 'user-1' },
    ...overrides,
  };
}

export async function mount(scope: UsageScope, range: UsageRange) {
  const ui = await renderWithProviders(createElement(ComputeChargesSection, { scope, range }));
  return ui;
}

export function findAll(renderer: ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => Object.is(node.type, type));
}

export function first(renderer: ReactTestRenderer, type: string) {
  const node = findAll(renderer, type)[0];
  if (node === undefined) {
    throw new Error(`Expected a ${type} node`);
  }
  return node;
}

export type RowFrameProps = {
  title: string;
  subtitle: { text: string };
  secondSubtitle?: { text: string; face: string };
  trailing: { text: string };
};

export function firstRowFrame(renderer: ReactTestRenderer): RowFrameProps {
  const node = findAll(renderer, 'RowFrame')[0];
  if (node === undefined) {
    throw new Error('Expected a RowFrame node');
  }
  return node.props as RowFrameProps;
}

export function buttonsWithTestId(renderer: ReactTestRenderer, testID: string) {
  return findAll(renderer, 'Button').filter(node => node.props.testID === testID);
}

export function press(renderer: ReactTestRenderer, testID: string): void {
  const button = renderer.root.find(
    node => Object.is(node.type, 'Button') && node.props.testID === testID
  );
  act(() => {
    (button.props.onPress as () => void)();
  });
}
