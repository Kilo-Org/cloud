import { useLocalSearchParams } from 'expo-router';

import { parseParam, parsePositiveIntParam } from '@/lib/route-params';

export default function ValidOptionalIdentifierScreen() {
  const params = useLocalSearchParams<{
    groupId?: string;
    todoId?: string | string[];
    optional?: string;
  }>();
  const group = parseParam(params.groupId);
  const todo = parsePositiveIntParam(params.todoId);
  const optional = params.optional?.trim();
  return [group, todo, optional];
}
