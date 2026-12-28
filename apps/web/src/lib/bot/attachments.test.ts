import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Attachment, Message } from 'chat';
import type { randomUUID as RandomUUID } from 'crypto';
import type { captureException as CaptureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import {
  PendingUploadQuotaRefusalError,
  pendingUploadAccountQuotaRefusal,
} from '@/lib/r2/pending-upload-quota-refusal';
import { AttachmentUrlPolicyError } from './attachment-url-policy';
import type { extractAndUploadAttachments as ExtractAndUploadAttachments } from './attachments';
import { createSlackAttachmentUrlFetcher } from './platforms/slack-attachment-fetcher';

const mockR2Client = { send: jest.fn() };
const mockGetR2Client = jest.fn(async () => mockR2Client);

jest.mock('@kilocode/web-shared/lib/r2/client', () => ({
  getR2Client: () => mockGetR2Client(),
  r2CloudAgentAttachmentsBucketName: 'attachment-bucket',
}));

jest.mock('@aws-sdk/client-s3', () => ({
  PutObjectCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ input, name: 'PutObjectCommand' })),
}));

jest.mock('@/lib/r2/cloud-agent-pending-uploads', () => ({
  admitPendingUploads: jest.fn(),
  updatePendingUploadByteSize: jest.fn(),
  linkAttachmentsForDispatch: jest.fn(),
  discardServerPendingUploads: jest.fn(),
  releaseUnadmittedUploads: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

jest.mock('crypto', () => ({
  randomUUID: jest.fn(),
}));

const MESSAGE_UUID = '11111111-1111-4111-8111-111111111111';
const IMAGE_ID = '22222222-2222-4222-8222-222222222222';
const MARKDOWN_ID = '33333333-3333-4333-8333-333333333333';
const CSV_ID = '44444444-4444-4444-8444-444444444444';
const TEXT_ID = '55555555-5555-4555-8555-555555555555';
const OTHER_IDS = [
  '66666666-6666-4666-8666-666666666666',
  '77777777-7777-4777-8777-777777777777',
  '88888888-8888-4888-8888-888888888888',
  '99999999-9999-4999-8999-999999999999',
] as const;
// The ledger's stand-in key for a retry, drawn once per admitted upload.
const FRESH_IDS = [
  'aaaa1111-1111-4111-8111-111111111111',
  'bbbb2222-2222-4222-8222-222222222222',
  'cccc3333-3333-4333-8333-333333333333',
  'dddd4444-4444-4444-8444-444444444444',
  'eeee5555-5555-4555-8555-555555555555',
] as const;
const MAX_SIZE_BYTES = 20 * 1024 * 1024;

let extractAndUploadAttachments: typeof ExtractAndUploadAttachments;
let mockSend: jest.Mock<(command: unknown) => Promise<unknown>>;
let mockRandomUUID: jest.MockedFunction<typeof RandomUUID>;
let mockCaptureException: jest.MockedFunction<typeof CaptureException>;
type AdmissionItem = {
  kiloUserId: string;
  messageUuid: string;
  attachmentId: string;
  objectKey: string;
  freshObjectKey: string;
  byteSize: number;
};
type AdmissionResult =
  | { admitted: true; objectKey: string }
  | { admitted: false; error: TRPCError };

let mockAdmitPendingUploads: jest.Mock<(items: AdmissionItem[]) => Promise<AdmissionResult[]>>;
let mockUpdatePendingUploadByteSize: jest.Mock<
  (params: { kiloUserId: string; objectKey: string; byteSize: number }) => Promise<void>
>;
let mockDiscardServerPendingUploads: jest.Mock<
  (kiloUserId: string, objectKeys: string[]) => Promise<{ claimed: number; deleted: number }>
>;

function createAttachment(
  attachment: Omit<Attachment, 'fetchData'>,
  contents = 'contents'
): Attachment {
  return {
    ...attachment,
    // A platform states a size with the body; a test that needs an absent
    // size passes an explicit attachment object.
    size: attachment.size ?? Buffer.byteLength(contents),
    fetchData: jest.fn(async () => Buffer.from(contents)),
  };
}

function createMessage(attachments: Attachment[]): Message {
  return { attachments } as Message;
}

function commandInput(index: number): Record<string, unknown> {
  const command = mockSend.mock.calls[index]?.[0] as { input: Record<string, unknown> };
  return command.input;
}

describe('extractAndUploadAttachments', () => {
  beforeAll(async () => {
    const crypto = await import('crypto');
    const sentry = await import('@sentry/nextjs');
    const r2 = await import('@kilocode/web-shared/lib/r2/client');
    const pendingUploads = await import('@/lib/r2/cloud-agent-pending-uploads');
    const uploader = await import('./attachments');

    mockRandomUUID = crypto.randomUUID as unknown as jest.MockedFunction<typeof RandomUUID>;
    mockCaptureException = jest.mocked(sentry.captureException);
    mockSend = (await r2.getR2Client()).send as unknown as jest.Mock<
      (command: unknown) => Promise<unknown>
    >;
    mockAdmitPendingUploads = jest.mocked(
      pendingUploads.admitPendingUploads
    ) as unknown as jest.Mock<(items: AdmissionItem[]) => Promise<AdmissionResult[]>>;
    mockUpdatePendingUploadByteSize = jest.mocked(
      pendingUploads.updatePendingUploadByteSize
    ) as unknown as jest.Mock<
      (params: { kiloUserId: string; objectKey: string; byteSize: number }) => Promise<void>
    >;
    mockDiscardServerPendingUploads = jest.mocked(
      pendingUploads.discardServerPendingUploads
    ) as unknown as jest.Mock<
      (kiloUserId: string, objectKeys: string[]) => Promise<{ claimed: number; deleted: number }>
    >;
    extractAndUploadAttachments = uploader.extractAndUploadAttachments;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockGetR2Client.mockReset();
    mockGetR2Client.mockImplementation(async () => mockR2Client);
    mockSend.mockResolvedValue({});
    // The ledger admits at the nominal key unless a test makes it refuse.
    mockAdmitPendingUploads.mockImplementation(async items =>
      items.map(item => ({ admitted: true as const, objectKey: item.objectKey }))
    );
    mockUpdatePendingUploadByteSize.mockResolvedValue(undefined);
    mockDiscardServerPendingUploads.mockResolvedValue({ claimed: 0, deleted: 0 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uploads mixed image and document attachments under one canonical path', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1])
      .mockReturnValueOnce(CSV_ID)
      .mockReturnValueOnce(FRESH_IDS[2])
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[3]);

    const result = await extractAndUploadAttachments(
      createMessage([
        createAttachment({ type: 'image', name: 'diagram.png', mimeType: 'image/png' }, 'image'),
        createAttachment({ type: 'file', name: 'requirements.md', mimeType: 'text/plain' }, 'md'),
        createAttachment({ type: 'file', name: 'data.csv', mimeType: 'text/plain' }, 'csv'),
        createAttachment({ type: 'file', name: 'notes.txt' }, 'txt'),
      ]),
      'user-1'
    );

    expect(result).toEqual({
      attachments: {
        path: MESSAGE_UUID,
        files: [`${IMAGE_ID}.png`, `${MARKDOWN_ID}.md`, `${CSV_ID}.csv`, `${TEXT_ID}.txt`],
      },
      objectKeys: [
        `user-1/cloud-agent/${MESSAGE_UUID}/${IMAGE_ID}.png`,
        `user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`,
        `user-1/cloud-agent/${MESSAGE_UUID}/${CSV_ID}.csv`,
        `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
      ],
      declinedFilenames: [],
    });
    expect(mockAdmitPendingUploads).toHaveBeenCalledTimes(1);
    expect(mockAdmitPendingUploads.mock.calls[0]?.[0]).toHaveLength(4);
    expect(mockUpdatePendingUploadByteSize).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(4);
    expect(commandInput(0)).toMatchObject({
      Key: `user-1/cloud-agent/${MESSAGE_UUID}/${IMAGE_ID}.png`,
      ContentType: 'image/png',
      Metadata: { userId: 'user-1', messageUuid: MESSAGE_UUID, attachmentId: IMAGE_ID },
    });
    expect(commandInput(1)).toMatchObject({
      Key: `user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`,
      ContentType: 'text/markdown',
      Metadata: { userId: 'user-1', messageUuid: MESSAGE_UUID, attachmentId: MARKDOWN_ID },
    });
    expect(commandInput(2)).toMatchObject({
      Key: `user-1/cloud-agent/${MESSAGE_UUID}/${CSV_ID}.csv`,
      ContentType: 'text/csv',
    });
    expect(commandInput(3)).toMatchObject({
      Key: `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
      ContentType: 'text/plain',
    });
  });

  it('enforces one five-file limit across mixed attachments', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1])
      .mockReturnValueOnce(CSV_ID)
      .mockReturnValueOnce(FRESH_IDS[2])
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[3])
      .mockReturnValueOnce(OTHER_IDS[0])
      .mockReturnValueOnce(FRESH_IDS[4]);
    const sixthFetch = jest.fn(async () => Buffer.from('ignored'));

    const result = await extractAndUploadAttachments(
      createMessage([
        createAttachment({ type: 'image', mimeType: 'image/png' }),
        createAttachment({ type: 'file', name: 'one.md', mimeType: 'text/plain' }),
        createAttachment({ type: 'image', mimeType: 'image/jpeg' }),
        createAttachment({ type: 'file', name: 'two.pdf', mimeType: 'application/pdf' }),
        createAttachment({ type: 'file', name: 'three.txt', mimeType: 'text/plain' }),
        { type: 'file', name: 'six.csv', mimeType: 'text/csv', fetchData: sixthFetch },
      ]),
      'user-1'
    );

    expect(result?.attachments?.files).toHaveLength(5);
    expect(mockSend).toHaveBeenCalledTimes(5);
    expect(sixthFetch).not.toHaveBeenCalled();
  });

  it('skips attachments that exceed size limits before or after download', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(OTHER_IDS[0])
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(OTHER_IDS[1])
      .mockReturnValueOnce(CSV_ID)
      .mockReturnValueOnce(OTHER_IDS[2]);
    const preflightFetch = jest.fn(async () => Buffer.from('not-fetched'));
    const oversizedDownloadFetch = jest.fn(async () => Buffer.alloc(MAX_SIZE_BYTES + 1));

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'too-large.pdf',
          mimeType: 'application/pdf',
          size: MAX_SIZE_BYTES + 1,
          fetchData: preflightFetch,
        },
        {
          type: 'file',
          name: 'also-too-large.txt',
          mimeType: 'text/plain',
          // The arriving body is checked against the cap as well.
          size: 10,
          fetchData: oversizedDownloadFetch,
        },
        createAttachment({ type: 'file', name: 'valid.md', mimeType: 'text/plain' }),
      ]),
      'user-1'
    );

    expect(result).toEqual({
      attachments: { path: MESSAGE_UUID, files: [`${CSV_ID}.md`] },
      objectKeys: [`user-1/cloud-agent/${MESSAGE_UUID}/${CSV_ID}.md`],
      declinedFilenames: ['too-large.pdf', 'also-too-large.txt'],
    });
    expect(preflightFetch).not.toHaveBeenCalled();
    expect(oversizedDownloadFetch).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
    // The declared size refuses before the ledger is asked for capacity.
    expect(mockAdmitPendingUploads).toHaveBeenCalledTimes(1);
    expect(mockAdmitPendingUploads.mock.calls[0]?.[0]).toHaveLength(2);
    // The body the cap refused gives its reserved capacity straight back.
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
    ]);
  });

  it('declines an adapter fetch when the platform states no size', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    const adapterFetch = jest.fn(async () => Buffer.from('unknown-size'));

    const result = await extractAndUploadAttachments(
      createMessage([
        { type: 'file', name: 'unsized.txt', mimeType: 'text/plain', fetchData: adapterFetch },
      ]),
      'user-1'
    );

    // No body is read when the platform states no size.
    expect(adapterFetch).not.toHaveBeenCalled();
    expect(result).toEqual({ objectKeys: [], declinedFilenames: ['unsized.txt'] });
    expect(mockSend).not.toHaveBeenCalled();
    // The reservation carries the cap when no size is stated.
    expect(mockAdmitPendingUploads).toHaveBeenCalledTimes(1);
    expect(mockAdmitPendingUploads.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ attachmentId: TEXT_ID, byteSize: MAX_SIZE_BYTES }),
    ]);
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
    ]);
  });

  it('refuses an arriving body above the cap when the stated size is smaller', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    const adapterFetch = jest.fn(async () => Buffer.alloc(MAX_SIZE_BYTES + 1));

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'lying.txt',
          mimeType: 'text/plain',
          size: 4,
          fetchData: adapterFetch,
        },
      ]),
      'user-1'
    );

    expect(adapterFetch).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ objectKeys: [], declinedFilenames: ['lying.txt'] });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockAdmitPendingUploads.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ attachmentId: TEXT_ID, byteSize: 4 }),
    ]);
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
    ]);
  });

  it('declines an already-materialized body above the cap', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'resident.txt',
          mimeType: 'text/plain',
          data: new Blob([new Uint8Array(MAX_SIZE_BYTES + 1)]),
        },
      ]),
      'user-1'
    );

    // A resident body is checked against the cap before it is copied.
    expect(result).toEqual({ objectKeys: [], declinedFilenames: ['resident.txt'] });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
    ]);
  });

  it('uploads an already-materialized body within the cap and records its size', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'resident.txt',
          mimeType: 'text/plain',
          data: new Blob([new TextEncoder().encode('resident')]),
        },
      ]),
      'user-1'
    );

    expect(result?.attachments?.files).toEqual([`${TEXT_ID}.txt`]);
    expect(mockUpdatePendingUploadByteSize).toHaveBeenCalledWith({
      kiloUserId: 'user-1',
      objectKey: `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
      byteSize: 8,
    });
    expect(commandInput(0)).toMatchObject({
      Key: `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
      ContentLength: 8,
      Body: Buffer.from('resident'),
    });
  });

  it('continues uploading when an individual attachment upload fails', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1]);
    mockSend.mockRejectedValueOnce(new Error('upload failed')).mockResolvedValueOnce({});

    const result = await extractAndUploadAttachments(
      createMessage([
        createAttachment({ type: 'image', name: 'failed.png', mimeType: 'image/png' }),
        createAttachment({ type: 'file', name: 'saved.md', mimeType: 'text/plain' }),
      ]),
      'user-1'
    );

    expect(result).toEqual({
      attachments: { path: MESSAGE_UUID, files: [`${MARKDOWN_ID}.md`] },
      objectKeys: [`user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`],
      declinedFilenames: ['failed.png'],
    });
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    // The row of the failed write must not hold ceiling budget for its lease.
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${IMAGE_ID}.png`,
    ]);
  });

  it('labels a dropped file the user did not name instead of its generated key', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1]);
    mockAdmitPendingUploads.mockImplementation(async items =>
      items.map(() => ({
        admitted: false as const,
        error: pendingUploadAccountQuotaRefusal(),
      }))
    );

    const result = await extractAndUploadAttachments(
      createMessage([
        createAttachment({ type: 'image', mimeType: 'image/png' }),
        createAttachment({ type: 'file', name: '\u0007\u0007', mimeType: 'text/plain' }),
      ]),
      'user-1'
    );

    expect(result).toEqual({
      objectKeys: [],
      declinedFilenames: ['an unnamed attachment', 'an unnamed attachment'],
    });
    expect(result?.declinedFilenames.join()).not.toContain(IMAGE_ID);
  });

  it('records each upload with its exact size before writing it', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1]);

    await extractAndUploadAttachments(
      createMessage([
        // The stated size and the body differ.
        createAttachment({ type: 'image', mimeType: 'image/png', size: 9 }, '12345'),
        createAttachment(
          { type: 'file', name: 'notes.md', mimeType: 'text/plain', size: 3 },
          '1234567'
        ),
      ]),
      'user-1'
    );

    expect(mockAdmitPendingUploads).toHaveBeenCalledTimes(1);
    // Each file reserves the size the platform stated before its body is read.
    expect(mockAdmitPendingUploads.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        kiloUserId: 'user-1',
        messageUuid: MESSAGE_UUID,
        attachmentId: IMAGE_ID,
        objectKey: `user-1/cloud-agent/${MESSAGE_UUID}/${IMAGE_ID}.png`,
        freshObjectKey: `user-1/cloud-agent/${MESSAGE_UUID}/${FRESH_IDS[0]}.png`,
        byteSize: 9,
      }),
      expect.objectContaining({
        attachmentId: MARKDOWN_ID,
        objectKey: `user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`,
        freshObjectKey: `user-1/cloud-agent/${MESSAGE_UUID}/${FRESH_IDS[1]}.md`,
        byteSize: 3,
      }),
    ]);
    // The measured body size replaces the reservation directly, before the
    // object is written, and only when it differs from the declared size.
    expect(mockUpdatePendingUploadByteSize).toHaveBeenCalledTimes(2);
    expect(mockUpdatePendingUploadByteSize).toHaveBeenCalledWith({
      kiloUserId: 'user-1',
      objectKey: `user-1/cloud-agent/${MESSAGE_UUID}/${IMAGE_ID}.png`,
      byteSize: 5,
    });
    expect(mockUpdatePendingUploadByteSize).toHaveBeenCalledWith({
      kiloUserId: 'user-1',
      objectKey: `user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`,
      byteSize: 7,
    });
    const admitOrder = mockAdmitPendingUploads.mock.invocationCallOrder;
    const writeOrder = mockSend.mock.invocationCallOrder;
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(admitOrder).toHaveLength(1);
    expect(writeOrder).toHaveLength(2);
    const admitInvocation = admitOrder[0];
    const firstWriteInvocation = writeOrder[0];
    const secondWriteInvocation = writeOrder[1];
    if (
      admitInvocation === undefined ||
      firstWriteInvocation === undefined ||
      secondWriteInvocation === undefined
    ) {
      throw new Error('missing admission or write invocation');
    }
    expect(admitInvocation).toBeLessThan(firstWriteInvocation);
    expect(admitInvocation).toBeLessThan(secondWriteInvocation);
    for (const [index, call] of mockUpdatePendingUploadByteSize.mock.calls.entries()) {
      const updatedKey = call[0].objectKey;
      const writeIndex = mockSend.mock.calls.findIndex(
        ([command]) => (command as { input: { Key: string } }).input.Key === updatedKey
      );
      expect(writeIndex).toBeGreaterThanOrEqual(0);
      const writeInvocation = writeOrder[writeIndex];
      const updateInvocation = mockUpdatePendingUploadByteSize.mock.invocationCallOrder[index];
      if (writeInvocation === undefined || updateInvocation === undefined) {
        throw new Error(`missing update or write invocation for ${updatedKey}`);
      }
      expect(updateInvocation).toBeLessThan(writeInvocation);
    }
  });

  it('skips a file the account ceiling refuses and keeps the others', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1]);
    mockAdmitPendingUploads.mockImplementation(async items =>
      items.map((item, index) =>
        index === 0
          ? {
              admitted: false as const,
              error: pendingUploadAccountQuotaRefusal(),
            }
          : { admitted: true as const, objectKey: item.objectKey }
      )
    );

    const result = await extractAndUploadAttachments(
      createMessage([
        createAttachment({ type: 'image', name: 'refused.png', mimeType: 'image/png' }),
        createAttachment({ type: 'file', name: 'saved.md', mimeType: 'text/plain' }),
      ]),
      'user-1'
    );

    expect(result).toEqual({
      attachments: { path: MESSAGE_UUID, files: [`${MARKDOWN_ID}.md`] },
      objectKeys: [`user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`],
      declinedFilenames: ['refused.png'],
    });
    // A refused admit must never reach the bucket.
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0]?.[0]).toMatchObject({
      input: { Key: `user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md` },
    });
    // A bound is an expected answer to the message, not an incident.
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockDiscardServerPendingUploads).not.toHaveBeenCalled();
  });

  it('reports a declined file by name and forwards the rest', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1]);
    mockAdmitPendingUploads.mockImplementation(async items =>
      items.map((item, index) =>
        index === 0
          ? {
              admitted: false as const,
              error: pendingUploadAccountQuotaRefusal(),
            }
          : { admitted: true as const, objectKey: item.objectKey }
      )
    );

    const result = await extractAndUploadAttachments(
      createMessage([
        createAttachment({ type: 'image', name: 'refused.png', mimeType: 'image/png' }),
        createAttachment({ type: 'file', name: 'saved.md', mimeType: 'text/plain' }),
      ]),
      'user-1'
    );

    expect(result?.declinedFilenames).toEqual(['refused.png']);
    expect(result?.attachments?.files).toEqual([`${MARKDOWN_ID}.md`]);
  });

  it('still reports the declined files of a message that forwarded nothing', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    mockAdmitPendingUploads.mockImplementation(async items =>
      items.map(() => ({
        admitted: false as const,
        error: pendingUploadAccountQuotaRefusal(),
      }))
    );

    const result = await extractAndUploadAttachments(
      createMessage([createAttachment({ type: 'image', name: 'shot.png', mimeType: 'image/png' })]),
      'user-1'
    );

    expect(result).toEqual({
      objectKeys: [],
      declinedFilenames: ['shot.png'],
    });
    expect(result).not.toHaveProperty('attachments');
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('writes to the key the ledger admitted', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    mockAdmitPendingUploads.mockImplementation(async items =>
      items.map(() => ({
        admitted: true as const,
        objectKey: `user-1/cloud-agent/${MESSAGE_UUID}/${OTHER_IDS[0]}.png`,
      }))
    );

    const result = await extractAndUploadAttachments(
      createMessage([createAttachment({ type: 'image', mimeType: 'image/png' })]),
      'user-1'
    );

    expect(commandInput(0)).toMatchObject({
      Key: `user-1/cloud-agent/${MESSAGE_UUID}/${OTHER_IDS[0]}.png`,
    });
    expect(result?.objectKeys).toEqual([`user-1/cloud-agent/${MESSAGE_UUID}/${OTHER_IDS[0]}.png`]);
    expect(result?.attachments?.files).toEqual([`${OTHER_IDS[0]}.png`]);
  });

  it('stops reading a streamed body as soon as it passes the size limit', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    const chunkBytes = 8 * 1024 * 1024;
    const totalChunks = 10;
    let pulledChunks = 0;
    let cancelled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulledChunks === totalChunks) {
          controller.close();
          return;
        }
        pulledChunks += 1;
        controller.enqueue(new Uint8Array(chunkBytes));
      },
      cancel() {
        cancelled += 1;
      },
    });
    const fetchAttachmentUrl = jest.fn(
      async (_url: string) =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        })
    );
    const adapterFetch = jest.fn(async () => Buffer.from('adapter'));

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'big.txt',
          mimeType: 'text/plain',
          url: 'https://files.example/big.txt',
          fetchData: adapterFetch,
        },
      ]),
      'user-1',
      { fetchAttachmentUrl }
    );

    expect(fetchAttachmentUrl).toHaveBeenCalledWith('https://files.example/big.txt');
    // 20MB cap: the third 8MB chunk crosses it, so the rest is never read. The
    // stream may have one chunk queued ahead, but 10 are available.
    expect(pulledChunks).toBeLessThanOrEqual(4);
    expect(pulledChunks).toBeLessThan(totalChunks);
    expect(cancelled).toBe(1);
    expect(adapterFetch).not.toHaveBeenCalled();
    expect(result).toEqual({ objectKeys: [], declinedFilenames: ['big.txt'] });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
    ]);
  });

  it('starts no retrieval for a file the account ceiling refuses', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1]);
    mockAdmitPendingUploads.mockImplementation(async items =>
      items.map((item, index) =>
        index === 0
          ? {
              admitted: false as const,
              error: pendingUploadAccountQuotaRefusal(),
            }
          : { admitted: true as const, objectKey: item.objectKey }
      )
    );
    const fetchAttachmentUrl = jest.fn(
      async () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'text/plain' } })
    );
    const refusedFetch = jest.fn(async () => Buffer.from('refused'));

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'refused.txt',
          mimeType: 'text/plain',
          url: 'https://files.example/refused.txt',
          fetchData: refusedFetch,
        },
        createAttachment({ type: 'file', name: 'saved.md', mimeType: 'text/plain' }),
      ]),
      'user-1',
      { fetchAttachmentUrl }
    );

    expect(result).toEqual({
      attachments: { path: MESSAGE_UUID, files: [`${MARKDOWN_ID}.md`] },
      objectKeys: [`user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`],
      declinedFilenames: ['refused.txt'],
    });
    // Refused before any body work: neither the URL nor the adapter is read.
    expect(fetchAttachmentUrl).not.toHaveBeenCalled();
    expect(refusedFetch).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockDiscardServerPendingUploads).not.toHaveBeenCalled();
  });

  it('records the exact size of a streamed body and forwards it', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(CSV_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('abc'));
        controller.enqueue(new TextEncoder().encode('de'));
        controller.close();
      },
    });
    const fetchAttachmentUrl = jest.fn(
      async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/csv' } })
    );

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'rows.csv',
          mimeType: 'text/csv',
          url: 'https://files.example/rows.csv',
        },
      ]),
      'user-1',
      { fetchAttachmentUrl }
    );

    expect(result?.attachments?.files).toEqual([`${CSV_ID}.csv`]);
    expect(mockAdmitPendingUploads.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ attachmentId: CSV_ID, byteSize: MAX_SIZE_BYTES }),
    ]);
    expect(mockUpdatePendingUploadByteSize).toHaveBeenCalledWith({
      kiloUserId: 'user-1',
      objectKey: `user-1/cloud-agent/${MESSAGE_UUID}/${CSV_ID}.csv`,
      byteSize: 5,
    });
    expect(commandInput(0)).toMatchObject({
      Key: `user-1/cloud-agent/${MESSAGE_UUID}/${CSV_ID}.csv`,
      ContentLength: 5,
      Body: Buffer.from('abcde'),
    });
  });

  it('fails closed without calling adapter fetch when the attachment URL returns a disallowed content type', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    const fetchAttachmentUrl = jest.fn(
      async () =>
        new Response('{"ok":false}', {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })
    );
    const adapterFetch = jest.fn(async () => Buffer.from('from-adapter'));

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'notes.txt',
          mimeType: 'text/plain',
          url: 'https://files.slack.com/files-pri/T1-F1/notes.txt',
          size: 12,
          fetchData: adapterFetch,
        },
      ]),
      'user-1',
      { fetchAttachmentUrl }
    );

    expect(fetchAttachmentUrl).toHaveBeenCalledTimes(1);
    expect(adapterFetch).not.toHaveBeenCalled();
    expect(result).toEqual({ objectKeys: [], declinedFilenames: ['notes.txt'] });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(AttachmentUrlPolicyError),
      expect.objectContaining({
        tags: { component: 'kilo-bot', op: 'upload-bot-attachment' },
      })
    );
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
    ]);
  });

  it('never falls back to adapter fetch when the Slack attachment fetcher refuses a disallowed host', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    const fetchMock = jest.spyOn(globalThis, 'fetch');
    const adapterFetch = jest.fn(async () => Buffer.from('from-adapter'));

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'notes.txt',
          mimeType: 'text/plain',
          url: 'https://evil.example.com/files-pri/T1-F1/notes.txt',
          size: 12,
          fetchData: adapterFetch,
        },
      ]),
      'user-1',
      { fetchAttachmentUrl: createSlackAttachmentUrlFetcher('test-slack-token') }
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(adapterFetch).not.toHaveBeenCalled();
    expect(result).toEqual({ objectKeys: [], declinedFilenames: ['notes.txt'] });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
    ]);
  });

  it('never falls back to adapter fetch when the Slack attachment fetcher refuses a disallowed redirect', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/steal-token' },
      })
    );
    const adapterFetch = jest.fn(async () => Buffer.from('from-adapter'));

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'notes.txt',
          mimeType: 'text/plain',
          url: 'https://files.slack.com/files-pri/T1-F1/notes.txt',
          size: 12,
          fetchData: adapterFetch,
        },
      ]),
      'user-1',
      { fetchAttachmentUrl: createSlackAttachmentUrlFetcher('test-slack-token') }
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(adapterFetch).not.toHaveBeenCalled();
    expect(result).toEqual({ objectKeys: [], declinedFilenames: ['notes.txt'] });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
    ]);
  });

  it('never falls back to adapter fetch when the Slack attachment fetcher refuses a disallowed content type', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('<html><body>Sign in</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    );
    const adapterFetch = jest.fn(async () => Buffer.from('from-adapter'));

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'notes.txt',
          mimeType: 'text/plain',
          url: 'https://files.slack.com/files-pri/T1-F1/notes.txt',
          size: 12,
          fetchData: adapterFetch,
        },
      ]),
      'user-1',
      { fetchAttachmentUrl: createSlackAttachmentUrlFetcher('test-slack-token') }
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(adapterFetch).not.toHaveBeenCalled();
    expect(result).toEqual({ objectKeys: [], declinedFilenames: ['notes.txt'] });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.txt`,
    ]);
  });

  it('falls back to the adapter fetch when the attachment URL fails with a transient network error', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    const fetchAttachmentUrl = jest.fn(async (): Promise<Response> => {
      throw new TypeError('fetch failed');
    });
    const adapterFetch = jest.fn(async () => Buffer.from('from-adapter'));

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'notes.txt',
          mimeType: 'text/plain',
          url: 'https://files.slack.com/files-pri/T1-F1/notes.txt',
          size: 12,
          fetchData: adapterFetch,
        },
      ]),
      'user-1',
      { fetchAttachmentUrl }
    );

    expect(fetchAttachmentUrl).toHaveBeenCalledTimes(1);
    expect(adapterFetch).toHaveBeenCalledTimes(1);
    expect(result?.attachments?.files).toEqual([`${TEXT_ID}.txt`]);
    expect(commandInput(0)).toMatchObject({ ContentLength: 12 });
  });

  it('falls back to the adapter fetch when the attachment URL is not readable', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[0]);
    const fetchAttachmentUrl = jest.fn(async () => new Response('login required', { status: 403 }));
    const adapterFetch = jest.fn(async () => Buffer.from('from-adapter'));

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'file',
          name: 'notes.txt',
          mimeType: 'text/plain',
          url: 'https://files.example/notes.txt',
          // The adapter fetch is used together with the stated size.
          size: 12,
          fetchData: adapterFetch,
        },
      ]),
      'user-1',
      { fetchAttachmentUrl }
    );

    expect(fetchAttachmentUrl).toHaveBeenCalledTimes(1);
    expect(adapterFetch).toHaveBeenCalledTimes(1);
    expect(result?.attachments?.files).toEqual([`${TEXT_ID}.txt`]);
    expect(commandInput(0)).toMatchObject({ ContentLength: 12 });
  });

  it('runs uploads in bounded parallel waves and preserves input order when bodies complete out of order', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1])
      .mockReturnValueOnce(CSV_ID)
      .mockReturnValueOnce(FRESH_IDS[2])
      .mockReturnValueOnce(TEXT_ID)
      .mockReturnValueOnce(FRESH_IDS[3])
      .mockReturnValueOnce(OTHER_IDS[3])
      .mockReturnValueOnce(FRESH_IDS[4]);

    const names = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png'];
    const pending = new Map<string, (body: Buffer) => void>();
    let started = 0;
    let active = 0;
    let maxActive = 0;
    const startedWaiters: { count: number; resolve: () => void }[] = [];
    const waitForStarted = (count: number) => {
      if (started >= count) return Promise.resolve();
      return new Promise<void>(resolve => {
        startedWaiters.push({ count, resolve });
      });
    };
    const notifyStarted = () => {
      for (let i = startedWaiters.length - 1; i >= 0; i--) {
        const waiter = startedWaiters[i];
        if (waiter && started >= waiter.count) {
          startedWaiters.splice(i, 1);
          waiter.resolve();
        }
      }
    };
    const attachments: Attachment[] = names.map(name => ({
      type: 'image',
      name,
      mimeType: 'image/png',
      size: 1,
      fetchData: () =>
        new Promise<Buffer>(resolve => {
          started += 1;
          notifyStarted();
          active += 1;
          maxActive = Math.max(maxActive, active);
          pending.set(name, body => {
            active -= 1;
            resolve(body);
          });
        }),
    }));

    const resultPromise = extractAndUploadAttachments(createMessage(attachments), 'user-1');
    await waitForStarted(3);
    expect(maxActive).toBe(3);
    for (const [name, resolve] of [...pending.entries()].reverse()) {
      pending.delete(name);
      resolve(Buffer.from('x'));
    }
    await waitForStarted(5);
    for (const [name, resolve] of [...pending.entries()].reverse()) {
      pending.delete(name);
      resolve(Buffer.from('x'));
    }

    const result = await resultPromise;
    expect(maxActive).toBe(3);
    expect(result).toEqual({
      attachments: {
        path: MESSAGE_UUID,
        files: [
          `${IMAGE_ID}.png`,
          `${MARKDOWN_ID}.png`,
          `${CSV_ID}.png`,
          `${TEXT_ID}.png`,
          `${OTHER_IDS[3]}.png`,
        ],
      },
      objectKeys: [
        `user-1/cloud-agent/${MESSAGE_UUID}/${IMAGE_ID}.png`,
        `user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.png`,
        `user-1/cloud-agent/${MESSAGE_UUID}/${CSV_ID}.png`,
        `user-1/cloud-agent/${MESSAGE_UUID}/${TEXT_ID}.png`,
        `user-1/cloud-agent/${MESSAGE_UUID}/${OTHER_IDS[3]}.png`,
      ],
      declinedFilenames: [],
    });
  });

  it('releases every failed admitted upload in one batched call', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1]);
    const failingFetch = jest.fn(async () => {
      throw new Error('download failed');
    });

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'image',
          name: 'first.png',
          mimeType: 'image/png',
          size: 1,
          fetchData: failingFetch,
        },
        {
          type: 'file',
          name: 'second.md',
          mimeType: 'text/plain',
          size: 1,
          fetchData: failingFetch,
        },
      ]),
      'user-1'
    );

    expect(result).toEqual({
      objectKeys: [],
      declinedFilenames: ['first.png', 'second.md'],
    });
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledTimes(1);
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${IMAGE_ID}.png`,
      `user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`,
    ]);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('re-admits a quota-refused attachment after a failed upload frees capacity', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1]);
    const failedFetch = jest.fn(async () => {
      throw new Error('download failed');
    });
    let admissionPass = 0;
    mockAdmitPendingUploads.mockImplementation(async items => {
      admissionPass += 1;
      if (admissionPass === 1) {
        return items.map((item, index) =>
          index === 0
            ? { admitted: true as const, objectKey: item.objectKey }
            : {
                admitted: false as const,
                error: new PendingUploadQuotaRefusalError('Maximum 25 uploads allowed per account'),
              }
        );
      }
      return items.map(item => ({ admitted: true as const, objectKey: item.objectKey }));
    });

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'image',
          name: 'failed.png',
          mimeType: 'image/png',
          size: 1,
          fetchData: failedFetch,
        },
        createAttachment({ type: 'file', name: 'saved.md', mimeType: 'text/plain' }),
      ]),
      'user-1'
    );

    expect(result).toEqual({
      attachments: { path: MESSAGE_UUID, files: [`${MARKDOWN_ID}.md`] },
      objectKeys: [`user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`],
      declinedFilenames: ['failed.png'],
    });
    expect(mockAdmitPendingUploads).toHaveBeenCalledTimes(2);
    expect(mockAdmitPendingUploads.mock.calls[1]?.[0]).toEqual([
      expect.objectContaining({ attachmentId: MARKDOWN_ID }),
    ]);
    expect(mockDiscardServerPendingUploads).toHaveBeenCalledWith('user-1', [
      `user-1/cloud-agent/${MESSAGE_UUID}/${IMAGE_ID}.png`,
    ]);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(commandInput(0)).toMatchObject({
      Key: `user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`,
    });
  });

  it('declines a plain quota-message BAD_REQUEST without re-admission', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1]);
    const failedFetch = jest.fn(async () => {
      throw new Error('download failed');
    });
    mockAdmitPendingUploads.mockImplementation(async items => {
      return items.map((item, index) =>
        index === 0
          ? { admitted: true as const, objectKey: item.objectKey }
          : {
              admitted: false as const,
              error: new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Maximum 25 uploads allowed per account',
              }),
            }
      );
    });

    const result = await extractAndUploadAttachments(
      createMessage([
        {
          type: 'image',
          name: 'failed.png',
          mimeType: 'image/png',
          size: 1,
          fetchData: failedFetch,
        },
        createAttachment({ type: 'file', name: 'saved.md', mimeType: 'text/plain' }),
      ]),
      'user-1'
    );

    expect(result).toEqual({
      objectKeys: [],
      declinedFilenames: ['failed.png', 'saved.md'],
    });
    expect(mockAdmitPendingUploads).toHaveBeenCalledTimes(1);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('retries resolving the R2 client after a transient failure instead of poisoning later attachments', async () => {
    mockRandomUUID
      .mockReturnValueOnce(MESSAGE_UUID)
      .mockReturnValueOnce(IMAGE_ID)
      .mockReturnValueOnce(FRESH_IDS[0])
      .mockReturnValueOnce(MARKDOWN_ID)
      .mockReturnValueOnce(FRESH_IDS[1]);
    let signalFirstClientCall: (() => void) | undefined;
    const firstClientCalled = new Promise<void>(resolve => {
      signalFirstClientCall = resolve;
    });
    mockGetR2Client.mockImplementationOnce(() => {
      signalFirstClientCall?.();
      return Promise.reject(new Error('secrets unavailable'));
    });
    let releaseSecondBody: (() => void) | undefined;
    const secondFetch = jest.fn(
      () =>
        new Promise<Buffer>(resolve => {
          releaseSecondBody = () => resolve(Buffer.from('saved'));
        })
    );

    const resultPromise = extractAndUploadAttachments(
      createMessage([
        createAttachment({ type: 'image', name: 'first.png', mimeType: 'image/png' }, 'first'),
        {
          type: 'file',
          name: 'saved.md',
          mimeType: 'text/plain',
          size: 5,
          fetchData: secondFetch,
        },
      ]),
      'user-1'
    );

    await firstClientCalled;
    await new Promise(resolve => setTimeout(resolve, 0));
    releaseSecondBody?.();
    const result = await resultPromise;

    expect(result).toEqual({
      attachments: { path: MESSAGE_UUID, files: [`${MARKDOWN_ID}.md`] },
      objectKeys: [`user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`],
      declinedFilenames: ['first.png'],
    });
    expect(mockGetR2Client).toHaveBeenCalledTimes(2);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(commandInput(0)).toMatchObject({
      Key: `user-1/cloud-agent/${MESSAGE_UUID}/${MARKDOWN_ID}.md`,
    });
  });
});
