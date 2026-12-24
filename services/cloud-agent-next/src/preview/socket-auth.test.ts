import { orgMembershipRevocationKey } from '@kilocode/uts-contracts';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkUtsSocketRevocation,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  type UtsSocketRecord,
} from '../uts-socket-revocation.js';
import { readPreviewParentMarkers, setPreviewParentMarkers } from './socket-auth.js';
import { utsSocketGate } from './websocket-bridge.js';

const ORG = '11111111-1111-4111-8111-11111111111a';
const START = 1_900_000_000_000;
const PARENT: UtsSocketRecord = {
  sub: 'user-1',
  sid: '22222222-2222-4222-8222-222222222222',
  issuedAt: START / 1000,
};

function roundTrip(record: UtsSocketRecord, headers = new Headers()): UtsSocketRecord {
  setPreviewParentMarkers(headers, record);
  const parent = readPreviewParentMarkers(headers);
  if (parent === null) throw new Error('Expected preview parent markers');
  return parent;
}

afterEach(() => vi.useRealTimers());

describe('preview parent markers', () => {
  it('round-trips the organization with and without a key id', () => {
    expect(roundTrip({ ...PARENT, org: ORG })).toEqual({ ...PARENT, org: ORG });
    expect(roundTrip({ ...PARENT, kid: 'kid-1', org: ORG })).toEqual({
      ...PARENT,
      kid: 'kid-1',
      org: ORG,
    });
  });

  it('accepts markers without an organization and drops a stale one', () => {
    expect(roundTrip(PARENT)).toEqual(PARENT);
    const headers = new Headers();
    setPreviewParentMarkers(headers, { ...PARENT, org: ORG });
    expect(roundTrip(PARENT, headers).org).toBeUndefined();
  });

  it('revokes the organization preview at its membership cutoff and keeps the personal one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    const fixture = await createUtsFixture();
    const gateFor = (record: UtsSocketRecord) =>
      utsSocketGate({
        record: roundTrip(record),
        check: parent =>
          checkUtsSocketRevocation(
            { ENVIRONMENT: 'development', UTS_FEED: fixture.feed },
            () => {},
            parent
          ),
      });
    const orgGate = gateFor({ ...PARENT, org: ORG });
    const personalGate = gateFor(PARENT);
    await fixture.setRevokedBefore({
      [await orgMembershipRevocationKey(PARENT.sub, ORG)]: PARENT.issuedAt,
    });
    vi.setSystemTime(START + UTS_SOCKET_RECHECK_INTERVAL_MS);

    expect(await orgGate.check()).toMatchObject({
      action: 'close',
      closeCode: 1008,
      reason: 'Session revoked',
    });
    expect(await personalGate.check()).toMatchObject({ action: 'allow' });
  });
});
