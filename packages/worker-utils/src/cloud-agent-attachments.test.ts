import { describe, expect, it } from 'vitest';
import {
  AttachmentsSchema,
  buildAttachmentObjectKey,
  type AttachmentService,
} from './cloud-agent-attachments';

describe('AttachmentsSchema', () => {
  it('accepts RFC UUID message paths and validated filenames', () => {
    const attachments = {
      path: '123e4567-e89b-12d3-a456-426614174000',
      files: [
        '123e4567-e89b-12d3-a456-426614174001.png',
        '123e4567-e89b-12d3-a456-426614174002.pdf',
      ],
    };
    expect(AttachmentsSchema.parse(attachments)).toEqual(attachments);
  });

  it('rejects non-RFC UUID hex paths', () => {
    expect(
      AttachmentsSchema.safeParse({
        path: '123e4567-e89b-12d3-c456-426614174000',
        files: ['123e4567-e89b-12d3-a456-426614174001.png'],
      }).success
    ).toBe(false);
  });
});

describe('buildAttachmentObjectKey', () => {
  it('defaults the service segment to cloud-agent', () => {
    expect(
      buildAttachmentObjectKey({
        userId: 'user-123',
        messageUuid: '123e4567-e89b-12d3-a456-426614174000',
        filename: '123e4567-e89b-12d3-a456-426614174001.png',
      })
    ).toBe(
      'user-123/cloud-agent/123e4567-e89b-12d3-a456-426614174000/123e4567-e89b-12d3-a456-426614174001.png'
    );
  });

  it('formats every attachment service segment', () => {
    for (const service of ['cloud-agent', 'app-builder'] satisfies AttachmentService[]) {
      expect(
        buildAttachmentObjectKey({
          userId: 'user-123',
          service,
          messageUuid: '123e4567-e89b-12d3-a456-426614174000',
          filename: 'file.pdf',
        })
      ).toBe(`user-123/${service}/123e4567-e89b-12d3-a456-426614174000/file.pdf`);
    }
  });
});
