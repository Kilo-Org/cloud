import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createR2ClientReader } from '@kilocode/web-shared/lib/r2/create-client-reader';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

// R2 configuration from environment variables. None of these is a secret; the access keys are
// read for each request.
const R2_ACCOUNT_ID = getEnvVariable('R2_ACCOUNT_ID');
const R2_CLI_SESSIONS_BUCKET_NAME = getEnvVariable('R2_CLI_SESSIONS_BUCKET_NAME');
const CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME = getEnvVariable(
  'CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME'
);

if (!R2_ACCOUNT_ID) {
  throw new Error('R2_ACCOUNT_ID environment variable is required');
}

if (!R2_CLI_SESSIONS_BUCKET_NAME) {
  throw new Error('R2_CLI_SESSIONS_BUCKET_NAME environment variable is required');
}

async function sharedR2Credentials() {
  const [accessKeyId, secretAccessKey] = await Promise.all([
    readServerSecret('R2_ACCESS_KEY_ID'),
    readServerSecret('R2_SECRET_ACCESS_KEY'),
  ]);
  if (!accessKeyId) {
    throw new Error('R2_ACCESS_KEY_ID is required');
  }
  if (!secretAccessKey) {
    throw new Error('R2_SECRET_ACCESS_KEY is required');
  }
  return { accessKeyId, secretAccessKey };
}

export const getR2Client = createR2ClientReader(sharedR2Credentials);

export const r2CliSessionsBucketName = R2_CLI_SESSIONS_BUCKET_NAME;
export const r2CloudAgentAttachmentsBucketName = CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME;
