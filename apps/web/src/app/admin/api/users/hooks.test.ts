import { useQuery } from '@tanstack/react-query';
import { adminFetch } from '@/lib/admin/admin-fetch';
import { useSearchUsers } from './hooks';

jest.mock('@tanstack/react-query', () => ({
  useQuery: jest.fn(options => options),
}));

jest.mock('@/lib/admin/admin-fetch', () => ({
  adminFetch: jest.fn(),
}));

const mockedUseQuery = jest.mocked(useQuery);
const mockedAdminFetch = jest.mocked(adminFetch);

type QueryOptions = {
  queryKey: readonly unknown[];
  enabled: boolean;
  queryFn: (context: { signal: AbortSignal }) => Promise<{ users: unknown[] }>;
};

function readOptions(searchTerm: string): QueryOptions {
  useSearchUsers(searchTerm);
  return mockedUseQuery.mock.calls.at(-1)![0] as unknown as QueryOptions;
}

describe('useSearchUsers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('queries the lightweight search endpoint with a trimmed search term', async () => {
    const signal = new AbortController().signal;
    const payload = {
      users: [{ id: 'user-1', google_user_email: 'alice@example.com', google_user_name: 'Alice' }],
    };
    mockedAdminFetch.mockResolvedValue(new Response(JSON.stringify(payload), { status: 200 }));
    const options = readOptions('  alice@example.com  ');

    expect(options.queryKey).toEqual(['search-users', 'alice@example.com']);
    expect(options.enabled).toBe(true);

    await expect(options.queryFn({ signal })).resolves.toEqual(payload);
    expect(mockedAdminFetch).toHaveBeenCalledWith(
      '/admin/api/users/search?search=alice%40example.com&limit=10',
      { signal }
    );
  });

  it('does not fetch when the search term is blank', () => {
    const options = readOptions('   ');

    expect(options.enabled).toBe(false);
    expect(options.queryKey).toEqual(['search-users', '']);
  });

  it('throws when the search endpoint responds with an error', async () => {
    mockedAdminFetch.mockResolvedValue(new Response(null, { status: 500 }));
    const options = readOptions('alice');

    await expect(options.queryFn({ signal: new AbortController().signal })).rejects.toThrow(
      'Failed to search users'
    );
  });
});
