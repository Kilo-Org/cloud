import { useQuery } from '@tanstack/react-query';
import { adminFetch } from '@/lib/admin/admin-fetch';

type User = {
  id: string;
  google_user_email: string;
  google_user_name: string | null;
};

type SearchUsersResponse = {
  users: User[];
};

export function useSearchUsers(searchTerm: string) {
  const trimmedSearchTerm = searchTerm.trim();

  return useQuery({
    queryKey: ['search-users', trimmedSearchTerm],
    queryFn: async ({ signal }): Promise<SearchUsersResponse> => {
      const response = await adminFetch(
        `/admin/api/users/search?search=${encodeURIComponent(trimmedSearchTerm)}&limit=10`,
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
