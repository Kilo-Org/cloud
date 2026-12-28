import { eq } from 'drizzle-orm';
import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { auto_model } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { NextRequest } from 'next/server';

// Use a distinct sentinel id so the route must actually read the canonical
// tier table rather than a matching hardcoded literal.
jest.mock('@kilocode/app-shared/organizations/model-access', () => {
  const actual = jest.requireActual('@kilocode/app-shared/organizations/model-access');
  return {
    ...actual,
    KILO_AUTO_MODEL_TIERS: {
      ...actual.KILO_AUTO_MODEL_TIERS,
      efficient: {
        ...actual.KILO_AUTO_MODEL_TIERS.efficient,
        id: 'kilo-auto/efficient-sentinel',
      },
    },
  };
});
jest.mock('@/lib/internal-api-auth', () => ({
  authorizeInternalStsOnlyRequest: jest.fn(async () => null),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: jest.fn() },
}));
jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual('drizzle-orm');
  return { ...actual, eq: jest.fn(actual.eq) };
});

import { GET } from './route';

const mockedEq = jest.mocked(eq);
const mockSelect = jest.mocked(db.select);

describe('GET /api/internal/auto-routing-benchmark/production-profile', () => {
  beforeEach(() => {
    mockedEq.mockClear();
    mockSelect.mockReset();
    mockSelect.mockImplementationOnce(() => {
      const query = {
        from: () => query,
        innerJoin: () => query,
        where: () => query,
        groupBy: () => query,
        as: () => 'per_session',
      };
      return query as never;
    });
    mockSelect.mockImplementationOnce(
      () => ({ from: () => Promise.resolve([{ sampleRequests: 0 }]) }) as never
    );
  });

  it('filters production usage by the canonical efficient tier id', async () => {
    const response = await GET(
      new NextRequest(
        'https://app.example.test/api/internal/auto-routing-benchmark/production-profile'
      )
    );

    expect(response.status).toBe(200);
    expect(mockedEq).toHaveBeenCalledWith(
      auto_model.auto_model,
      KILO_AUTO_MODEL_TIERS.efficient.id
    );
  });
});
