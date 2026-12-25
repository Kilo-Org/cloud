import { describe, expect, it } from 'vitest';
import {
  classifyCloudAgentAttachmentType,
  getUnsupportedCloudAgentAttachmentTypeMessage,
} from './cloud-agent-attachments';

describe('cloud agent attachment browser classification', () => {
  it('normalizes document extensions only for compatible browser MIME values', () => {
    expect(classifyCloudAgentAttachmentType({ name: 'notes.md', type: '' })).toBe('text/markdown');
    expect(classifyCloudAgentAttachmentType({ name: 'NOTES.MD', type: 'text/plain' })).toBe(
      'text/markdown'
    );
    expect(classifyCloudAgentAttachmentType({ name: 'notes.md', type: 'text/markdown' })).toBe(
      'text/markdown'
    );
    expect(
      classifyCloudAgentAttachmentType({ name: 'spoofed.md', type: 'application/pdf' })
    ).toBeNull();
    expect(
      classifyCloudAgentAttachmentType({ name: 'spoofed.md', type: 'application/octet-stream' })
    ).toBeNull();

    expect(classifyCloudAgentAttachmentType({ name: 'context.txt', type: '' })).toBe('text/plain');
    expect(classifyCloudAgentAttachmentType({ name: 'context.txt', type: 'text/plain' })).toBe(
      'text/plain'
    );
    expect(classifyCloudAgentAttachmentType({ name: 'records.csv', type: '' })).toBe('text/csv');
    expect(classifyCloudAgentAttachmentType({ name: 'records.csv', type: 'text/csv' })).toBe(
      'text/csv'
    );
    expect(classifyCloudAgentAttachmentType({ name: 'report.pdf', type: '' })).toBe(
      'application/pdf'
    );
    expect(classifyCloudAgentAttachmentType({ name: 'report.pdf', type: 'application/pdf' })).toBe(
      'application/pdf'
    );
  });

  it('accepts images and rejects bare text MIME, mismatched documents, and unsupported types', () => {
    expect(classifyCloudAgentAttachmentType({ name: 'photo', type: 'image/png' })).toBe(
      'image/png'
    );
    expect(classifyCloudAgentAttachmentType({ name: 'photo', type: 'image/jpeg' })).toBe(
      'image/jpeg'
    );
    expect(classifyCloudAgentAttachmentType({ name: 'photo', type: 'image/webp' })).toBe(
      'image/webp'
    );
    expect(classifyCloudAgentAttachmentType({ name: 'photo', type: 'image/gif' })).toBe(
      'image/gif'
    );

    expect(classifyCloudAgentAttachmentType({ name: 'notes', type: 'text/plain' })).toBeNull();
    expect(classifyCloudAgentAttachmentType({ name: 'notes', type: 'text/markdown' })).toBeNull();
    expect(classifyCloudAgentAttachmentType({ name: 'notes', type: 'text/csv' })).toBeNull();
    expect(
      classifyCloudAgentAttachmentType({ name: 'records.csv', type: 'text/plain' })
    ).toBeNull();
    expect(classifyCloudAgentAttachmentType({ name: 'records.txt', type: 'text/csv' })).toBeNull();
    expect(
      classifyCloudAgentAttachmentType({ name: 'archive.zip', type: 'application/zip' })
    ).toBeNull();
  });

  it('builds the canonical unsupported-type message from type or filename', () => {
    expect(
      getUnsupportedCloudAgentAttachmentTypeMessage({
        name: 'archive.zip',
        type: 'application/zip',
      })
    ).toBe(
      'File type not supported: application/zip. Attach PNG, JPEG, WebP, GIF, PDF, TXT, MD, or CSV files.'
    );
    expect(getUnsupportedCloudAgentAttachmentTypeMessage({ name: 'archive.zip', type: '' })).toBe(
      'File type not supported: archive.zip. Attach PNG, JPEG, WebP, GIF, PDF, TXT, MD, or CSV files.'
    );
  });
});
