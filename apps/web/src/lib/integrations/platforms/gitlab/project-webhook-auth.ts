import 'server-only';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { createHash, createHmac } from 'node:crypto';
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

type ProjectWebhookSigningKey = { key: string; version: string };

export async function readGitLabProjectWebhookSigningKey() {
  const key = await readServerSecret('GITLAB_PROJECT_WEBHOOK_SIGNING_KEY');
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid GitLab project webhook signing key');
  return { key, version: createHash('sha256').update(key).digest('hex').slice(0, 24) };
}

export function deriveGitLabProjectWebhookToken(
  signing: ProjectWebhookSigningKey,
  rotationValue: string,
  integrationId: string,
  projectId: number,
  instanceUrl: string
): string {
  const digest = createHmac('sha256', signing.key)
    .update('kilo:gitlab:project-webhook:v2\0')
    .update(signing.version)
    .update('\0')
    .update(integrationId)
    .update('\0')
    .update(buildGitLabPlatformRepositoryId({ instanceUrl, projectId }))
    .update('\0')
    .update(rotationValue)
    .digest('hex');
  return `${signing.version}.${digest}`;
}
