import { type Href, useLocalSearchParams } from 'expo-router';

import { InvalidRouteState } from '@/components/invalid-route-state';
import { SessionChangesScreen } from '@/components/session-changes/session-changes-screen';
import { parseCloudAgentSessionId, parseOrganizationScope } from '@/lib/cloud-agent-scope';
import { parseParam } from '@/lib/route-params';

export default function SessionChangesRoute() {
  const {
    'session-id': rawSessionId,
    cloudAgentSessionId: rawCloudAgentSessionId,
    organizationId: rawOrganizationId,
    readOnly: rawReadOnly,
  } = useLocalSearchParams<{
    'session-id': string;
    cloudAgentSessionId?: string | string[];
    organizationId?: string | string[];
    readOnly?: string | string[];
  }>();
  const sessionId = parseParam(rawSessionId);
  if (!sessionId) {
    return <InvalidRouteState backTo={'/(app)' as Href} />;
  }
  return (
    <SessionChangesScreen
      sessionId={sessionId}
      cloudAgentSessionId={parseCloudAgentSessionId(rawCloudAgentSessionId)}
      organizationId={parseOrganizationScope(rawOrganizationId)}
      readOnly={parseParam(rawReadOnly) === '1'}
    />
  );
}
