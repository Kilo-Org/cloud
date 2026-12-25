import { useLocalSearchParams } from 'expo-router';

import { parseParam } from '@/lib/route-params';

export default function RequiredKeyScreen() {
  const {
    'report-id': reportId,
    filter,
    mode,
  } = useLocalSearchParams<{
    'report-id': string;
    filter?: string;
    mode: string | string[];
  }>();
  const label = reportId.trim(); // reported
  const validated = parseParam(reportId);
  const optional = filter?.trim();
  const union = mode;
  return [label, validated, optional, union];
}
