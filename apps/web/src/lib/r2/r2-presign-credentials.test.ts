import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { R2Credentials } from '@kilocode/web-shared/lib/r2/create-client';
import { createR2ClientReader } from '@kilocode/web-shared/lib/r2/create-client-reader';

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

it('presigns each URL with the pair the reader holds now, not the first one it read', async () => {
  jest.replaceProperty(process, 'env', { ...process.env, R2_ACCOUNT_ID: 'test-account' });
  let current: R2Credentials = { accessKeyId: 'FIRSTKEYID', secretAccessKey: 'first-secret' };
  const read = jest.fn(async () => current);
  const getClient = createR2ClientReader(read);

  const first = await presignedKeyId(await getClient());
  current = { accessKeyId: 'ROTATEDKEYID', secretAccessKey: 'rotated-secret' };
  const second = await presignedKeyId(await getClient());

  expect([first, second]).toEqual(['FIRSTKEYID', 'ROTATEDKEYID']);
  expect(read).toHaveBeenCalledTimes(2);
});
