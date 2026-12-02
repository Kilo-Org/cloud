import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { buildGitLabPlatformRepositoryId } from './instance-url';

export const gitLabProjectWebhookQuery = z.object({
  integration: z.uuid(),
  project: z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .transform(Number)
    .pipe(z.number().int().positive()),
});

export function deriveGitLabProjectWebhookToken(
  secret: string,
  integrationId: string,
  projectId: number,
  instanceUrl: string
): string {
  return createHmac('sha256', secret)
    .update('kilo:gitlab:project-webhook:v1\0')
    .update(integrationId)
    .update('\0')
    .update(buildGitLabPlatformRepositoryId({ instanceUrl, projectId }))
    .digest('hex');
}
