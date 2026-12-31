// @jest-needs-db
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type * as CloudAgentPendingUploads from '@/lib/r2/cloud-agent-pending-uploads';
import type {
  generateCloudAgentAttachmentDownloadUrl as GenerateCloudAgentAttachmentDownloadUrl,
  generateCloudAgentAttachmentUploadUrls as GenerateCloudAgentAttachmentUploadUrls,
  generateCloudAgentAttachmentUploadUrl as GenerateCloudAgentAttachmentUploadUrl,
} from './cloud-agent-attachments';

jest.mock('@kilocode/web-shared/lib/r2/client', () => ({
  getR2Client: jest.fn(async () => ({})),
  r2CloudAgentAttachmentsBucketName: 'attachment-bucket',
}));

jest.mock('@/lib/r2/cloud-agent-pending-uploads', () => {
  const actual = jest.requireActual<typeof CloudAgentPendingUploads>(
    '@/lib/r2/cloud-agent-pending-uploads'
  );
  return {
    ...actual,
    admitPendingUploads: jest.fn(actual.admitPendingUploads),
  };
});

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

const MESSAGE_UUID = '12345678-1234-4234-9234-123456789abc';
const ATTACHMENT_ID = '87654321-4321-4321-8321-cba987654321';

let mockGetSignedUrl: jest.Mock<
  (client: unknown, command: unknown, options: unknown) => Promise<string>
>;
let generateCloudAgentAttachmentDownloadUrl: typeof GenerateCloudAgentAttachmentDownloadUrl;
let generateCloudAgentAttachmentUploadUrl: typeof GenerateCloudAgentAttachmentUploadUrl;
let generateCloudAgentAttachmentUploadUrls: typeof GenerateCloudAgentAttachmentUploadUrls;
let mockAdmitPendingUploads: jest.Mock<typeof CloudAgentPendingUploads.admitPendingUploads>;
let mockGetR2Client: jest.Mock;

describe('cloud-agent attachment upload URL signing', () => {
  beforeAll(async () => {
    const signer = await import('@aws-sdk/s3-request-presigner');
    const attachments = await import('./cloud-agent-attachments');
    const pendingUploads = await import('@/lib/r2/cloud-agent-pending-uploads');
    const r2Client = await import('@kilocode/web-shared/lib/r2/client');
    mockGetSignedUrl = signer.getSignedUrl as unknown as jest.Mock<
      (client: unknown, command: unknown, options: unknown) => Promise<string>
    >;
    mockAdmitPendingUploads = pendingUploads.admitPendingUploads as unknown as jest.Mock<
      typeof CloudAgentPendingUploads.admitPendingUploads
    >;
    mockGetR2Client = r2Client.getR2Client as unknown as jest.Mock;
    generateCloudAgentAttachmentDownloadUrl = attachments.generateCloudAgentAttachmentDownloadUrl;
    generateCloudAgentAttachmentUploadUrl = attachments.generateCloudAgentAttachmentUploadUrl;
    generateCloudAgentAttachmentUploadUrls = attachments.generateCloudAgentAttachmentUploadUrls;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSignedUrl.mockResolvedValue('https://example.test/signed');
  });

  it.each([
    ['md', 'text/markdown'],
    ['csv', 'text/csv'],
  ] as const)(
    'issues a server-derived .%s suffix and attachment metadata for %s (legacy no-extension path)',
    async (extension, contentType) => {
      const result = await generateCloudAgentAttachmentUploadUrl({
        userId: 'user-1',
        messageUuid: MESSAGE_UUID,
        attachmentId: ATTACHMENT_ID,
        contentType,
        contentLength: 42,
      });

      const command = mockGetSignedUrl.mock.calls[0]?.[1] as {
        input: Record<string, unknown>;
        name: string;
      };
      expect(command.input).toMatchObject({
        Bucket: 'attachment-bucket',
        Key: `user-1/cloud-agent/${MESSAGE_UUID}/${ATTACHMENT_ID}.${extension}`,
        ContentType: contentType,
        ContentLength: 42,
        Metadata: {
          userId: 'user-1',
          messageUuid: MESSAGE_UUID,
          attachmentId: ATTACHMENT_ID,
        },
      });
      expect(result.key).toBe(`user-1/cloud-agent/${MESSAGE_UUID}/${ATTACHMENT_ID}.${extension}`);
    }
  );

  it('derives the R2 key suffix from a validated extension when extension is provided', async () => {
    const result = await generateCloudAgentAttachmentUploadUrl({
      userId: 'user-1',
      messageUuid: MESSAGE_UUID,
      attachmentId: ATTACHMENT_ID,
      contentType: 'application/x-kilo-binary',
      contentLength: 42,
      extension: 'kilo',
    });

    const command = mockGetSignedUrl.mock.calls[0]?.[1] as { input: Record<string, unknown> };
    expect(command.input).toMatchObject({
      Bucket: 'attachment-bucket',
      Key: `user-1/cloud-agent/${MESSAGE_UUID}/${ATTACHMENT_ID}.kilo`,
      ContentType: 'application/x-kilo-binary',
      ContentLength: 42,
      Metadata: {
        userId: 'user-1',
        messageUuid: MESSAGE_UUID,
        attachmentId: ATTACHMENT_ID,
      },
    });
    expect(result.key).toBe(`user-1/cloud-agent/${MESSAGE_UUID}/${ATTACHMENT_ID}.kilo`);
  });

  it.each([
    'text/html',
    'TEXT/HTML',
    'application/xhtml+xml',
    'image/svg+xml',
    'image/svg',
    'application/xml',
    'text/xml',
    'text/xsl',
    'multipart/related',
    'message/rfc822',
  ])('rejects active markup contentType %s before admitting or signing', async contentType => {
    await expect(
      generateCloudAgentAttachmentUploadUrl({
        userId: 'user-1',
        messageUuid: MESSAGE_UUID,
        attachmentId: ATTACHMENT_ID,
        contentType,
        contentLength: 42,
        extension: 'kilo',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `Attachment contentType "${contentType}" is not allowed`,
    });
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });

  it('batches admission into one call and isolates per-item validation errors', async () => {
    const validA = '11111111-1111-4111-8111-111111111111';
    const active = '22222222-2222-4222-8222-222222222222';
    const denied = '33333333-3333-4333-8333-333333333333';
    const validB = '44444444-4444-4444-8444-444444444444';
    mockAdmitPendingUploads.mockResolvedValueOnce([
      { admitted: true, objectKey: `user-batch/cloud-agent/${MESSAGE_UUID}/${validA}.md` },
      { admitted: true, objectKey: `user-batch/cloud-agent/${MESSAGE_UUID}/${validB}.txt` },
    ]);

    const results = await generateCloudAgentAttachmentUploadUrls({
      userId: 'user-batch',
      messageUuid: MESSAGE_UUID,
      items: [
        { attachmentId: validA, contentType: 'text/markdown', contentLength: 10 },
        { attachmentId: active, contentType: 'text/html', contentLength: 10, extension: 'html' },
        {
          attachmentId: denied,
          contentType: 'application/octet-stream',
          contentLength: 10,
          extension: 'exe',
        },
        { attachmentId: validB, contentType: 'text/plain', contentLength: 20 },
      ],
    });

    expect(mockAdmitPendingUploads).toHaveBeenCalledTimes(1);
    const admitted = mockAdmitPendingUploads.mock.calls[0]?.[0] as { attachmentId: string }[];
    expect(admitted.map(item => item.attachmentId)).toEqual([validA, validB]);
    expect(mockGetR2Client).toHaveBeenCalledTimes(1);
    expect(mockGetSignedUrl).toHaveBeenCalledTimes(2);
    expect(results).toEqual([
      expect.objectContaining({
        attachmentId: validA,
        ok: true,
        key: `user-batch/cloud-agent/${MESSAGE_UUID}/${validA}.md`,
      }),
      expect.objectContaining({
        attachmentId: active,
        ok: false,
        error: expect.objectContaining({
          code: 'BAD_REQUEST',
          message: 'Attachment contentType "text/html" is not allowed',
        }),
      }),
      expect.objectContaining({
        attachmentId: denied,
        ok: false,
        error: expect.objectContaining({
          code: 'BAD_REQUEST',
          message: 'Attachment extension "exe" is not allowed',
        }),
      }),
      expect.objectContaining({
        attachmentId: validB,
        ok: true,
        key: `user-batch/cloud-agent/${MESSAGE_UUID}/${validB}.txt`,
      }),
    ]);
  });

  it('returns quota refusals per item without aborting valid siblings', async () => {
    const valid = '55555555-5555-4555-8555-555555555555';
    const refused = '66666666-6666-4666-8666-666666666666';
    mockAdmitPendingUploads.mockResolvedValueOnce([
      { admitted: true, objectKey: `user-quota/cloud-agent/${MESSAGE_UUID}/${valid}.md` },
      {
        admitted: false,
        error: new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Maximum 5 attachments allowed per message',
        }),
      },
    ]);

    const results = await generateCloudAgentAttachmentUploadUrls({
      userId: 'user-quota',
      messageUuid: MESSAGE_UUID,
      items: [
        { attachmentId: valid, contentType: 'text/markdown', contentLength: 10 },
        { attachmentId: refused, contentType: 'text/markdown', contentLength: 10 },
      ],
    });

    expect(mockAdmitPendingUploads).toHaveBeenCalledTimes(1);
    expect(results[0]).toMatchObject({ attachmentId: valid, ok: true });
    expect(results[1]).toMatchObject({
      attachmentId: refused,
      ok: false,
      error: { code: 'BAD_REQUEST', message: 'Maximum 5 attachments allowed per message' },
    });
  });

  it('rejects a deny-listed extension in the upload helper before signing', async () => {
    await expect(
      generateCloudAgentAttachmentUploadUrl({
        userId: 'user-1',
        messageUuid: MESSAGE_UUID,
        attachmentId: ATTACHMENT_ID,
        contentType: 'application/octet-stream',
        contentLength: 42,
        extension: 'exe',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Attachment extension "exe" is not allowed',
    });
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });
});

describe('cloud-agent attachment download URL signing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSignedUrl.mockResolvedValue('https://example.test/signed');
  });

  it('derives the R2 key from the caller (author) and signs a GET with the validated filename', async () => {
    const result = await generateCloudAgentAttachmentDownloadUrl({
      userId: 'user-1',
      messageUuid: MESSAGE_UUID,
      filename: `${ATTACHMENT_ID}.kilo`,
    });

    const command = mockGetSignedUrl.mock.calls[0]?.[1] as {
      input: Record<string, unknown>;
      name: string;
    };
    expect(command.input).toMatchObject({
      Bucket: 'attachment-bucket',
      Key: `user-1/cloud-agent/${MESSAGE_UUID}/${ATTACHMENT_ID}.kilo`,
      ResponseContentDisposition: `attachment; filename="${ATTACHMENT_ID}.kilo"`,
      ResponseContentType: 'application/octet-stream',
    });
    expect(command.name).toBe('GetObjectCommand');
    expect(result.key).toBe(`user-1/cloud-agent/${MESSAGE_UUID}/${ATTACHMENT_ID}.kilo`);
  });

  it('forces attachment download and canonical safe MIME for active markup extensions', async () => {
    for (const [filename, expectedMime] of [
      [`${ATTACHMENT_ID}.html`, 'text/plain'],
      [`${ATTACHMENT_ID}.xml`, 'text/plain'],
      [`${ATTACHMENT_ID}.svg`, 'application/octet-stream'],
    ] as const) {
      jest.clearAllMocks();
      mockGetSignedUrl.mockResolvedValue('https://example.test/signed');
      await generateCloudAgentAttachmentDownloadUrl({
        userId: 'user-1',
        messageUuid: MESSAGE_UUID,
        filename,
      });
      const command = mockGetSignedUrl.mock.calls[0]?.[1] as {
        input: Record<string, unknown>;
      };
      expect(command.input).toMatchObject({
        ResponseContentDisposition: `attachment; filename="${filename}"`,
        ResponseContentType: expectedMime,
      });
    }
  });

  it('rejects a deny-listed extension in the filename before signing', async () => {
    await expect(
      generateCloudAgentAttachmentDownloadUrl({
        userId: 'user-1',
        messageUuid: MESSAGE_UUID,
        filename: `${ATTACHMENT_ID}.exe`,
      })
    ).rejects.toThrow();
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });
});
