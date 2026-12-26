// The global `jest` (not the `@jest/globals` import) is what this transform hoists `jest.mock` for.
import { S3Client } from '@aws-sdk/client-s3';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import type * as CreateClientModule from '@kilocode/web-shared/lib/r2/create-client';
import type * as SignedRequestsHelper from '@kilocode/web-shared/tests/helpers/r2-signed-requests.helper';
import { deleteApiRequestLogBlobs, uploadApiRequestLogBlob } from './api-request-log';

// The real client from the real `createR2Client`, with each signed request captured before it is
// sent, so the test sees what the SDK itself does with the credential reader.
const mockSignedWith: string[][] = [];
jest.mock('@kilocode/web-shared/lib/r2/create-client', () => {
  const actual = jest.requireActual<typeof CreateClientModule>(
    '@kilocode/web-shared/lib/r2/create-client'
  );
  const helper = jest.requireActual<typeof SignedRequestsHelper>(
    '@kilocode/web-shared/tests/helpers/r2-signed-requests.helper'
  );
  return {
    createR2Client: (...args: Parameters<typeof actual.createR2Client>): S3Client => {
      const client = actual.createR2Client(...args);
      mockSignedWith.push(helper.captureSignedR2Requests(client));
      return client;
    },
  };
});

const blob = { request: { model: 'test-model' }, response: null, error: null };

beforeEach(() => {
  mockSignedWith.length = 0;
  jest.replaceProperty(process, 'env', {
    ...process.env,
    R2_ACCOUNT_ID: 'test-account',
    R2_API_REQUEST_LOG_ACCESS_KEY_ID: 'FIRSTLOGKEYID',
    R2_API_REQUEST_LOG_BUCKET_NAME: 'test-request-log',
    R2_API_REQUEST_LOG_SECRET_ACCESS_KEY: 'env-secret',
  });
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  jest.restoreAllMocks();
});

describe('deleteApiRequestLogBlobs', () => {
  it('forwards the caller abort signal to the S3 delete request', async () => {
    const send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
    const controller = new AbortController();
    const key = '2026/01/01/log.json';

    await deleteApiRequestLogBlobs([key], { signal: controller.signal });

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]?.[0] as unknown as {
      constructor: { name: string };
      input: unknown;
    };
    expect(command.constructor.name).toBe('DeleteObjectsCommand');
    expect(command.input).toEqual({
      Bucket: 'test-request-log',
      Delete: { Objects: [{ Key: key }], Quiet: true },
    });
    expect(send.mock.calls[0]?.[1]).toEqual({ abortSignal: controller.signal });
  });
});

describe('uploadApiRequestLogBlob', () => {
  it('signs each upload with the credentials read for that request', async () => {
    let accessKeyId = 'FIRSTLOGKEYID';
    installServerSecretRead(async name =>
      name === 'R2_API_REQUEST_LOG_ACCESS_KEY_ID' ? accessKeyId : 'sts-secret'
    );

    expect(await uploadApiRequestLogBlob('first.json', blob)).toMatchObject({
      errorType: 'CapturedR2Request',
    });
    accessKeyId = 'ROTATEDLOGKEYID';
    expect(await uploadApiRequestLogBlob('second.json', blob)).toMatchObject({
      errorType: 'CapturedR2Request',
    });

    expect(await uploadApiRequestLogBlob('third.json', blob)).toMatchObject({
      errorType: 'CapturedR2Request',
    });
    expect(mockSignedWith).toEqual([['FIRSTLOGKEYID'], ['ROTATEDLOGKEYID', 'ROTATEDLOGKEYID']]);
  });
});
