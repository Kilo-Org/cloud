import { describe, expect, it } from 'vitest';
import {
  continuedReturnPath,
  deviceRenewalReturnTo,
  readDeviceRenewal,
} from '../../src/signin/device/continuation';

const FLOW = '0123456789abcdef0123456789abcdef';

describe('continuedReturnPath device continuations', () => {
  it.each([
    `/device?flow=${FLOW}&extra=1`,
    `/device?flow=${FLOW}&user_code=BCDF-GHJK`,
    `/device?flow=${FLOW}&flow=${FLOW}`,
    `/device?flow=${FLOW}#fragment`,
    `/device?extra=1&flow=${FLOW}#fragment`,
  ])('canonicalizes %s to the bare flow location', path => {
    expect(continuedReturnPath(path)).toEqual({
      returnTo: `/device?flow=${FLOW}`,
      cookies: [],
    });
  });

  it('preserves a canonical flow path unchanged', () => {
    expect(continuedReturnPath(`/device?flow=${FLOW}`)).toEqual({
      returnTo: `/device?flow=${FLOW}`,
      cookies: [],
    });
  });

  it('strips the device renewal marker from a canonical flow path', () => {
    const bound = deviceRenewalReturnTo(`/device?flow=${FLOW}`, {
      accountId: 'acct_1',
      sessionId: 'sess_1',
    });
    expect(readDeviceRenewal(bound)).toMatchObject({
      kind: 'bound',
      returnTo: `/device?flow=${FLOW}`,
    });
    expect(continuedReturnPath(bound)).toEqual({
      returnTo: `/device?flow=${FLOW}`,
      cookies: [],
    });
  });

  it('retains existing behavior for non-device, query-code, and bare device paths', () => {
    expect(continuedReturnPath('/authorize?client_id=x&state=y')).toEqual({
      returnTo: '/authorize?client_id=x&state=y',
      cookies: [],
    });
    expect(continuedReturnPath('/device')).toEqual({
      returnTo: '/device',
      cookies: [],
    });
    const queryCode = continuedReturnPath('/device?user_code=BCDF-GHJK&extra=1');
    expect(queryCode.returnTo).toMatch(/^\/device\?flow=[0-9a-f]{32}$/);
    expect(queryCode.cookies).toHaveLength(1);
  });
});
