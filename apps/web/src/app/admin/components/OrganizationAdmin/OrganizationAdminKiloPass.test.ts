import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  KILO_PASS_ORG_PROCESSING_CONDITIONS,
  KiloPassOrgProcessingCondition,
  classifyKiloPassOrgProcessingCondition,
} from '@kilocode/app-shared/commerce';
import type { OrganizationAdminKiloPass as OrganizationAdminKiloPassComponent } from './OrganizationAdminKiloPass';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockSummaryState: { data: unknown } = { data: null };

jest.mock('@/app/admin/api/organizations/hooks', () => ({
  useAdminOrganizationKiloPassSummary: () => ({
    isPending: false,
    isError: false,
    data: mockSummaryState.data,
    refetch: jest.fn(),
  }),
  useClearOrganizationKiloPassPaymentReview: () => ({
    mutate: jest.fn(),
    isPending: false,
  }),
}));
jest.mock('@/components/icons/KiloPassIcon', () => ({ KiloPassIcon: () => null }));
jest.mock('@/components/subscriptions/org-kilo-pass/formatters', () => ({
  formatOrgPassDate: () => 'Dec 2026',
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ variant, children }: { variant?: string; children?: React.ReactNode }) =>
    createElement('span', { 'data-variant': variant }, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children?: React.ReactNode }) => createElement('button', null, children),
}));
jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  CardContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  CardDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('p', null, children),
  CardHeader: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  CardTitle: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}));
jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => createElement('div', null),
}));
jest.mock('@/components/ui/input', () => ({ Input: () => createElement('input') }));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children }: { children?: React.ReactNode }) => createElement('label', null, children),
}));

function setSummary(processingCondition: KiloPassOrgProcessingCondition | null) {
  mockSummaryState.data = {
    agreement: {
      state: 'active',
      processingCondition,
      tierName: 'Pro',
      cadence: 'monthly',
      purchasedPassCapacity: 10,
      paidUntil: '2026-12-31',
      providerSubscriptionId: null,
      providerSeatAddOnItemId: null,
    },
    managedByOrganization: { id: 'org-1', name: 'Example Org' },
  };
}

let OrganizationAdminKiloPass!: typeof OrganizationAdminKiloPassComponent;

beforeAll(async () => {
  ({ OrganizationAdminKiloPass } = await import('./OrganizationAdminKiloPass'));
});

function renderCard() {
  return renderToStaticMarkup(
    createElement(OrganizationAdminKiloPass, { organizationId: 'org-1' })
  );
}

beforeEach(() => {
  setSummary(KiloPassOrgProcessingCondition.Ready);
});

describe('OrganizationAdminKiloPass', () => {
  it.each(KILO_PASS_ORG_PROCESSING_CONDITIONS)(
    'derives both badge variants consistently for %s',
    condition => {
      setSummary(condition);
      const html = renderCard();
      const variant =
        classifyKiloPassOrgProcessingCondition(condition) === null
          ? 'secondary-outline'
          : 'destructive';

      expect(html).toContain(`<span data-variant="${variant}">active</span>`);
      expect(html).toContain(
        `<span data-variant="${variant}">Processing: ${condition.replace(/_/g, ' ')}</span>`
      );
    }
  );

  it('derives badge variants from the classifier for a missing condition', () => {
    setSummary(null);
    const html = renderCard();

    expect(html).toContain('<span data-variant="secondary-outline">active</span>');
  });

  it('shows the payment review form only for suspended_for_review', () => {
    for (const condition of KILO_PASS_ORG_PROCESSING_CONDITIONS) {
      setSummary(condition);
      const html = renderCard();
      expect(html.includes('<form')).toBe(
        classifyKiloPassOrgProcessingCondition(condition) === 'payment_review'
      );
    }
  });
});
