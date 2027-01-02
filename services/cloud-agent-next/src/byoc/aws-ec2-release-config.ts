import { AWS_SETUP_UNAVAILABLE_CODE } from '@kilocode/app-shared/cloud-agent-error';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { awsEc2ImageIdSchema } from '@kilocode/worker-utils/aws-ec2';
import { awsEc2ByocReleaseSchema } from '@kilocode/worker-utils/aws-onboarding';
import { z } from 'zod';
import { readCloudAgentNextSecret, readCloudAgentNextSecrets } from '../secrets.js';
import type { Env } from '../types.js';
import { isApprovedAwsEc2Image } from './aws-ec2-stack.js';
import { AwsSetupError } from './aws-errors.js';

const releaseConfigSchema = z.object({
  approvedHostAmiIds: z.array(awsEc2ImageIdSchema).min(1),
  release: z.unknown().optional(),
});

export async function readAwsEc2HostAmiIds(
  env: Env,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (env.AWS_EC2_BYOC_CONFIG === undefined) {
    return readCloudAgentNextSecret(env, 'AWS_EC2_HOST_AMI_IDS', ctx);
  }

  // Preserve the existing allowlist for stacks and workspaces pinned before the move to Wrangler.
  const { approvedHostAmiIds } = releaseConfigSchema.parse(env.AWS_EC2_BYOC_CONFIG);
  const legacy = await readCloudAgentNextSecrets(env, ['AWS_EC2_HOST_AMI_IDS'], ctx);
  const legacyImages = legacy.AWS_EC2_HOST_AMI_IDS?.split(',').map(id => id.trim()) ?? [];
  return [...new Set([...legacyImages, ...approvedHostAmiIds])].filter(Boolean).join(',');
}

export async function readAwsEc2Release(env: Env, ctx?: SecretsExecutionContext) {
  const config =
    env.AWS_EC2_BYOC_CONFIG === undefined
      ? undefined
      : releaseConfigSchema.parse(env.AWS_EC2_BYOC_CONFIG);
  let manifest: unknown;
  let approvedImages: string | undefined;
  if (config && config.release !== 'legacy') {
    manifest = config.release;
    approvedImages = config.approvedHostAmiIds.join(',');
  } else {
    // The first rollback can restore the previous offer without removing new runtime approvals.
    const legacy = await readCloudAgentNextSecrets(
      env,
      ['AWS_EC2_BYOC_RELEASE', 'AWS_EC2_HOST_AMI_IDS'],
      ctx
    );
    manifest = legacy.AWS_EC2_BYOC_RELEASE && JSON.parse(legacy.AWS_EC2_BYOC_RELEASE);
    approvedImages = legacy.AWS_EC2_HOST_AMI_IDS;
  }

  const selected = awsEc2ByocReleaseSchema.parse(manifest);
  if (!isApprovedAwsEc2Image(approvedImages, selected.imageId)) {
    throw new AwsSetupError(AWS_SETUP_UNAVAILABLE_CODE);
  }
  return selected;
}
