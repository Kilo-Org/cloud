import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createR2ClientReader } from '@kilocode/web-shared/lib/r2/create-client-reader';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

// R2 configuration from environment variables. The account and bucket names are configuration;
// both the access key id and the secret access key are read for each request, so a rotated pair
// takes effect without a redeploy.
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
  const accessKeyId = await readServerSecret('R2_ACCESS_KEY_ID');
  if (!accessKeyId) {
    throw new Error('R2_ACCESS_KEY_ID environment variable is required');
  }
  const secretAccessKey = await readServerSecret('R2_SECRET_ACCESS_KEY');
  if (!secretAccessKey) {
    throw new Error('R2_SECRET_ACCESS_KEY environment variable is required');
  }
  return { accessKeyId, secretAccessKey };
}

/** R2 client using the shared `R2_ACCESS_KEY_ID` credentials, resolved per request. */
export const getR2Client = createR2ClientReader(sharedR2Credentials);

export const r2CliSessionsBucketName = R2_CLI_SESSIONS_BUCKET_NAME;
export const r2CloudAgentAttachmentsBucketName = CLOUD_AGENT_R2_ATTACHMENTS_BUCKET_NAME;
