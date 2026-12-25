// The personal deduction history reads a procedure newer than the app, so a
// server that predates it answers `NOT_FOUND` on page one. That one answer is
// an empty page so older servers keep listing purchases and grants; a missing
// procedure on a later page or any other failure still surfaces.
import { QueryClient, type QueryFunctionContext, type QueryKey } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import {
  type CreditDeductionHistoryPage,
  creditDeductionHistoryQueryFn,
} from './credit-deduction-history-read';

type Cursor = { createdAt: string; id: string };

/** The tRPC client error shape: the code under `data`, the message on the error. */
function trpcError(code: string, message: string): Error {
  return Object.assign(new Error(message), { data: { code } });
}

/** tRPC's own answer for a path the router does not define. */
const MISSING_PROCEDURE_MESSAGE = 'No "query"-procedure on path "user.getCreditDeductionHistory"';

const baseContext = {
  client: new QueryClient(),
  queryKey: ['user', 'getCreditDeductionHistory'],
  signal: new AbortController().signal,
  meta: undefined,
};

function reading(pageParam: Cursor | undefined, read: () => Promise<CreditDeductionHistoryPage>) {
  const context: QueryFunctionContext<QueryKey, Cursor | undefined> = {
    ...baseContext,
    pageParam,
    direction: 'forward',
  };
  return creditDeductionHistoryQueryFn(vi.fn(read))(context);
}

describe('creditDeductionHistoryQueryFn', () => {
  it('resolves a missing procedure on page one as an empty page', async () => {
    await expect(
      reading(undefined, () => Promise.reject(trpcError('NOT_FOUND', MISSING_PROCEDURE_MESSAGE)))
    ).resolves.toEqual({ deductions: [], hasMore: false, nextCursor: null });
  });

  it('rethrows a missing procedure on a later page', async () => {
    const error = trpcError('NOT_FOUND', MISSING_PROCEDURE_MESSAGE);
    await expect(
      reading({ createdAt: '2026-07-31T10:00:00.957050Z', id: crypto.randomUUID() }, () =>
        Promise.reject(error)
      )
    ).rejects.toBe(error);
  });

  it('rethrows a bare NOT_FOUND so the screen keeps its not-found state', async () => {
    const error = trpcError('NOT_FOUND', 'Credit deduction not found');
    await expect(reading(undefined, () => Promise.reject(error))).rejects.toBe(error);
  });

  it('rethrows FORBIDDEN unchanged', async () => {
    const error = trpcError('FORBIDDEN', 'Not allowed');
    await expect(reading(undefined, () => Promise.reject(error))).rejects.toBe(error);
  });

  it('returns a successful page unchanged', async () => {
    const page: CreditDeductionHistoryPage = {
      deductions: [
        {
          id: 'deduction-1',
          date: '2026-11-11T10:00:00.000000Z',
          description: 'Usage',
          amount_mUsd: -1_000_000,
          kind: 'deduction',
          expiry: null,
          reason: 'usage',
          planName: null,
          purchase: null,
        },
      ],
      hasMore: false,
      nextCursor: null,
    };
    await expect(reading(undefined, () => Promise.resolve(page))).resolves.toBe(page);
  });
});
