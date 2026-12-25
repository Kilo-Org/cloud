import { useLocalSearchParams } from 'expo-router';

import { ShareGateSheet } from '@/components/share/share-gate-sheet';
import { parseParam } from '@/lib/route-params';

export default function ShareGateScreen() {
  const { shareId } = useLocalSearchParams<{ shareId?: string }>();
  const id = parseParam(shareId) ?? undefined;
  return <ShareGateSheet shareId={id} />;
}
