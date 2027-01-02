// @jest-needs-db
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type {
  generateCloudAgentAttachmentDownloadUrl as GenerateCloudAgentAttachmentDownloadUrl,
  generateCloudAgentAttachmentUploadUrl as GenerateCloudAgentAttachmentUploadUrl,
  generateCloudAgentAttachmentUploadUrls as GenerateCloudAgentAttachmentUploadUrls,
} from './cloud-agent-attachments';
import type { admitPendingUploads as AdmitPendingUploads } from '@/lib/r2/cloud-agent-pending-uploads';
import type * as CloudAgentPendingUploads from '@/lib/r2/cloud-agent-pending-uploads';

const mockGetR2Client = jest.fn<() => Promise<unknown>>(async () => ({}));
const mockReleasePendingUploads = jest.fn<(userId: string, objectKeys: string[]) => Promise<void>>(
  async () => undefined
);

jest.mock('@/lib/r2/cloud-agent-pending-uploads', () => {
  const actual = jest.requireActual<typeof CloudAgentPendingUploads>(
    '@/lib/r2/cloud-agent-pending-uploads'
  );
  return {
    ...actual,
    admitPendingUploads: jest.fn(actual.admitPendingUploads),
    releasePendingUploads: (...args: Parameters<typeof actual.releasePendingUploads>) =>
      mockReleasePendingUploads(...args),
  };
});

jest.mock('@kilocode/web-shared/lib/r2/client', () => ({
  getR2Client: () => mockGetR2Client(),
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

const MESSAGE_UUID = '12345678-1234-4234-9234-123456789abc';
const ATTACHMENT_ID = '87654321-4321-4321-8321-cba987654321';

let mockGetSignedUrl: jest.Mock<
  (client: unknown, command: unknown, options: unknown) => Promise<string>
>;
let generateCloudAgentAttachmentDownloadUrl: typeof GenerateCloudAgentAttachmentDownloadUrl;
let generateCloudAgentAttachmentUploadUrl: typeof GenerateCloudAgentAttachmentUploadUrl;
let generateCloudAgentAttachmentUploadUrls: typeof GenerateCloudAgentAttachmentUploadUrls;
let admitPendingUploadsMock: jest.MockedFunction<typeof AdmitPendingUploads>;

describe('cloud-agent attachment upload URL signing', () => {
  beforeAll(async () => {
    const signer = await import('@aws-sdk/s3-request-presigner');
    const pendingUploads = await import('@/lib/r2/cloud-agent-pending-uploads');
    const attachments = await import('./cloud-agent-attachments');
    mockGetSignedUrl = signer.getSignedUrl as unknown as jest.Mock<
      (client: unknown, command: unknown, options: unknown) => Promise<string>
    >;
    generateCloudAgentAttachmentDownloadUrl = attachments.generateCloudAgentAttachmentDownloadUrl;
    generateCloudAgentAttachmentUploadUrl = attachments.generateCloudAgentAttachmentUploadUrl;
    generateCloudAgentAttachmentUploadUrls = attachments.generateCloudAgentAttachmentUploadUrls;
    admitPendingUploadsMock = jest.mocked(pendingUploads.admitPendingUploads);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetR2Client.mockResolvedValue({});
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

describe('cloud-agent batch attachment upload URL signing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetR2Client.mockResolvedValue({});
    mockGetSignedUrl.mockResolvedValue('https://example.test/signed');
  });

  it('admits eligible siblings in one batch, refuses invalid or oversized items, and signs only admitted items', async () => {
    const userId = `batch-user-${crypto.randomUUID()}`;
    const secondAttachmentId = '00000000-0000-4000-8000-000000000002';
    const admitSpy = admitPendingUploadsMock;

    const results = await generateCloudAgentAttachmentUploadUrls({
      userId,
      uploads: [
        {
          messageUuid: MESSAGE_UUID,
          attachmentId: ATTACHMENT_ID,
          contentType: 'application/pdf',
          contentLength: 42,
          extension: 'pdf',
        },
        {
          messageUuid: MESSAGE_UUID,
          attachmentId: secondAttachmentId,
          contentType: 'application/pdf',
          contentLength: 20 * 1024 * 1024 + 1,
          extension: 'pdf',
        },
        {
          messageUuid: MESSAGE_UUID,
          attachmentId: '00000000-0000-4000-8000-000000000003',
          contentType: 'text/html',
          contentLength: 42,
          extension: 'kilo',
        },
      ],
    });

    expect(admitSpy).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(3);
    expect(results[0]).toMatchObject({
      ok: true,
      attachmentId: ATTACHMENT_ID,
    });
    expect(results[0]?.ok && results[0].key).toBe(
      `${userId}/cloud-agent/${MESSAGE_UUID}/${ATTACHMENT_ID}.pdf`
    );
    expect(results[1]).toMatchObject({
      ok: false,
      attachmentId: secondAttachmentId,
      error: {
        code: 'BAD_REQUEST',
        message: 'Attachment exceeds the maximum size',
      },
    });
    expect(results[2]).toMatchObject({
      ok: false,
      error: {
        code: 'BAD_REQUEST',
        message: 'Attachment contentType "text/html" is not allowed',
      },
    });
    expect(mockGetSignedUrl).toHaveBeenCalledTimes(1);
  });

  it('returns per-item refusals for denied extensions, malformed, oversized, and active items', async () => {
    const userId = `batch-invalid-user-${crypto.randomUUID()}`;
    const validAttachmentId = '00000000-0000-4000-8000-000000000004';
    const results = await generateCloudAgentAttachmentUploadUrls({
      userId,
      uploads: [
        {
          messageUuid: MESSAGE_UUID,
          attachmentId: ATTACHMENT_ID,
          contentType: 'application/octet-stream',
          contentLength: 42,
          extension: 'exe',
        },
        {
          messageUuid: MESSAGE_UUID,
          attachmentId: 'not-a-uuid',
          contentType: 'application/pdf',
          contentLength: 42,
          extension: 'pdf',
        },
        {
          messageUuid: MESSAGE_UUID,
          attachmentId: '00000000-0000-4000-8000-000000000003',
          contentType: 'application/pdf',
          contentLength: 20 * 1024 * 1024 + 1,
          extension: 'pdf',
        },
        {
          messageUuid: MESSAGE_UUID,
          attachmentId: '00000000-0000-4000-8000-000000000005',
          contentType: 'text/html',
          contentLength: 42,
          extension: 'kilo',
        },
        {
          messageUuid: MESSAGE_UUID,
          attachmentId: validAttachmentId,
          contentType: 'application/octet-stream',
          contentLength: 42,
          extension: 'pdf',
        },
      ],
    });

    expect(results[0]).toMatchObject({
      ok: false,
      error: {
        code: 'BAD_REQUEST',
        message: 'Attachment extension "exe" is not allowed',
      },
    });
    expect(results[1]).toMatchObject({
      ok: false,
      attachmentId: 'not-a-uuid',
      error: { code: 'BAD_REQUEST' },
    });
    expect(results[2]).toMatchObject({
      ok: false,
      error: {
        code: 'BAD_REQUEST',
        message: 'Attachment exceeds the maximum size',
      },
    });
    expect(results[3]).toMatchObject({
      ok: false,
      error: {
        code: 'BAD_REQUEST',
        message: 'Attachment contentType "text/html" is not allowed',
      },
    });
    expect(results[4]).toMatchObject({ ok: true, attachmentId: validAttachmentId });
    expect(admitPendingUploadsMock).toHaveBeenCalledTimes(1);
    const admitted = admitPendingUploadsMock.mock.calls[0]?.[0] ?? [];
    expect(admitted).toHaveLength(1);
  });

  it('signs healthy siblings when one R2 signing call fails and releases the failed key', async () => {
    const userId = `batch-signing-user-${crypto.randomUUID()}`;
    const secondAttachmentId = '00000000-0000-4000-8000-000000000005';
    mockGetSignedUrl
      .mockResolvedValueOnce('https://example.test/signed-first')
      .mockRejectedValueOnce(new Error('signing failed'));

    const results = await generateCloudAgentAttachmentUploadUrls({
      userId,
      uploads: [
        {
          messageUuid: MESSAGE_UUID,
          attachmentId: ATTACHMENT_ID,
          contentType: 'application/pdf',
          contentLength: 42,
          extension: 'pdf',
        },
        {
          messageUuid: MESSAGE_UUID,
          attachmentId: secondAttachmentId,
          contentType: 'application/pdf',
          contentLength: 42,
          extension: 'pdf',
        },
      ],
    });

    expect(results[0]).toMatchObject({
      ok: true,
      attachmentId: ATTACHMENT_ID,
      signedUrl: 'https://example.test/signed-first',
    });
    expect(results[1]).toMatchObject({
      ok: false,
      attachmentId: secondAttachmentId,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to generate upload URL',
      },
    });
    expect(mockReleasePendingUploads).toHaveBeenCalledWith(userId, [
      `${userId}/cloud-agent/${MESSAGE_UUID}/${secondAttachmentId}.pdf`,
    ]);
  });

  it('does not release a duplicate slot key when its sibling signed successfully', async () => {
    const userId = `batch-duplicate-signing-user-${crypto.randomUUID()}`;
    mockGetSignedUrl
      .mockResolvedValueOnce('https://example.test/signed-first')
      .mockRejectedValueOnce(new Error('signing failed'));

    const upload = {
      messageUuid: MESSAGE_UUID,
      attachmentId: ATTACHMENT_ID,
      contentType: 'application/pdf',
      contentLength: 42,
      extension: 'pdf',
    };
    const results = await generateCloudAgentAttachmentUploadUrls({
      userId,
      uploads: [upload, upload],
    });

    expect(results[0]).toMatchObject({
      ok: true,
      attachmentId: ATTACHMENT_ID,
      signedUrl: 'https://example.test/signed-first',
    });
    expect(results[1]).toMatchObject({
      ok: false,
      attachmentId: ATTACHMENT_ID,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to generate upload URL',
      },
    });
    expect(mockReleasePendingUploads).not.toHaveBeenCalled();
  });

  it('does not release an existing pending row when re-presigning it fails', async () => {
    const userId = `batch-refresh-signing-user-${crypto.randomUUID()}`;
    mockGetSignedUrl
      .mockResolvedValueOnce('https://example.test/signed-first')
      .mockRejectedValueOnce(new Error('signing failed'));

    const upload = {
      messageUuid: MESSAGE_UUID,
      attachmentId: ATTACHMENT_ID,
      contentType: 'application/pdf',
      contentLength: 42,
      extension: 'pdf',
    };
    const first = await generateCloudAgentAttachmentUploadUrls({ userId, uploads: [upload] });
    expect(first[0]).toMatchObject({ ok: true, attachmentId: ATTACHMENT_ID });

    const second = await generateCloudAgentAttachmentUploadUrls({ userId, uploads: [upload] });
    expect(second[0]).toMatchObject({
      ok: false,
      attachmentId: ATTACHMENT_ID,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to generate upload URL',
      },
    });
    expect(mockReleasePendingUploads).not.toHaveBeenCalled();
  });

  it('creates the R2 client before admitting pending uploads', async () => {
    const userId = `batch-client-user-${crypto.randomUUID()}`;
    mockGetR2Client.mockRejectedValueOnce(new Error('r2 unavailable'));

    await expect(
      generateCloudAgentAttachmentUploadUrls({
        userId,
        uploads: [
          {
            messageUuid: MESSAGE_UUID,
            attachmentId: ATTACHMENT_ID,
            contentType: 'application/pdf',
            contentLength: 42,
            extension: 'pdf',
          },
        ],
      })
    ).rejects.toThrow('r2 unavailable');
    expect(admitPendingUploadsMock).not.toHaveBeenCalled();
  });
});

describe('cloud-agent attachment download URL signing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetR2Client.mockResolvedValue({});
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
