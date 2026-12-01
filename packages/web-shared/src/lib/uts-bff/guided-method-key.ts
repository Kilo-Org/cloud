import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const guidedWorkosBinding = z.object({
  appOrganizationId: z.uuid(),
  workosOrganizationId: z.string().min(1).max(255),
});
export type GuidedWorkosBinding = z.infer<typeof guidedWorkosBinding>;

export function guidedMethodKey(provider: string, subject: string): string {
  return createHash('sha256')
    .update(JSON.stringify([provider, subject]))
    .digest('hex');
}
