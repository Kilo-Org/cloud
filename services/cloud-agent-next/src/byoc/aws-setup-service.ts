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
import { errorDetails } from '../telemetry/error-diagnostics.js';

export const AWS_SETUP_FAILED_LOG_TAG = 'cloud_agent_byoc_aws_setup_failed';

type AwsSetupFailureStage =
  | 'kilo_role'
  | 'customer_role'
  | 'customer_role_probe'
  | 'stack'
  | 'published_template';

const AWS_ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/;

function setupFailureCause(error: unknown): {
  errorName: string;
  httpStatus?: number;
  awsCode?: string;
} {
  const { errorName } = errorDetails(error);
  if (!(error instanceof AwsRequestError)) return { errorName };
  return {
    errorName,
    ...(Number.isInteger(error.status) && error.status >= 0 && error.status <= 599
      ? { httpStatus: error.status }
      : {}),
    ...(AWS_ERROR_CODE.test(error.code) ? { awsCode: error.code } : {}),
  };
}

function reportSetupFailure(
  stage: AwsSetupFailureStage,
  code: AwsSetupError['code'],
  error?: unknown
): void {
  logger
    .withFields({
      logTag: AWS_SETUP_FAILED_LOG_TAG,
      stage,
      code,
      ...(error === undefined ? { errorName: 'AwsSetupError' } : setupFailureCause(error)),
    })
    .warn('AWS BYOC setup failed');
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
      reportSetupFailure('kilo_role', 'byoc_aws_setup_unavailable', error);
      throw new AwsSetupError('byoc_aws_setup_unavailable');
    }
  }
  async function customer(
    roleArn: string,
    externalId: string,
    signal: AbortSignal
  ): Promise<AwsCredentials> {
    const credentials = await kilo(signal);
    const role = (externalId?: string) =>
      assumeAwsRole({
        credentials,
        region: 'us-east-1',
        roleArn,
        externalId,
        fetch: fetcher,
        signal,
      });
    let granted: AwsCredentials;
    try {
      granted = await safeRead(() => role(externalId), signal);
    } catch (error) {
      // A timeout or AWS outage is not a trust-policy problem the customer can fix.
      const code =
        signal.aborted || isTransientAwsRequestError(error)
          ? 'byoc_aws_setup_unavailable'
          : 'byoc_aws_role_unavailable';
      reportSetupFailure('customer_role', code, error);
      throw new AwsSetupError(code);
    }
    const bytes = crypto.getRandomValues(new Uint8Array(64));
    let wrongId = Array.from(bytes, value => (value % 16).toString(16))
      .join('')
      .repeat(2)
      .slice(0, externalId.length);
    if (wrongId === externalId) wrongId = (externalId[0] === 'a' ? 'b' : 'a') + externalId.slice(1);
    const probes = await Promise.allSettled([
      safeRead(() => role(), signal),
      safeRead(() => role(wrongId), signal),
    ]);
    const rejected = probes.filter(
      (probe): probe is PromiseRejectedResult => probe.status === 'rejected'
    );
    if (probes.some(probe => probe.status === 'fulfilled')) {
      reportSetupFailure('customer_role_probe', 'byoc_aws_external_id_not_enforced');
      throw new AwsSetupError('byoc_aws_external_id_not_enforced');
    }
    const transient = rejected.find(probe => isTransientAwsRequestError(probe.reason));
    if (signal.aborted || transient !== undefined) {
      reportSetupFailure(
        'customer_role_probe',
        'byoc_aws_setup_unavailable',
        transient?.reason ?? rejected[0]?.reason
      );
      throw new AwsSetupError('byoc_aws_setup_unavailable');
    }
    const unexpected = rejected.find(
      probe => !(probe.reason instanceof AwsRequestError && probe.reason.status === 403)
    );
    if (unexpected !== undefined) {
      reportSetupFailure('customer_role_probe', 'byoc_aws_role_unavailable', unexpected.reason);
      throw new AwsSetupError('byoc_aws_role_unavailable');
    }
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
      reportSetupFailure('stack', 'byoc_aws_stack_unavailable', error);
      throw new AwsSetupError('byoc_aws_stack_unavailable');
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
      reportSetupFailure('published_template', 'byoc_aws_setup_unavailable', error);
      throw new AwsSetupError('byoc_aws_setup_unavailable');
    }
  }
  return { customer, stack, publishedTemplate };
}
