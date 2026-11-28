import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createR2Client } from '@kilocode/web-shared/lib/r2/create-client';

type R2Credentials = { accessKeyId: string; secretAccessKey: string };

async function presignedKeyId(client: S3Client): Promise<string> {
  const url = new URL(
    await getSignedUrl(client, new GetObjectCommand({ Bucket: 'test-bucket', Key: 'test-key' }), {
      expiresIn: 300,
    })
  );
  return url.searchParams.get('X-Amz-Credential')?.split('/')[0] ?? '';
}

afterEach(() => {
  jest.restoreAllMocks();
});

// The real SDK presigner, which reads credentials through the client's memoized provider.
it('presigns each URL with the pair the reader holds now, not the first one it read', async () => {
  jest.replaceProperty(process, 'env', { ...process.env, R2_ACCOUNT_ID: 'test-account' });
  let current: R2Credentials = { accessKeyId: 'FIRSTKEYID', secretAccessKey: 'first-secret' };
  const client = createR2Client(async () => current);

  const first = await presignedKeyId(client);
  current = { accessKeyId: 'ROTATEDKEYID', secretAccessKey: 'rotated-secret' };
  const second = await presignedKeyId(client);

  expect([first, second]).toEqual(['FIRSTKEYID', 'ROTATEDKEYID']);
});
