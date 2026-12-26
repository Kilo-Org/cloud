import { useQuery } from '@tanstack/react-query';
import { adminFetch } from '@/lib/admin/admin-fetch';
import { DEFAULT_SEARCH_USERS_LIMIT, type SearchUsersResponse } from './search/contract';

export function useSearchUsers(searchTerm: string) {
  const trimmedSearchTerm = searchTerm.trim();

  return useQuery({
    queryKey: ['search-users', trimmedSearchTerm],
    queryFn: async ({ signal }): Promise<SearchUsersResponse> => {
      const response = await adminFetch(
        `/admin/api/users/search?search=${encodeURIComponent(trimmedSearchTerm)}&limit=${DEFAULT_SEARCH_USERS_LIMIT}`,
        { signal }
      );
      if (!response.ok) {
        throw new Error('Failed to search users');
      }
      return response.json() as Promise<SearchUsersResponse>;
    },
    enabled: trimmedSearchTerm.length > 0,
    staleTime: 30000, // Cache results for 30 seconds
  });
}
