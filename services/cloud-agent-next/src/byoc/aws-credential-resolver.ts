import { ByocAwsProviderError } from './aws-errors.js';
import { decryptKeyedEnvelope } from '@kilocode/encryption';
import { readAwsResponse } from '@kilocode/worker-utils/aws-client';
import {
  awsEc2ByocConfigurationSchema,
  type AwsEc2ByocConfiguration,
} from '@kilocode/worker-utils/aws-ec2';
import { awsEc2ConfigurationEnvelope } from '@kilocode/worker-utils/aws-onboarding';
import { AWS_BYOC_ENVELOPE_KEY_ID } from '@kilocode/worker-utils/aws-byoc';
import { z } from 'zod';
import { byocOwnerKey, byocOwnerSchema, type ByocOwner, type ByocSource } from './owner.js';
import type { Env } from '../types.js';
import { readCloudAgentNextSecret, readCloudAgentNextStoreSecret } from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { logger } from '../logger.js';
import {
  WEB_BYOC_CREDENTIALS_READ,
  webInternalCredential,
  webSenderAuth,
} from '../web-internal-auth.js';

export { ByocAwsProviderError } from './aws-errors.js';
export { assumeAwsKiloRole } from './aws-account-access.js';

const connectionSchema = z
  .object({
    credentialId: z.uuid(),
    setupStatus: z.enum(['pending', 'building', 'ready', 'failed']),
    credentialsEncrypted: z.unknown(),
  })
  .and(byocOwnerSchema);

function lookupFailure(
  stage: 'configuration' | 'internal_auth' | 'request' | 'response' | 'contract',
  detail: { httpStatus?: number; credentialReason?: string } = {}
) {
  logger
    .withFields({ provider: 'aws-ec2', stage, ...detail })
    .warn('AWS BYOC connection lookup failed');
  // A failed token mint, a network error or a 5xx/429 from the backend leaves the connection
  // unknown, so the same create can succeed later. A missing base URL, a rejected request or an
  // off-contract body cannot be fixed by retrying and stays a permanent not-ready.
  const retryable =
    stage === 'internal_auth' ||
    stage === 'request' ||
    (stage === 'response' && ((detail.httpStatus ?? 0) >= 500 || detail.httpStatus === 429));
  return new ByocAwsProviderError('byoc_aws_not_ready', { retryable });
}

export async function fetchAwsByocConnection(
  env: Env,
  owner: ByocOwner,
  credentialId?: string,
  ctx?: SecretsExecutionContext
) {
  const base = env.KILOCODE_BACKEND_BASE_URL?.replace(/\/+$/, '');
  if (!base) throw lookupFailure('configuration');
  const query = new URLSearchParams({
    provider: 'aws-ec2',
    ...(owner.organizationId !== undefined
      ? { organizationId: owner.organizationId }
      : { userId: owner.userId }),
    ...(credentialId ? { credentialId } : {}),
  });
  const url = `${base}/api/internal/byoc/connections?${query.toString()}`;
  const credential = await webInternalCredential({
    auth: webSenderAuth(env, 'BYOC_LOOKUP_SENDER_AUTH'),
    sts: env.STS,
    stsIssuer: env.STS_ISSUER,
    production: env.ENVIRONMENT === 'production',
    url,
    token: WEB_BYOC_CREDENTIALS_READ,
    legacySecret: () => readCloudAgentNextStoreSecret(env, 'INTERNAL_API_SECRET', ctx),
    ctx,
  });
  if (credential.kind === 'unavailable') {
    throw lookupFailure('internal_auth', { credentialReason: credential.reason });
  }
  let response: Response;
  try {
    response = await fetch(url, {
      headers: credential.headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
      cache: 'no-store',
    });
  } catch {
    throw lookupFailure('request');
  }
  if (response.status === 404) throw new ByocAwsProviderError('byoc_credential_missing');
  if (!response.ok) throw lookupFailure('response', { httpStatus: response.status });
  let parsed: ReturnType<typeof connectionSchema.safeParse>;
  try {
    parsed = connectionSchema.safeParse(JSON.parse(await readAwsResponse(response)));
  } catch {
    throw lookupFailure('contract');
  }
  if (
    !parsed.success ||
    byocOwnerKey(parsed.data) !== byocOwnerKey(owner) ||
    (credentialId !== undefined && parsed.data.credentialId !== credentialId)
  )
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  return parsed.data;
}

export async function resolveAwsEc2ByocConfiguration(
  env: Env,
  source: ByocSource,
  ctx?: SecretsExecutionContext
): Promise<AwsEc2ByocConfiguration> {
  const connection = await fetchAwsByocConnection(env, source, source.credentialId, ctx);
  // A missing key stays optional here; the caller maps it to the same not-ready error.
  const privateKey = await readCloudAgentNextSecret(env, 'AGENT_ENV_VARS_PRIVATE_KEY', ctx).catch(
    () => undefined
  );
  if (connection.setupStatus !== 'ready' || !privateKey)
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  try {
    const purpose = awsEc2ConfigurationEnvelope(
      source.organizationId !== undefined
        ? { organizationId: source.organizationId }
        : { userId: source.userId },
      source.credentialId
    );
    const decoded = decryptKeyedEnvelope(
      JSON.stringify(connection.credentialsEncrypted),
      purpose.scheme,
      {
        active: { keyId: AWS_BYOC_ENVELOPE_KEY_ID, privateKeyPem: privateKey },
      },
      purpose.aad
    );
    return awsEc2ByocConfigurationSchema.parse(JSON.parse(decoded));
  } catch {
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  }
}
