import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  useAddOrganizationTaxId,
  useDeleteOrganizationTaxId,
  useOrganizationBillingDetails,
  useUpdateOrganizationBillingCustomer,
} from '@/app/api/organizations/hooks';
import { OrganizationBillingDetailsCard } from './OrganizationBillingDetailsCard';

jest.mock('@/app/api/organizations/hooks');
jest.mock('sonner', () => ({ toast: { error: jest.fn(), success: jest.fn() } }));

Object.assign(globalThis, { React });

const query = jest.mocked(useOrganizationBillingDetails);
const mutationResult = () => ({ mutateAsync: jest.fn(), isPending: false });

function render() {
  return renderToStaticMarkup(
    React.createElement(OrganizationBillingDetailsCard, { organizationId: 'org_123' })
  );
}

beforeEach(() => {
  jest.mocked(useUpdateOrganizationBillingCustomer).mockReturnValue(mutationResult() as never);
  jest.mocked(useAddOrganizationTaxId).mockReturnValue(mutationResult() as never);
  jest.mocked(useDeleteOrganizationTaxId).mockReturnValue(mutationResult() as never);
});

afterEach(() => {
  jest.clearAllMocks();
});

describe('OrganizationBillingDetailsCard', () => {
  it('shows a retry instead of an empty form when the details load fails', () => {
    query.mockReturnValue({
      data: undefined,
      isError: true,
      isFetching: false,
      error: new Error('Stripe is unavailable'),
      refetch: jest.fn(),
    } as never);

    const html = render();

    expect(html).toContain('Could not load billing details');
    expect(html).toContain('Stripe is unavailable');
    expect(html).toContain('Retry');
    expect(html).not.toContain('No tax IDs added');
    expect(html).not.toContain('Save billing details');
  });

  it('keeps the form disabled and reports loading until the details arrive', () => {
    query.mockReturnValue({
      data: undefined,
      isError: false,
      isFetching: true,
      error: null,
      refetch: jest.fn(),
    } as never);

    const html = render();

    expect(html).toContain('Loading tax IDs…');
    expect(html).not.toContain('No tax IDs added');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Save billing details<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>.*Add<\/button>/);
  });

  it('renders saved details and the empty tax ID state once loaded', () => {
    query.mockReturnValue({
      data: {
        name: 'Acme Inc',
        address: {
          line1: '1 Main St',
          line2: null,
          city: 'Springfield',
          state: 'CA',
          postal_code: '90210',
          country: 'US',
        },
        taxIds: [],
      },
      isError: false,
      isFetching: false,
      error: null,
      refetch: jest.fn(),
    } as never);

    const html = render();

    expect(html).toContain('No tax IDs added');
    expect(html).not.toContain('Loading tax IDs…');
  });
});
