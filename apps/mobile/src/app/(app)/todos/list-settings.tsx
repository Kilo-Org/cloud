import { useLocalSearchParams } from 'expo-router';

import { TodoListSettingsSheet } from '@/components/todos/todo-list-settings-sheet';
import { parseParam } from '@/lib/route-params';

function parseOrganizationIdParam(raw: string | string[] | undefined) {
  const value = parseParam(raw);
  return { value, invalid: raw !== undefined && value === null };
}

export default function TodoListSettingsRoute() {
  const { listId, organizationId, afterCreate } = useLocalSearchParams<{
    listId?: string;
    organizationId?: string | string[];
    afterCreate?: string;
  }>();
  // A repeated `organizationId` query param arrives as an array, and a
  // hand-built `?organizationId=` arrives as an empty string. parseParam
  // returns null for both, which would silently create a personal list; keep
  // the malformed signal so the sheet rejects the scope instead.
  const { value: parsedOrganizationId, invalid: organizationIdInvalid } =
    parseOrganizationIdParam(organizationId);
  return (
    <TodoListSettingsSheet
      listId={parseParam(listId)}
      organizationId={parsedOrganizationId}
      organizationIdInvalid={organizationIdInvalid}
      afterCreate={parseParam(afterCreate, ['back'] as const) ?? 'open'}
    />
  );
}
