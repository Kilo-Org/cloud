import { useState } from 'react';
import type { SearchUser } from '@/app/admin/api/users/search/contract';
import { useDebouncedValue } from '@/components/organizations/guardrails/mcp-and-skills/use-debounced-value';

const USER_SEARCH_DEBOUNCE_MS = 300;

export function useDebouncedUserSearch(open: boolean) {
  const [email, setEmail] = useState('');
  const [selectedUser, setSelectedUser] = useState<SearchUser | null>(null);

  const query = open && !selectedUser ? email : '';
  const debouncedQuery = useDebouncedValue(query, USER_SEARCH_DEBOUNCE_MS);
  const searchTerm = query === debouncedQuery ? debouncedQuery : '';

  const handleEmailChange = (value: string) => {
    setEmail(value);
    setSelectedUser(null);
  };

  const handleUserSelect = (user: SearchUser) => {
    setSelectedUser(user);
    setEmail(user.google_user_email);
  };

  const reset = () => {
    setEmail('');
    setSelectedUser(null);
  };

  return {
    email,
    selectedUser,
    searchTerm,
    handleEmailChange,
    handleUserSelect,
    reset,
  };
}
