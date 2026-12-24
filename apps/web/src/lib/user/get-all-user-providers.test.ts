import { kilocode_users, user_auth_provider } from '@kilocode/db/schema';

type PendingQuery = {
  fields: unknown;
  table: unknown;
  resolve: (rows: unknown[]) => void;
};

const pendingQueries: PendingQuery[] = [];

function makeSelectChain(fields: unknown) {
  let table: unknown;
  const chain = {
    from(nextTable: unknown) {
      table = nextTable;
      return chain;
    },
    where() {
      return chain;
    },
    orderBy() {
      return new Promise<unknown[]>(resolve => {
        pendingQueries.push({ fields, table, resolve });
      });
    },
    limit() {
      return new Promise<unknown[]>(resolve => {
        pendingQueries.push({ fields, table, resolve });
      });
    },
    then(
      onfulfilled?: ((value: unknown[]) => unknown) | null,
      onrejected?: ((reason: unknown) => unknown) | null
    ) {
      return new Promise<unknown[]>(resolve => {
        pendingQueries.push({ fields, table, resolve });
      }).then(onfulfilled, onrejected);
    },
  };
  return chain;
}

const mockSelect = jest.fn((fields: unknown) => makeSelectChain(fields));
const mockSelectDistinct = jest.fn((fields: unknown) => makeSelectChain(fields));
const mockFindUserById = jest.fn();
const dbMock = {
  select: mockSelect,
  selectDistinct: mockSelectDistinct,
  query: {
    kilocode_users: { findMany: jest.fn() },
    user_auth_provider: { findFirst: jest.fn() },
  },
};

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  get db() {
    return dbMock;
  },
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: (...args: unknown[]) => mockFindUserById(...args),
}));
jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: () => ({
    capture: jest.fn(),
    debug: jest.fn(),
  }),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

import { getAllUserProviders } from '@/lib/user';

function takePendingQuery(table: unknown): PendingQuery {
  const index = pendingQueries.findIndex(query => query.table === table);
  if (index === -1) {
    throw new Error(`No pending query for table ${String(table)}`);
  }
  const [query] = pendingQueries.splice(index, 1);
  return query;
}

describe('getAllUserProviders', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pendingQueries.length = 0;
  });

  it('starts the linked and normalized email candidate lookups concurrently', async () => {
    const lookup = getAllUserProviders('first.last+sign-in@example.test');

    // Both independent candidate queries must be in flight before either resolves.
    expect(mockSelectDistinct).toHaveBeenCalledTimes(1);
    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(pendingQueries.map(query => query.table)).toEqual([user_auth_provider, kilocode_users]);

    takePendingQuery(user_auth_provider).resolve([]);
    takePendingQuery(kilocode_users).resolve([
      {
        id: 'user-1',
        google_user_email: 'first.last@example.test',
        hosted_domain: null,
        providers: [
          { provider: 'github', hosted_domain: null },
          { provider: 'google', hosted_domain: null },
          { provider: 'workos', hosted_domain: 'example.com' },
        ],
      },
    ]);

    await expect(lookup).resolves.toEqual({
      kind: 'found',
      user: {
        kiloUserId: 'user-1',
        providers: ['github', 'google', 'workos'],
        primaryEmail: 'first.last@example.test',
        workosHostedDomain: 'example.com',
      },
    });
    // The provider projection is part of the matched-user query, with no follow-up query.
    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(pendingQueries).toEqual([]);
    expect(mockFindUserById).not.toHaveBeenCalled();
  });

  it('loads a secondary linked-email account with providers in one follow-up query', async () => {
    const lookup = getAllUserProviders('linked@example.com');

    expect(pendingQueries).toHaveLength(2);
    takePendingQuery(user_auth_provider).resolve([{ kilo_user_id: 'user-2' }]);
    takePendingQuery(kilocode_users).resolve([]);

    await new Promise<void>(resolve => setImmediate(resolve));

    expect(pendingQueries).toHaveLength(1);
    expect(pendingQueries[0].table).toBe(kilocode_users);
    takePendingQuery(kilocode_users).resolve([
      {
        id: 'user-2',
        google_user_email: 'primary@example.com',
        hosted_domain: null,
        providers: [{ provider: 'email', hosted_domain: null }],
      },
    ]);

    await expect(lookup).resolves.toEqual({
      kind: 'found',
      user: {
        kiloUserId: 'user-2',
        providers: ['email'],
        primaryEmail: 'primary@example.com',
        workosHostedDomain: undefined,
      },
    });
    expect(mockSelect).toHaveBeenCalledTimes(2);
    expect(mockFindUserById).not.toHaveBeenCalled();
  });

  it('returns not_found when a linked provider points at a deleted user', async () => {
    const lookup = getAllUserProviders('dangling@example.com');

    takePendingQuery(user_auth_provider).resolve([{ kilo_user_id: 'missing-user' }]);
    takePendingQuery(kilocode_users).resolve([]);
    await new Promise<void>(resolve => setImmediate(resolve));
    takePendingQuery(kilocode_users).resolve([]);

    await expect(lookup).resolves.toEqual({ kind: 'not_found' });
    expect(mockSelect).toHaveBeenCalledTimes(2);
  });

  it('infers providers for a matched rowless account', async () => {
    const lookup = getAllUserProviders('rowless@example.com');

    takePendingQuery(user_auth_provider).resolve([]);
    takePendingQuery(kilocode_users).resolve([
      {
        id: '00000000-0000-4000-8000-000000000001',
        google_user_email: 'rowless@example.com',
        hosted_domain: 'example.com',
        providers: [],
      },
    ]);

    await expect(lookup).resolves.toEqual({
      kind: 'found',
      user: {
        kiloUserId: '00000000-0000-4000-8000-000000000001',
        providers: ['email'],
        primaryEmail: 'rowless@example.com',
        workosHostedDomain: undefined,
      },
    });
    expect(mockSelect).toHaveBeenCalledTimes(1);
  });

  it('fails closed as ambiguous when exact and normalized sources name different users', async () => {
    const lookup = getAllUserProviders('shared@example.com');

    takePendingQuery(user_auth_provider).resolve([{ kilo_user_id: 'user-a' }]);
    takePendingQuery(kilocode_users).resolve([
      {
        id: 'user-b',
        google_user_email: 'shared@example.com',
        hosted_domain: null,
        providers: [],
      },
    ]);

    await expect(lookup).resolves.toEqual({ kind: 'ambiguous' });
    expect(mockSelect).toHaveBeenCalledTimes(1);
  });
});
