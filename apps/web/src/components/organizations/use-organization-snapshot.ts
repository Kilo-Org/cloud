'use client';

import { useState } from 'react';
import type { Organization } from '@kilocode/db/schema';
import { useOrganizationWithMembers } from '@/app/api/organizations/hooks';

type OrganizationSnapshot = Pick<Organization, 'plan' | 'settings'>;

type SnapshotBaseline = {
  key: string;
  dataUpdatedAt: number;
  data: OrganizationSnapshot | undefined;
};

function snapshotKey(
  organizationId: string,
  initialOrganization: OrganizationSnapshot | undefined
): string {
  if (!initialOrganization) return `${organizationId}:none`;
  return `${organizationId}:${initialOrganization.plan}:${JSON.stringify(initialOrganization.settings)}`;
}

/**
 * Prefer a server-rendered organization snapshot over cached `withMembers`
 * data. A disabled query observer still returns cached data, so cached data is
 * only used once the query result changes after this component first observed
 * the current server snapshot (for example after a mutation invalidates the
 * query). A new server snapshot resets that baseline so stale cache cannot
 * shadow it.
 */
export function useOrganizationSnapshot(
  organizationId: string,
  initialOrganization?: OrganizationSnapshot
): OrganizationSnapshot | undefined {
  const { data: organizationData, dataUpdatedAt } = useOrganizationWithMembers(organizationId, {
    enabled: !initialOrganization,
  });
  const key = snapshotKey(organizationId, initialOrganization);
  const [baseline, setBaseline] = useState<SnapshotBaseline>(() => ({
    key,
    dataUpdatedAt,
    data: organizationData,
  }));

  if (baseline.key !== key) {
    setBaseline({ key, dataUpdatedAt, data: organizationData });
    return initialOrganization ?? organizationData;
  }

  if (!initialOrganization) return organizationData;
  if (
    organizationData &&
    (dataUpdatedAt !== baseline.dataUpdatedAt || organizationData !== baseline.data)
  ) {
    return organizationData;
  }
  return initialOrganization;
}
