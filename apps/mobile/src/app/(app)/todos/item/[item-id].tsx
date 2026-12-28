import { useLocalSearchParams } from 'expo-router';

import { InvalidRouteState } from '@/components/invalid-route-state';
import { TodoDetailScreen } from '@/components/todos/todo-detail-screen';
import { AGENTS_SESSIONS_HREF } from '@/lib/agents-sessions-route';
import { parseParam } from '@/lib/route-params';

export default function TodoDetailRoute() {
  const { 'item-id': rawItemId } = useLocalSearchParams<{ 'item-id': string }>();
  const itemId = parseParam(rawItemId);
  if (itemId === null) {
    return <InvalidRouteState backTo={AGENTS_SESSIONS_HREF} />;
  }
  return <TodoDetailScreen itemId={itemId} />;
}
