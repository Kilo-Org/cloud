// The global `jest` (not the `@jest/globals` import) is what this transform hoists `jest.mock` for.
import type { S3Client } from '@aws-sdk/client-s3';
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

describe('deleteApiRequestLogBlobs', () => {
  it('stops before resolving credentials when the handler signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('handler deadline exceeded'));

    await expect(
      deleteApiRequestLogBlobs(['2026/01/02/log.json'], { signal: controller.signal })
    ).rejects.toThrow('handler deadline exceeded');
    expect(mockSignedWith).toEqual([]);
  });
});
