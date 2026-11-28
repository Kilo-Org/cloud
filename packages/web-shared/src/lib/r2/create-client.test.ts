import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  CapturedR2Request,
  captureSignedR2Requests,
} from '@kilocode/web-shared/tests/helpers/r2-signed-requests.helper';
import { createR2Client } from './create-client';

type R2Credentials = { accessKeyId: string; secretAccessKey: string };

const put = () => new PutObjectCommand({ Bucket: 'test-bucket', Key: 'test-key', Body: '{}' });

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env, R2_ACCOUNT_ID: 'test-account' });
});

afterEach(() => {
  jest.restoreAllMocks();
});

// These run the real SDK client, which keeps a credential pair without an expiry forever.
describe('createR2Client', () => {
  it('signs each request with the pair the reader holds now, not the first one it read', async () => {
    let current: R2Credentials = { accessKeyId: 'FIRSTKEYID', secretAccessKey: 'first-secret' };
    const read = jest.fn(async () => current);
    const client = createR2Client(read);
    const signedWith = captureSignedR2Requests(client);

    await expect(client.send(put())).rejects.toBeInstanceOf(CapturedR2Request);
    current = { accessKeyId: 'ROTATEDKEYID', secretAccessKey: 'rotated-secret' };
    await expect(client.send(put())).rejects.toBeInstanceOf(CapturedR2Request);
    await expect(client.send(put())).rejects.toBeInstanceOf(CapturedR2Request);

    expect(signedWith).toEqual(['FIRSTKEYID', 'ROTATEDKEYID', 'ROTATEDKEYID']);
    // One read per signed request: no extra read on the first one.
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('fails a request whose read fails and reads again for the next one', async () => {
    const read = jest
      .fn<() => Promise<R2Credentials>>()
      .mockRejectedValueOnce(new Error('STS unavailable'))
      .mockResolvedValue({ accessKeyId: 'RECOVEREDKEYID', secretAccessKey: 'recovered-secret' });
    const client = createR2Client(read);
    const signedWith = captureSignedR2Requests(client);

    await expect(client.send(put())).rejects.toThrow('STS unavailable');
    await expect(client.send(put())).rejects.toBeInstanceOf(CapturedR2Request);

    expect(signedWith).toEqual(['RECOVEREDKEYID']);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('signs every request with a fixed pair', async () => {
    const client = createR2Client({ accessKeyId: 'FIXEDKEYID', secretAccessKey: 'fixed-secret' });
    const signedWith = captureSignedR2Requests(client);

    await expect(client.send(put())).rejects.toBeInstanceOf(CapturedR2Request);
    await expect(client.send(put())).rejects.toBeInstanceOf(CapturedR2Request);

    expect(signedWith).toEqual(['FIXEDKEYID', 'FIXEDKEYID']);
  });
});
