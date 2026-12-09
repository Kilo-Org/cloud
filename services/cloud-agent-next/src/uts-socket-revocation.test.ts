import { describe, expect, it } from 'vitest';
import {
  setUtsSocketHeaders,
  utsSocketRecordFromHeaders,
  type UtsSocketRecord,
} from './uts-socket-revocation.js';

const record: UtsSocketRecord = {
  sub: 'user-1',
  sid: 'abcdefab-0000-4000-8000-000000000001',
  issuedAt: 1_700_000_000,
};

describe('UTS socket headers', () => {
  it('round-trips the redeemed grant record', () => {
    const headers = new Headers();
    setUtsSocketHeaders(headers, record);
    expect(utsSocketRecordFromHeaders(headers)).toEqual(record);
  });

  it('returns null for a legacy upgrade without UTS headers', () => {
    expect(utsSocketRecordFromHeaders(new Headers())).toBeNull();
  });

  it('returns null for a malformed sid or issued-at', () => {
    const headers = new Headers();
    setUtsSocketHeaders(headers, record);
    headers.set('x-kilo-uts-sid', 'not-a-uuid');
    expect(utsSocketRecordFromHeaders(headers)).toBeNull();
    setUtsSocketHeaders(headers, record);
    headers.set('x-kilo-uts-issued-at', 'never');
    expect(utsSocketRecordFromHeaders(headers)).toBeNull();
  });
});
