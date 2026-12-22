import { describe, expect, it } from 'vitest';
import {
  UTS_SOCKET_EXPIRES_AT_HEADER,
  UTS_SOCKET_ISSUED_AT_HEADER,
  UTS_SOCKET_SID_HEADER,
  UTS_SOCKET_SUB_HEADER,
  utsSocketRecordFromHeaders,
} from '../uts-session';

function baseHeaders(): Headers {
  return new Headers({
    [UTS_SOCKET_SUB_HEADER]: 'user-1',
    [UTS_SOCKET_SID_HEADER]: '00000000-0000-0000-0000-000000000000',
    [UTS_SOCKET_ISSUED_AT_HEADER]: '1000',
  });
}

describe('event-service utsSocketRecordFromHeaders', () => {
  it('requires the expiry header', () => {
    expect(utsSocketRecordFromHeaders(baseHeaders())).toBeNull();
  });

  it('returns the record when the expiry header is present', () => {
    const headers = baseHeaders();
    headers.set(UTS_SOCKET_EXPIRES_AT_HEADER, '2000');
    expect(utsSocketRecordFromHeaders(headers)).toEqual({
      sub: 'user-1',
      sid: '00000000-0000-0000-0000-000000000000',
      issuedAt: 1000,
      expiresAt: 2000,
    });
  });
});
