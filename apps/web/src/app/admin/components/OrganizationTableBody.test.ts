import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AdminOrganizationSchema } from '@/types/admin';
import type { z } from 'zod';
import type { OrganizationTableBody as OrganizationTableBodyComponent } from './OrganizationTableBody';

type AdminOrganization = z.infer<typeof AdminOrganizationSchema>;

(globalThis as typeof globalThis & { React: typeof React }).React = React;

let OrganizationTableBody: typeof OrganizationTableBodyComponent;

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock('@/app/admin/support-access/AdminViewOrganizationButton', () => ({
  AdminViewOrganizationButton: ({
    children,
    organizationId,
  }: {
    children: ReactNode;
    organizationId: string;
  }) =>
    createElement(
      'a',
      { href: `/organizations/${organizationId}`, title: 'View organization' },
      children
    ),
}));

jest.mock('lucide-react', () => ({
  ExternalLink: () => createElement('svg', { 'aria-hidden': 'true' }),
}));

function makeOrganization(overrides: Partial<AdminOrganization> = {}): AdminOrganization {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Acme',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    microdollars_used: 0,
    total_microdollars_acquired: 0,
    next_credit_expiration_at: null,
    stripe_customer_id: 'cus_123',
    auto_top_up_enabled: false,
    settings: {},
    seat_count: 0,
    require_seats: true,
    created_by_kilo_user_id: null,
    deleted_at: null,
    sso_domains: [],
    parent_organization_id: null,
    plan: 'teams',
    free_trial_end_at: null,
    company_domain: null,
    member_count: 1,
    subscription_amount_usd: null,
    latest_stripe_status: null,
    kilo_pass_tier: null,
    kilo_pass_state: null,
    kiloclaw_count: 0,
    has_github_integration: false,
    has_gitlab_integration: false,
    has_slack_integration: false,
    has_sso_configured: false,
    has_provider_controls: false,
    has_data_privacy: false,
    ...overrides,
  } as AdminOrganization;
}

beforeAll(async () => {
  ({ OrganizationTableBody } = await import('./OrganizationTableBody'));
});

function renderOrg(organization: AdminOrganization, variant: 'entitlements' | 'usage') {
  return renderToStaticMarkup(
    createElement(OrganizationTableBody, {
      variant,
      organizations: [organization],
      isLoading: false,
    })
  );
}

describe('OrganizationTableBody Stripe link', () => {
  it('omits the test prefix outside development', () => {
    const nodeEnv = jest.replaceProperty(process.env, 'NODE_ENV', 'production');

    try {
      const html = renderOrg(makeOrganization({ stripe_customer_id: 'cus_123' }), 'entitlements');

      expect(html).toContain('title="View in Stripe"');
      expect(html).toContain('href="https://dashboard.stripe.com/customers/cus_123"');
      expect(html).not.toContain('dashboard.stripe.com/test/customers/');
    } finally {
      nodeEnv.restore();
    }
  });

  it('uses the test prefix and encodes the customer id in development', () => {
    const nodeEnv = jest.replaceProperty(process.env, 'NODE_ENV', 'development');

    try {
      const html = renderOrg(makeOrganization({ stripe_customer_id: 'cus test/id' }), 'usage');

      expect(html).toContain('title="View in Stripe"');
      expect(html).toContain('href="https://dashboard.stripe.com/test/customers/cus%20test%2Fid"');
    } finally {
      nodeEnv.restore();
    }
  });

  it('renders the Stripe link in both entitlements and usage variants', () => {
    const nodeEnv = jest.replaceProperty(process.env, 'NODE_ENV', 'production');

    try {
      const organization = makeOrganization({ stripe_customer_id: 'cus_both' });

      for (const variant of ['entitlements', 'usage'] as const) {
        const html = renderOrg(organization, variant);
        expect(html).toContain('title="View in Stripe"');
        expect(html).toContain('href="https://dashboard.stripe.com/customers/cus_both"');
      }
    } finally {
      nodeEnv.restore();
    }
  });

  it('omits the Stripe link when there is no stripe customer id', () => {
    const nodeEnv = jest.replaceProperty(process.env, 'NODE_ENV', 'production');

    try {
      const html = renderOrg(
        makeOrganization({ name: 'No Stripe Org', stripe_customer_id: null }),
        'entitlements'
      );

      expect(html).toContain('No Stripe Org');
      expect(html).toContain('title="View in Pylon"');
      expect(html).not.toContain('title="View in Stripe"');
      expect(html).not.toContain('dashboard.stripe.com/customers/');
    } finally {
      nodeEnv.restore();
    }
  });
});
