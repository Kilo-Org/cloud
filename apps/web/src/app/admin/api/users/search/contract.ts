export type SearchUser = {
  id: string;
  google_user_email: string;
  google_user_name: string | null;
};

export type SearchUsersResponse = {
  users: SearchUser[];
};

export { DEFAULT_SEARCH_USERS_LIMIT, MAX_SEARCH_USERS_LIMIT } from '@/lib/admin/user-search-limits';
