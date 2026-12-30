'use client';

import { useCallback, type ReactNode } from 'react';
import { createDrawerStack, type DrawerStackRenderContent } from '@/components/drawer';
import type { OrganizationGroupsDrawerRef } from './types';
import { renderOrganizationGroupsDrawerContent } from './renderOrganizationGroupsDrawerContent';

const {
  DrawerStackProvider: BaseProvider,
  useDrawerStack,
  useDrawerStackActions,
} = createDrawerStack<OrganizationGroupsDrawerRef>();

export {
  useDrawerStack as useOrganizationGroupsDrawerStack,
  useDrawerStackActions as useOrganizationGroupsDrawerActions,
};

export function OrganizationGroupsDrawerStackProvider({
  children,
  organizationId,
}: {
  children: ReactNode;
  organizationId: string;
}) {
  const renderContent = useCallback<DrawerStackRenderContent<OrganizationGroupsDrawerRef>>(
    (entry, helpers) => renderOrganizationGroupsDrawerContent(organizationId, entry, helpers),
    [organizationId]
  );

  return (
    <BaseProvider width={760} renderContent={renderContent}>
      {children}
    </BaseProvider>
  );
}
