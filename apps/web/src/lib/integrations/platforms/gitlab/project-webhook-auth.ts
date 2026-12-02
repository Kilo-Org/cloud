import 'server-only';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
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
  rotationValue: string,
  integrationId: string,
  projectId: number,
  instanceUrl: string
): string {
  const signingKey = getEnvVariable('NEXTAUTH_SECRET');
  if (!signingKey) throw new Error('Missing server signing key');
  return createHmac('sha256', signingKey)
    .update('kilo:gitlab:project-webhook:v1\0')
    .update(integrationId)
    .update('\0')
    .update(buildGitLabPlatformRepositoryId({ instanceUrl, projectId }))
    .update('\0')
    .update(rotationValue)
    .digest('hex');
}
