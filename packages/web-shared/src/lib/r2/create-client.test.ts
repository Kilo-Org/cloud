import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  CapturedR2Request,
  captureSignedR2Requests,
} from '@kilocode/web-shared/tests/helpers/r2-signed-requests.helper';
import { createR2Client, type R2Credentials } from './create-client';
import { createR2ClientReader } from './create-client-reader';

const put = () => new PutObjectCommand({ Bucket: 'test-bucket', Key: 'test-key', Body: '{}' });

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env, R2_ACCOUNT_ID: 'test-account' });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('createR2Client', () => {
  it('signs each request with the pair the reader holds now, not the first one it read', async () => {
    let current: R2Credentials = { accessKeyId: 'FIRSTKEYID', secretAccessKey: 'first-secret' };
    const read = jest.fn(async () => current);
    const getClient = createR2ClientReader(read);
    const first = await getClient();
    const firstSignatures = captureSignedR2Requests(first);
    current = { accessKeyId: 'ROTATEDKEYID', secretAccessKey: 'rotated-secret' };
    const rotated = await getClient();
    const rotatedSignatures = captureSignedR2Requests(rotated);
    const unchanged = await getClient();

    expect(rotated).not.toBe(first);
    expect(unchanged).toBe(rotated);
    await expect(first.send(put())).rejects.toBeInstanceOf(CapturedR2Request);
    await expect(rotated.send(put())).rejects.toBeInstanceOf(CapturedR2Request);
    await expect(unchanged.send(put())).rejects.toBeInstanceOf(CapturedR2Request);

    expect([...firstSignatures, ...rotatedSignatures]).toEqual([
      'FIRSTKEYID',
      'ROTATEDKEYID',
      'ROTATEDKEYID',
    ]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('fails a request whose read fails and reads again for the next one', async () => {
    const read = jest
      .fn<() => Promise<R2Credentials>>()
      .mockRejectedValueOnce(new Error('STS unavailable'))
      .mockResolvedValue({ accessKeyId: 'RECOVEREDKEYID', secretAccessKey: 'recovered-secret' });
    const getClient = createR2ClientReader(read);

    await expect(getClient()).rejects.toThrow('STS unavailable');
    const client = await getClient();
    const signedWith = captureSignedR2Requests(client);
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
