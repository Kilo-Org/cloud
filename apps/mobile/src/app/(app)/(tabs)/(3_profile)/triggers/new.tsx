import { useLocalSearchParams } from 'expo-router';

import { TriggerCreateScreen } from '@/components/cloud-triggers/trigger-create-screen';
import { triggerCreateHref } from '@/lib/cloud-triggers/trigger-routes';
import { normalizeOrgQueryParam } from '@/lib/org-deep-link';
import { useRepairTriggerRouteStack } from '@/lib/hooks/use-repair-trigger-route-stack';

export default function NewTriggerRoute() {
  const { org } = useLocalSearchParams<{ org?: string }>();
  const organizationId = normalizeOrgQueryParam(org);
  // A link that arrives without the triggers list beneath it rebuilds it, so
  // Back returns to the list instead of leaving the profile tree.
  useRepairTriggerRouteStack({
    self: triggerCreateHref(organizationId),
    organizationId,
  });
  return <TriggerCreateScreen organizationId={organizationId} />;
}
