export type SearchUser = {
  id: string;
  google_user_email: string;
  google_user_name: string | null;
};

export type SearchUsersResponse = {
  users: SearchUser[];
};

export const DEFAULT_SEARCH_USERS_LIMIT = 10;
export const MAX_SEARCH_USERS_LIMIT = 100;
