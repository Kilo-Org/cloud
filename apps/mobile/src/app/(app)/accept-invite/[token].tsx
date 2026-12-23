import { useLocalSearchParams } from 'expo-router';

import { AcceptInviteScreen } from '@/components/organization/accept-invite-screen';
import { parseParam } from '@/lib/route-params';

export default function AcceptInviteRoute() {
  const { token } = useLocalSearchParams<{ token: string }>();
  const parsed = parseParam(token);

  return <AcceptInviteScreen key={parsed ?? ''} token={parsed ?? ''} />;
}
