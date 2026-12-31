import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type {
  admitPendingUploads as AdmitPendingUploads,
  releasePendingUploads as ReleasePendingUploads,
} from '@/lib/r2/cloud-agent-pending-uploads';
import type { generateCloudAgentAttachmentUploadUrls as GenerateCloudAgentAttachmentUploadUrls } from './cloud-agent-attachments';

jest.mock('@kilocode/web-shared/lib/r2/client', () => ({
  getR2Client: async () => ({}),
  r2CloudAgentAttachmentsBucketName: 'attachment-bucket',
}));

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}));

jest.mock('@aws-sdk/client-s3', () => ({
  PutObjectCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ input, name: 'PutObjectCommand' })),
  GetObjectCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ input, name: 'GetObjectCommand' })),
}));

jest.mock('@/lib/r2/cloud-agent-pending-uploads', () => ({
  admitPendingUpload: jest.fn(),
  admitPendingUploads: jest.fn(),
  releasePendingUploads: jest.fn(),
}));

let mockGetSignedUrl: jest.Mock<
  (client: unknown, command: unknown, options: unknown) => Promise<string>
>;
let mockAdmitPendingUploads: jest.Mock<typeof AdmitPendingUploads>;
let mockReleasePendingUploads: jest.Mock<typeof ReleasePendingUploads>;
let generateCloudAgentAttachmentUploadUrls: typeof GenerateCloudAgentAttachmentUploadUrls;

const MESSAGE_UUID = '00000000-0000-4000-8000-000000000001';

describe('generateCloudAgentAttachmentUploadUrls', () => {
  beforeAll(async () => {
    const signer = await import('@aws-sdk/s3-request-presigner');
    const pendingUploads = await import('@/lib/r2/cloud-agent-pending-uploads');
    const attachments = await import('./cloud-agent-attachments');
    mockGetSignedUrl = signer.getSignedUrl as unknown as jest.Mock<
      (client: unknown, command: unknown, options: unknown) => Promise<string>
    >;
    mockAdmitPendingUploads = pendingUploads.admitPendingUploads as unknown as jest.Mock<
      typeof AdmitPendingUploads
    >;
    mockReleasePendingUploads = pendingUploads.releasePendingUploads as unknown as jest.Mock<
      typeof ReleasePendingUploads
    >;
    generateCloudAgentAttachmentUploadUrls = attachments.generateCloudAgentAttachmentUploadUrls;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSignedUrl.mockResolvedValue('https://example.test/signed');
    mockReleasePendingUploads.mockResolvedValue(undefined);
  });

  it('keeps sibling presigns when one signing call fails and releases the failed key', async () => {
    mockAdmitPendingUploads.mockResolvedValue([
      { admitted: true, objectKey: 'user-1/cloud-agent/m/key-1.pdf' },
      { admitted: true, objectKey: 'user-1/cloud-agent/m/key-2.pdf' },
    ]);
    mockGetSignedUrl
      .mockResolvedValueOnce('https://example.test/signed-1')
      .mockRejectedValueOnce(new Error('signer unavailable'));

    const results = await generateCloudAgentAttachmentUploadUrls([
      {
        userId: 'user-1',
        messageUuid: MESSAGE_UUID,
        attachmentId: '11111111-1111-4111-8111-111111111111',
        contentType: 'application/pdf',
        contentLength: 42,
        extension: 'pdf',
      },
      {
        userId: 'user-1',
        messageUuid: MESSAGE_UUID,
        attachmentId: '22222222-2222-4222-8222-222222222222',
        contentType: 'application/pdf',
        contentLength: 42,
        extension: 'pdf',
      },
    ]);

    expect(results[0]).toMatchObject({
      ok: true,
      key: 'user-1/cloud-agent/m/key-1.pdf',
      signedUrl: 'https://example.test/signed-1',
    });
    expect(results[1]).toEqual({
      ok: false,
      error: { code: 'INTERNAL_SERVER_ERROR', message: 'Failed to sign attachment upload URL' },
    });
    expect(mockReleasePendingUploads).toHaveBeenCalledTimes(1);
    expect(mockReleasePendingUploads).toHaveBeenCalledWith('user-1', [
      'user-1/cloud-agent/m/key-2.pdf',
    ]);
  });

  it('still returns a per-item refusal when best-effort release fails', async () => {
    mockAdmitPendingUploads.mockResolvedValue([
      { admitted: true, objectKey: 'user-1/cloud-agent/m/key-1.pdf' },
    ]);
    mockGetSignedUrl.mockRejectedValue(new Error('signer unavailable'));
    mockReleasePendingUploads.mockRejectedValue(new Error('release failed'));

    const results = await generateCloudAgentAttachmentUploadUrls([
      {
        userId: 'user-1',
        messageUuid: MESSAGE_UUID,
        attachmentId: '11111111-1111-4111-8111-111111111111',
        contentType: 'application/pdf',
        contentLength: 42,
        extension: 'pdf',
      },
    ]);

    expect(results).toEqual([
      {
        ok: false,
        error: { code: 'INTERNAL_SERVER_ERROR', message: 'Failed to sign attachment upload URL' },
      },
    ]);
  });
});
