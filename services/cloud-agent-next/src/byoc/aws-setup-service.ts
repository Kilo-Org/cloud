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
import type { CloudAgentNextSecretsEnv } from '../secrets.js';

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
function templateParameterNames(bytes: Uint8Array): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('Template JSON is invalid');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('Template JSON is invalid');
  const parameters = (parsed as { Parameters?: unknown }).Parameters;
  if (parameters === undefined) return [];
  if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters))
    throw new Error('Template parameters are invalid');
  return Object.keys(parameters);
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
    } catch {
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
      if (signal.aborted || isTransientAwsRequestError(error))
        throw new AwsSetupError('byoc_aws_setup_unavailable');
      throw new AwsSetupError('byoc_aws_role_unavailable');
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
    if (probes.some(probe => probe.status === 'fulfilled'))
      throw new AwsSetupError('byoc_aws_external_id_not_enforced');
    if (
      signal.aborted ||
      probes.some(probe => probe.status === 'rejected' && isTransientAwsRequestError(probe.reason))
    )
      throw new AwsSetupError('byoc_aws_setup_unavailable');
    if (
      probes.some(
        probe =>
          probe.status === 'rejected' &&
          !(probe.reason instanceof AwsRequestError && probe.reason.status === 403)
      )
    )
      throw new AwsSetupError('byoc_aws_role_unavailable');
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
    } catch {
      throw new AwsSetupError('byoc_aws_stack_unavailable');
    }
  }
  /**
   * CloudFormation reads the template with the customer's console session, so the release
   * template is public. Read it without credentials, as CloudFormation does, so a private or
   * changed object fails here and not in the customer's console.
   */
  async function publishedTemplateInfo(
    template: { bucket: string; key: string; sha256: string },
    signal: AbortSignal
  ): Promise<{ url: string; parameters: readonly string[] }> {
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
      return { url, parameters: templateParameterNames(bytes) };
    } catch {
      throw new AwsSetupError('byoc_aws_setup_unavailable');
    }
  }
  async function publishedTemplate(
    template: { bucket: string; key: string; sha256: string },
    signal: AbortSignal
  ): Promise<string> {
    return (await publishedTemplateInfo(template, signal)).url;
  }
  return { customer, stack, publishedTemplate, publishedTemplateInfo };
}
