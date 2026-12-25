import { useLocalSearchParams } from 'expo-router';

import { parseParam } from '@/lib/route-params';

export default function OptionalIdentifierScreen() {
  const {
    groupId,
    modeId,
    shareId,
    'org-id': orgId,
    filter,
  } = useLocalSearchParams<{
    groupId?: string;
    modeId?: string | string[];
    shareId?: string;
    'org-id'?: string;
    filter?: string;
  }>();
  const group = groupId ?? null; // reported
  const mode = modeId?.trim(); // reported
  const share = shareId; // reported
  const org = orgId?.toLowerCase(); // reported
  const validGroup = parseParam(groupId);
  const validMode = parseParam(modeId);
  const validShare = parseParam(shareId);
  const validOrg = parseParam(orgId);
  const optional = filter?.trim();
  return [group, mode, share, org, validGroup, validMode, validShare, validOrg, optional];
}
