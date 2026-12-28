import { AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES } from '@kilocode/worker-utils/aws-ec2';
import { CONTROL_WRAPPER_LOG_PATH } from './container-paths.js';
import { ProviderCreationError, type ProviderStartup } from './provider.js';

export function renderAwsLaunchDocument(input: {
  startup: ProviderStartup;
  providerRef: string;
  deadlineAt: number;
}): string {
  if (input.startup.command.argv.length === 0 || input.startup.command.argv.length > 64)
    throw new ProviderCreationError('invalid_configuration');
  const document = JSON.stringify({
    format: 1,
    deadlineAt: input.deadlineAt,
    argv: input.startup.command.argv,
    env: {
      ...input.startup.env,
      PROVIDER_INSTANCE_ID: input.providerRef,
      WRAPPER_LOG_PATH: CONTROL_WRAPPER_LOG_PATH,
    },
  });
  if (new TextEncoder().encode(document).byteLength > AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES)
    throw new ProviderCreationError('invalid_configuration');
  return document;
}
