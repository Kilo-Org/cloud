import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  TOPUP_AMOUNT_QUERY_STRING_KEY,
  TOPUP_TRANSACTION_QUERY_STRING_KEY,
} from '@kilocode/web-shared/lib/organizations/constants';

Object.assign(globalThis, { React });

const transactionId = '00000000-0000-4000-8000-000000000001';
let mockSearchParams = new URLSearchParams();
let mockConfirmation: { amount_mUsd: number; expiryDate: string | null } | undefined;

jest.mock('next/navigation', () => ({
  useSearchParams: () => mockSearchParams,
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    user: {
      getCreditPurchaseConfirmation: {
        queryOptions: (input: unknown) => ({ input }),
      },
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: mockConfirmation }),
}));

const headerPromise = import('./OrganizationTopupSuccessHeader');

function renderHeader(props: { amountUsd?: string; topupTransactionId?: string } = {}) {
  return headerPromise.then(({ OrganizationTopupSuccessHeader }) =>
    renderToStaticMarkup(
      createElement(OrganizationTopupSuccessHeader, {
        organizationName: 'Acme',
        organizationId: 'org_123',
        onDismiss: () => {},
        ...props,
      })
    )
  );
}

beforeEach(() => {
  mockSearchParams = new URLSearchParams();
  mockConfirmation = undefined;
});

describe('OrganizationTopupSuccessHeader', () => {
  test('prefers the confirmation amount over a drifted amount prop', async () => {
    mockSearchParams = new URLSearchParams({
      [TOPUP_AMOUNT_QUERY_STRING_KEY]: '20',
      [TOPUP_TRANSACTION_QUERY_STRING_KEY]: transactionId,
    });
    mockConfirmation = { amount_mUsd: 30_000_000, expiryDate: null };

    const html = await renderHeader({ amountUsd: '20' });

    expect(html).toContain('$30.00');
    expect(html).not.toContain('$20.00');
  });

  test('renders nothing when a valid transaction has no confirmation yet', async () => {
    mockSearchParams = new URLSearchParams({
      [TOPUP_AMOUNT_QUERY_STRING_KEY]: '20',
      [TOPUP_TRANSACTION_QUERY_STRING_KEY]: transactionId,
    });

    const html = await renderHeader({ amountUsd: '20' });

    expect(html).toBe('');
  });

  test('keeps the legacy amount fallback when no valid transaction id is present', async () => {
    mockSearchParams = new URLSearchParams({ [TOPUP_AMOUNT_QUERY_STRING_KEY]: '20' });

    const html = await renderHeader({ amountUsd: '20' });

    expect(html).toContain('$20.00');
  });
});
