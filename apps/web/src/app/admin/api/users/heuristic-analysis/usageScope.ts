import { z } from 'zod';
import type { ProfileUsageScope } from '@/lib/profile-usage';

export function parseUsageScope(value: string | null): ProfileUsageScope | null {
  if (value === null || value === 'all') return { kind: 'all' };
  if (value === 'personal') return { kind: 'personal' };
  if (!z.uuid().safeParse(value).success) return null;
  return { kind: 'organization', organizationId: value };
}
