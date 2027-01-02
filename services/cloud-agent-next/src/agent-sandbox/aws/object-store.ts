import {
  createAwsClient,
  AwsRequestError,
  type AwsCredentials,
  type AwsFetch,
} from '@kilocode/worker-utils/aws-client';
import {
  AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES,
  awsS3BucketNameRegex,
  parseAwsEc2HostObjectKey,
} from '@kilocode/worker-utils/aws-ec2';

export type AwsEc2ObjectStore = {
  putLaunch(key: string, body: string): Promise<void>;
  deleteLaunch(key: string): Promise<void>;
  launchExists(key: string): Promise<boolean>;
  cleanStopExists(key: string): Promise<boolean>;
  deleteCleanStop(key: string): Promise<void>;
};

/** Only the exact instance launch document and clean stop marker are accessible. */
export function createAwsObjectStore(input: {
  credentials: AwsCredentials;
  region: string;
  bucket: string;
  fetch?: AwsFetch;
}): AwsEc2ObjectStore {
  if (!awsS3BucketNameRegex.test(input.bucket)) throw new Error('Invalid AWS artifact bucket');
  const client = createAwsClient({ ...input, service: 's3' });
  function instanceTarget(key: string, prefix: 'launch' | 'stopped'): URL {
    const parsed = parseAwsEc2HostObjectKey(key);
    if (!parsed || parsed.kind !== prefix || parsed.region !== input.region)
      throw new Error('Invalid AWS EC2 object key');
    return new URL(`https://${input.bucket}.s3.${input.region}.amazonaws.com/${key}`);
  }
  async function exists(key: string, prefix: 'launch' | 'stopped'): Promise<boolean> {
    const url = instanceTarget(key, prefix);
    try {
      const response = await client.request(url, { method: 'HEAD' });
      await response.body?.cancel();
      return true;
    } catch (error) {
      if (error instanceof AwsRequestError && error.status === 404) return false;
      throw error;
    }
  }
  async function remove(key: string, prefix: 'launch' | 'stopped'): Promise<void> {
    const url = instanceTarget(key, prefix);
    const response = await client.request(url, { method: 'DELETE' });
    await response.body?.cancel().catch(() => undefined);
  }
  return {
    launchExists: key => exists(key, 'launch'),
    cleanStopExists: key => exists(key, 'stopped'),
    deleteCleanStop: key => remove(key, 'stopped'),
    async putLaunch(key, body) {
      if (new TextEncoder().encode(body).byteLength > AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES)
        throw new Error('AWS launch document exceeds the size limit');
      const response = await client.request(instanceTarget(key, 'launch'), {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'if-none-match': '*' },
        body,
      });
      await response.body?.cancel().catch(() => undefined);
    },
    deleteLaunch: key => remove(key, 'launch'),
  };
}
