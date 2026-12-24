import { useLocalSearchParams } from 'expo-router';

import { TodoListSettingsSheet } from '@/components/todos/todo-list-settings-sheet';
import { parseParam } from '@/lib/route-params';

export default function TodoListSettingsRoute() {
  const { listId, organizationId, afterCreate } = useLocalSearchParams<{
    listId?: string;
    organizationId?: string | string[];
    afterCreate?: string;
  }>();
  // A repeated `organizationId` query param arrives as an array. parseParam
  // returns null for it, which would silently create a personal list; keep the
  // malformed signal so the sheet rejects the scope instead.
  const organizationIdInvalid = Array.isArray(organizationId);
  return (
    <TodoListSettingsSheet
      listId={parseParam(listId)}
      organizationId={organizationIdInvalid ? null : parseParam(organizationId)}
      organizationIdInvalid={organizationIdInvalid}
      afterCreate={parseParam(afterCreate, ['back'] as const) ?? 'open'}
    />
  );
}
