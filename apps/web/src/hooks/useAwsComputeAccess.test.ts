import { useAwsComputeAccess } from './useAwsComputeAccess';

type QueryKind = 'enrollment' | 'status';

type QueryOptions = {
  kind: QueryKind;
  organizationId?: string;
  enabled?: boolean;
};

type QueryResult = {
  data?: unknown;
  isSuccess: boolean;
  isError: boolean;
};

let statusResult: QueryResult;
let enrollmentResult: QueryResult;
let queries: QueryOptions[];

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: QueryOptions) => {
    queries.push(options);
    if (!options.enabled) {
      return { data: undefined, isSuccess: false, isError: false };
    }
    return options.kind === 'enrollment' ? enrollmentResult : statusResult;
  },
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    awsCompute: {
      getEnrollment: { queryOptions: () => ({ kind: 'enrollment' }) },
      getStatus: { queryOptions: () => ({ kind: 'status' }) },
    },
    organizations: {
      awsCompute: {
        getEnrollment: {
          queryOptions: ({ organizationId }: { organizationId: string }) => ({
            kind: 'enrollment',
            organizationId,
          }),
        },
        getStatus: {
          queryOptions: ({ organizationId }: { organizationId: string }) => ({
            kind: 'status',
            organizationId,
          }),
        },
      },
    },
  }),
}));

function queryFor(kind: QueryKind): QueryOptions | undefined {
  return queries.find(query => query.kind === kind);
}

function reset(overrides: { status?: QueryResult; enrollment?: QueryResult } = {}) {
  queries = [];
  statusResult = overrides.status ?? { data: null, isSuccess: true, isError: false };
  enrollmentResult = overrides.enrollment ?? {
    data: { enrolled: false },
    isSuccess: true,
    isError: false,
  };
}

describe('useAwsComputeAccess', () => {
  beforeEach(() => {
    reset();
  });

  it.each([
    ['personal', undefined],
    ['organization', 'org_123'],
  ] as const)('skips enrollment when a saved connection exists (%s)', (_scope, organizationId) => {
    reset({ status: { data: { id: 'conn_1' }, isSuccess: true, isError: false } });

    expect(useAwsComputeAccess({ organizationId, enabled: true })).toBe(true);
    expect(queryFor('status')?.enabled).toBe(true);
    expect(queryFor('enrollment')?.enabled).toBe(false);
    if (organizationId !== undefined) {
      expect(queryFor('status')?.organizationId).toBe(organizationId);
      expect(queryFor('enrollment')?.organizationId).toBe(organizationId);
    }
  });

  it('consults enrollment when there is no saved connection', () => {
    reset({
      status: { data: null, isSuccess: true, isError: false },
      enrollment: { data: { enrolled: true }, isSuccess: true, isError: false },
    });

    expect(useAwsComputeAccess({ enabled: true })).toBe(true);
    expect(queryFor('enrollment')?.enabled).toBe(true);
  });

  it('denies access when there is no saved connection and enrollment is false', () => {
    reset({
      status: { data: null, isSuccess: true, isError: false },
      enrollment: { data: { enrolled: false }, isSuccess: true, isError: false },
    });

    expect(useAwsComputeAccess({ enabled: true })).toBe(false);
  });

  it('stays fail-open when enrollment errors without a saved connection', () => {
    reset({
      status: { data: null, isSuccess: true, isError: false },
      enrollment: { isSuccess: false, isError: true },
    });

    expect(useAwsComputeAccess({ enabled: true })).toBe(true);
    expect(queryFor('enrollment')?.enabled).toBe(true);
  });

  it('stays fail-open on a status error without enabling enrollment', () => {
    reset({ status: { isSuccess: false, isError: true } });

    expect(useAwsComputeAccess({ enabled: true })).toBe(true);
    expect(queryFor('enrollment')?.enabled).toBe(false);
  });

  it('waits for status before enabling enrollment', () => {
    reset({
      status: { isSuccess: false, isError: false },
      enrollment: { data: { enrolled: true }, isSuccess: true, isError: false },
    });

    expect(useAwsComputeAccess({ enabled: true })).toBe(false);
    expect(queryFor('enrollment')?.enabled).toBe(false);
  });

  it('disables both queries when the hook is disabled', () => {
    reset({ status: { data: { id: 'conn_1' }, isSuccess: true, isError: false } });

    expect(useAwsComputeAccess({ enabled: false })).toBe(false);
    expect(queryFor('status')?.enabled).toBe(false);
    expect(queryFor('enrollment')?.enabled).toBe(false);
  });
});
