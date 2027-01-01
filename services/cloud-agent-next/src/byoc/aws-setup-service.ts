import { AWS_SETUP_UNAVAILABLE_CODE } from '@kilocode/app-shared/cloud-agent-error';
import {
  assumeAwsRole,
  readAwsResponseBytes,
  AwsRequestError,
  type AwsCredentials,
  type AwsFetch,
} from '@kilocode/worker-utils/aws-client';
import { createAwsCloudformationClient } from '@kilocode/worker-utils/aws-cloudformation';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { assumeAwsKiloRole } from './aws-account-access.js';
import { AwsSetupError, isTransientAwsRequestError } from './aws-errors.js';
import { logger } from '../logger.js';
import type { CloudAgentNextSecretsEnv } from '../secrets.js';

type SetupFailureStage = 'kilo_role' | 'customer_role' | 'external_id_probe' | 'stack' | 'template';

/**
 * Internal cancellation for speculative setup work whose result is already discarded. It must not
 * be reported as a customer-visible AWS setup failure.
 */
export class AwsSetupDiscardedError extends Error {
  constructor() {
    super('AWS setup work was discarded');
    this.name = 'AwsSetupDiscardedError';
  }
}

function setupFailure(
  stage: SetupFailureStage,
  code: AwsSetupError['code'],
  error?: unknown
): AwsSetupError {
  const fields: Record<string, string | number> = {
    provider: 'aws',
    stage,
    code,
  };
  if (error instanceof Error) fields.errorName = error.name;
  if (error instanceof AwsRequestError) fields.status = error.status;
  logger.withFields(fields).warn('AWS setup failed');
  return new AwsSetupError(code, error === undefined ? undefined : { cause: error });
}

async function safeRead<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      signal.throwIfAborted();
      if (!isTransientAwsRequestError(error) || attempt >= 2) throw error;
      await new Promise(resolve => setTimeout(resolve, [100, 250][attempt]));
    }
  }
}
function checksum(bytes: Uint8Array): Promise<string> {
  return crypto.subtle
    .digest('SHA-256', bytes)
    .then(value =>
      Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, '0')).join('')
    );
}

/** One request-scoped service. AWS credentials and proxy shared identity never enter its public results. */
export function createAwsSetupService(
  env: CloudAgentNextSecretsEnv,
  input: { fetch?: AwsFetch; ctx?: SecretsExecutionContext } = {}
) {
  const fetcher = input.fetch ?? fetch;
  async function kilo(signal: AbortSignal) {
    try {
      return await safeRead(() => assumeAwsKiloRole(env, input.ctx, fetcher, signal), signal);
    } catch (error) {
      if (error instanceof AwsSetupDiscardedError) throw error;
      throw setupFailure('kilo_role', AWS_SETUP_UNAVAILABLE_CODE, error);
    }
  }
  async function customer(
    roleArn: string,
    externalId: string,
    signal: AbortSignal
  ): Promise<AwsCredentials> {
    const credentials = await kilo(signal);
    const role = (externalId?: string, roleSignal: AbortSignal = signal) =>
      assumeAwsRole({
        credentials,
        region: 'us-east-1',
        roleArn,
        externalId,
        fetch: fetcher,
        signal: roleSignal,
      });
    const bytes = crypto.getRandomValues(new Uint8Array(64));
    let wrongId = Array.from(bytes, value => (value % 16).toString(16))
      .join('')
      .repeat(2)
      .slice(0, externalId.length);
    if (wrongId === externalId) wrongId = (externalId[0] === 'a' ? 'b' : 'a') + externalId.slice(1);
    // The primary role assumption and both security probes are independent once the Kilo role
    // is available. Start them together, but keep the primary failure as the attributed error.
    const probeController = new AbortController();
    const probeSignal = AbortSignal.any([signal, probeController.signal]);
    const primary = safeRead(() => role(externalId), signal);
    const probes = Promise.allSettled([
      safeRead(() => role(undefined, probeSignal), probeSignal),
      safeRead(() => role(wrongId, probeSignal), probeSignal),
    ]);
    let granted: AwsCredentials;
    try {
      granted = await primary;
    } catch (error) {
      probeController.abort();
      if (error instanceof AwsSetupDiscardedError) throw error;
      // A timeout or AWS outage is not a trust-policy problem the customer can fix.
      if (signal.aborted || isTransientAwsRequestError(error))
        throw setupFailure('customer_role', AWS_SETUP_UNAVAILABLE_CODE, error);
      throw setupFailure('customer_role', 'byoc_aws_role_unavailable', error);
    }
    const probeResults = await probes;
    const rejected = probeResults.find(probe => probe.status === 'rejected');
    const reasonOf = (probe: PromiseSettledResult<AwsCredentials>): unknown =>
      probe.status === 'rejected' ? (probe.reason as unknown) : undefined;
    if (signal.reason instanceof AwsSetupDiscardedError) throw signal.reason;
    if (probeResults.some(probe => probe.status === 'fulfilled'))
      throw setupFailure('external_id_probe', 'byoc_aws_external_id_not_enforced');
    const transient = probeResults.find(
      probe => probe.status === 'rejected' && isTransientAwsRequestError(reasonOf(probe))
    );
    if (signal.aborted || transient) {
      const reason: unknown = transient
        ? reasonOf(transient)
        : signal.aborted
          ? (signal.reason as unknown)
          : rejected
            ? reasonOf(rejected)
            : undefined;
      throw setupFailure('external_id_probe', AWS_SETUP_UNAVAILABLE_CODE, reason);
    }
    const unexpected = probeResults.find(probe => {
      if (probe.status !== 'rejected') return false;
      const reason = reasonOf(probe);
      return !(reason instanceof AwsRequestError && reason.status === 403);
    });
    if (unexpected)
      throw setupFailure('external_id_probe', 'byoc_aws_role_unavailable', reasonOf(unexpected));
    signal.throwIfAborted();
    return granted;
  }
  async function stack(credentials: AwsCredentials, identity: string, signal: AbortSignal) {
    try {
      return await safeRead(
        () =>
          createAwsCloudformationClient({
            credentials,
            region: 'us-east-1',
            fetch: fetcher,
          }).describeStack(identity, signal),
        signal
      );
    } catch (error) {
      throw setupFailure('stack', 'byoc_aws_stack_unavailable', error);
    }
  }
  /**
   * CloudFormation reads the template with the customer's console session, so the release
   * template is public. Read it without credentials, as CloudFormation does, so a private or
   * changed object fails here and not in the customer's console.
   */
  async function publishedTemplate(
    template: { bucket: string; key: string; sha256: string },
    signal: AbortSignal
  ): Promise<string> {
    const url = `https://${template.bucket}.s3.us-east-1.amazonaws.com/${template.key}`;
    try {
      const response = await safeRead(async () => {
        const result = await fetcher(new Request(url, { signal }));
        if (result.ok) return result;
        await result.body?.cancel();
        throw new AwsRequestError(result.status, 'TemplateUnavailable');
      }, signal);
      const bytes = await readAwsResponseBytes(response, 1024 * 1024);
      if ((await checksum(bytes)) !== template.sha256)
        throw new Error('Template checksum mismatch');
      return url;
    } catch (error) {
      throw setupFailure('template', AWS_SETUP_UNAVAILABLE_CODE, error);
    }
  }
  return { customer, stack, publishedTemplate };
}
