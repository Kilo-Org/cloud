import { z } from 'zod';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { awsEc2ImageIdSchema } from '@kilocode/worker-utils/aws-ec2';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import { awsEc2FilesystemBase } from '../byoc/aws-ec2-provider.js';
import {
  decryptAwsEc2ByocConfiguration,
  fetchAwsByocConnection,
  resolveAwsEc2ByocConfiguration,
} from '../byoc/aws-credential-resolver.js';
import { ByocAwsProviderError } from '../byoc/aws-errors.js';
import { createAwsEc2RuntimeAccess } from '../byoc/aws-ec2-runtime.js';
import { enrolledByocOwner, type ByocOwner } from '../byoc/owner.js';
import type { Env } from '../types.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

export const awsEc2BuildTargetSchema = z
  .object({
    provider: z.literal('aws-ec2'),
    instance: z.literal('aws-ec2-8g'),
    credentialId: z.uuid(),
    baseImage: z.string().max(256),
  })
  .strict()
  .refine(target => {
    // Matches awsEc2FilesystemBase: the connection, its installation, and its host image.
    const prefix = `aws-ec2-image:v1:${target.credentialId}/`;
    if (!target.baseImage.startsWith(prefix)) return false;
    const [installation, imageId, ...rest] = target.baseImage.slice(prefix.length).split('/');
    return (
      rest.length === 0 &&
      z.uuid().safeParse(installation).success &&
      awsEc2ImageIdSchema.safeParse(imageId).success
    );
  });

export type AwsEc2BuilderAllocation = {
  sandboxId: `ses-${string}`;
  allocationId: string;
  environmentId: string;
  buildId: string;
  actorUserId: string;
  owner: EnvironmentReference['owner'];
  provider: 'aws-ec2';
  target: z.infer<typeof awsEc2BuildTargetSchema>;
};
export function awsBuildOwner(owner: EnvironmentReference['owner']): ByocOwner {
  return owner.type === 'organization' ? { organizationId: owner.id } : { userId: owner.id };
}

export async function resolveAwsEc2EnvironmentBuildTarget(
  env: Env,
  reference: EnvironmentReference,
  ctx?: SecretsExecutionContext,
  preloadedConnection?: Awaited<ReturnType<typeof fetchAwsByocConnection>>
) {
  const provider = 'aws-ec2' as const;
  const owner = enrolledByocOwner(
    env.BYOC_AWS_IDS,
    reference.owner.type === 'organization'
      ? { orgId: reference.owner.id }
      : { userId: reference.owner.id }
  );
  const unavailable = { ok: false as const, provider, reason: 'AWS compute setup is not ready' };
  if (!owner) return unavailable;
  try {
    const connection =
      preloadedConnection ?? (await fetchAwsByocConnection(env, owner, undefined, ctx));
    if (connection.setupStatus !== 'ready') return unavailable;
    const configuration = await decryptAwsEc2ByocConfiguration(
      env,
      {
        ...owner,
        credentialId: connection.credentialId,
      },
      connection,
      ctx
    );
    // A stack update can change the live host AMI without rewriting the saved connection, so the
    // build target names the live base that the launch will read.
    const live = await (await createAwsEc2RuntimeAccess(env, ctx)(configuration)).resolveStack();
    return {
      ok: true as const,
      target: awsEc2BuildTargetSchema.parse({
        provider,
        instance: 'aws-ec2-8g',
        credentialId: connection.credentialId,
        baseImage: awsEc2FilesystemBase(connection.credentialId, live),
      }),
    };
  } catch (error) {
    if (error instanceof ByocAwsProviderError) return unavailable;
    // A transient live-stack read refuses this build; the next attempt can succeed.
    if (
      error instanceof AwsRequestError &&
      (error.status === 0 || error.status === 429 || error.status >= 500)
    )
      return unavailable;
    throw error;
  }
}

export async function resolveAwsEc2BuildConfiguration(
  env: Env,
  allocation: AwsEc2BuilderAllocation
) {
  const source = {
    ...awsBuildOwner(allocation.owner),
    credentialId: allocation.target.credentialId,
  };
  return resolveAwsEc2ByocConfiguration(env, source);
}
