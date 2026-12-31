import { describe, expect, it } from 'vitest';

import { cliAttachmentsBlocked, cliAttachmentsCapable } from './cli-attachments';

describe('cliAttachmentsCapable', () => {
  it('treats missing or null capabilities as capable', () => {
    expect(cliAttachmentsCapable(undefined)).toBe(true);
    expect(cliAttachmentsCapable(null)).toBe(true);
    expect(cliAttachmentsCapable({})).toBe(true);
    expect(cliAttachmentsCapable({ attachments: undefined })).toBe(true);
    expect(cliAttachmentsCapable({ attachments: null })).toBe(true);
  });

  it('treats an explicit true as capable', () => {
    expect(cliAttachmentsCapable({ attachments: true })).toBe(true);
  });

  it('treats only an explicit false as incapable', () => {
    expect(cliAttachmentsCapable({ attachments: false })).toBe(false);
  });
});

describe('cliAttachmentsBlocked', () => {
  it('never blocks text-only payloads', () => {
    expect(cliAttachmentsBlocked(undefined, false)).toBe(false);
    expect(cliAttachmentsBlocked({ attachments: false }, false)).toBe(false);
  });

  it('blocks files only when the capability is explicitly false', () => {
    expect(cliAttachmentsBlocked({ attachments: false }, true)).toBe(true);
    expect(cliAttachmentsBlocked(undefined, true)).toBe(false);
    expect(cliAttachmentsBlocked({ attachments: true }, true)).toBe(false);
  });
});
