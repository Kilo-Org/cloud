import { type Href, useLocalSearchParams } from 'expo-router';

import { InvalidRouteState } from '@/components/invalid-route-state';
import { AcceptInviteScreen } from '@/components/organization/accept-invite-screen';
import { parseParam } from '@/lib/route-params';

export default function AcceptInviteRoute() {
  const { token } = useLocalSearchParams<{ token: string }>();
  const inviteToken = parseParam(token);
  if (inviteToken === null) {
    return <InvalidRouteState backTo={'/(app)' as Href} />;
  }
  return <AcceptInviteScreen key={inviteToken} token={inviteToken} />;
}
