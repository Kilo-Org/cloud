import { useEffect, useState } from 'react';

import { useOrganization } from '@/lib/organization-context';

export function useOpenedUnderOrganizationId(): string | null | undefined {
  const { organizationId, isLoaded } = useOrganization();
  const [opened, setOpened] = useState<string | null | undefined>();
  useEffect(() => {
    setOpened(current => (current === undefined && isLoaded ? organizationId : current));
  }, [isLoaded, organizationId]);
  return opened;
}
