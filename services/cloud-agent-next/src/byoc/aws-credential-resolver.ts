import { ByocAwsProviderError } from './aws-errors.js';
import { decryptKeyedEnvelope, GcpKmsTransientError } from '@kilocode/encryption';
import { AwsRequestError, readAwsResponse } from '@kilocode/worker-utils/aws-client';
import {
  awsEc2ByocConfigurationSchema,
  type AwsEc2ByocConfiguration,
} from '@kilocode/worker-utils/aws-ec2';
import {
  awsEc2ConfigurationEnvelope,
  withAwsSetupOwner,
} from '@kilocode/worker-utils/aws-onboarding';
import { AWS_BYOC_ENVELOPE_KEY_ID } from '@kilocode/worker-utils/aws-byoc';
import { ByocSetupStatusSchema } from '@kilocode/db/schema-types';
import { z } from 'zod';
import { byocOwnerKey, type ByocOwner, type ByocSource } from './owner.js';
import type { Env } from '../types.js';
import { stsBrokerProof, readCloudAgentNextStoreSecret } from '../secrets.js';
import { SecretUnavailableError, type SecretsExecutionContext } from '@kilocode/secrets-client';
import { logger } from '../logger.js';
import { STS_WEB_BYOC_CREDENTIALS_READ } from '@kilocode/sts-contracts';
import { webInternalCredential } from '../web-internal-auth.js';
import { cloudAgentEnvelopeKeys, openByocEnvelope } from '../kms-envelope.js';

export { ByocAwsProviderError } from './aws-errors.js';
export { assumeAwsKiloRole } from './aws-account-access.js';

const connectionSchema = withAwsSetupOwner({
  credentialId: z.uuid(),
  setupStatus: ByocSetupStatusSchema,
  credentialsEncrypted: z.unknown(),
});

type AwsByocConnection = z.infer<typeof connectionSchema>;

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
    sts: env.STS,
    brokerProof: () => stsBrokerProof(env),
    production: env.ENVIRONMENT === 'production',
    url,
    token: STS_WEB_BYOC_CREDENTIALS_READ,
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
  if (response.status === 404) {
    void response.body?.cancel().catch(() => undefined);
    throw new ByocAwsProviderError('byoc_credential_missing');
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw lookupFailure('response', { httpStatus: response.status });
  }
  let connection: z.infer<typeof connectionSchema>;
  try {
    const parsed = connectionSchema.safeParse(JSON.parse(await readAwsResponse(response)));
    if (!parsed.success) throw new ByocAwsProviderError('byoc_aws_not_ready');
    connection = parsed.data;
  } catch (error) {
    if (error instanceof ByocAwsProviderError) throw error;
    // A body that stops mid-stream after the headers leaves the connection unknown, so the same
    // lookup can succeed later. A malformed or oversized body is a contract failure no retry fixes.
    if (error instanceof AwsRequestError && error.code === 'ResponseReadError')
      throw lookupFailure('request');
    throw lookupFailure('contract');
  }
  if (
    byocOwnerKey(connection) !== byocOwnerKey(owner) ||
    (credentialId !== undefined && connection.credentialId !== credentialId)
  )
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  return connection;
}

export async function decryptAwsEc2ByocConfiguration(
  env: Env,
  source: ByocSource,
  connection: AwsByocConnection
): Promise<AwsEc2ByocConfiguration> {
  if (
    connection.setupStatus !== 'ready' ||
    byocOwnerKey(connection) !== byocOwnerKey(source) ||
    connection.credentialId !== source.credentialId
  )
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  const purpose = awsEc2ConfigurationEnvelope(
    source.organizationId !== undefined
      ? { organizationId: source.organizationId }
      : { userId: source.userId },
    source.credentialId
  );
  let decoded: string;
  try {
    decoded = await openByocEnvelope(
      connection.credentialsEncrypted,
      cloudAgentEnvelopeKeys(env, 'byoc-credentials'),
      purpose.aad,
      (value, privateKeyPem) =>
        decryptKeyedEnvelope(
          JSON.stringify(value),
          purpose.scheme,
          { active: { keyId: AWS_BYOC_ENVELOPE_KEY_ID, privateKeyPem } },
          purpose.aad
        )
    );
  } catch (error) {
    if (error instanceof SecretUnavailableError && error.retryable) throw error;
    if (error instanceof GcpKmsTransientError) {
      throw new ByocAwsProviderError('byoc_aws_not_ready', { retryable: true });
    }
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  }
  try {
    return awsEc2ByocConfigurationSchema.parse(JSON.parse(decoded));
  } catch {
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  }
}

export async function resolveAwsEc2ByocConfiguration(
  env: Env,
  source: ByocSource,
  ctx?: SecretsExecutionContext
): Promise<AwsEc2ByocConfiguration> {
  const connection = await fetchAwsByocConnection(env, source, source.credentialId, ctx);
  return decryptAwsEc2ByocConfiguration(env, source, connection);
}
