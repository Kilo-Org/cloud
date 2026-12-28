import {
  createDeviceAuthViewerToken,
  verifyDeviceAuthViewerToken,
} from '@/lib/device-auth/device-auth-viewer-token';
import { createSignedToken } from '@/lib/signed-token';
import { createPagesAuthCode, verifyPagesAuthCode } from './pages-auth-code';

const NOW = new Date('2026-03-01T12:00:00.000Z');
const grant = {
  userId: 'user-1',
  audience: 'pages',
  state: 'A'.repeat(43),
};

describe('pages-auth-code', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('a code verifies to the grant it was minted for', async () => {
    expect(await verifyPagesAuthCode(await createPagesAuthCode(grant))).toEqual(grant);
  });

  test('a code carries an optional challenge', async () => {
    const challenge = 'C'.repeat(43);
    const bound = { ...grant, challenge };
    expect(await verifyPagesAuthCode(await createPagesAuthCode(bound))).toEqual(bound);
  });

  test('a code carries optional browser session SSO provenance', async () => {
    const bound = {
      ...grant,
      ssoSourceOrganizationId: 'org-source',
      browserSessionSsoOrganization: 'workos-org',
    };
    expect(await verifyPagesAuthCode(await createPagesAuthCode(bound))).toEqual(bound);
  });

  test('a code is good for a minute and no longer', async () => {
    const code = await createPagesAuthCode(grant);

    jest.setSystemTime(new Date(NOW.getTime() + 60_000));
    expect(await verifyPagesAuthCode(code)).toEqual(grant);

    jest.setSystemTime(new Date(NOW.getTime() + 61_000));
    expect(await verifyPagesAuthCode(code)).toBeNull();
  });

  test('a missing or tampered code is refused', async () => {
    const code = await createPagesAuthCode(grant);
    const tampered = code.slice(0, -1) + (code.at(-1) === 'a' ? 'b' : 'a');

    expect(await verifyPagesAuthCode(null)).toBeNull();
    expect(await verifyPagesAuthCode('')).toBeNull();
    expect(await verifyPagesAuthCode('not-a-code')).toBeNull();
    expect(await verifyPagesAuthCode(tampered)).toBeNull();
  });

  test('a signed token minted for another purpose is not a Pages code', async () => {
    expect(
      await verifyPagesAuthCode(await createDeviceAuthViewerToken('ABCD-EFGH', 'user-1'))
    ).toBeNull();
    expect(await verifyPagesAuthCode(await createSignedToken({ ...grant }))).toBeNull();
    expect(
      await verifyPagesAuthCode(await createSignedToken({ ...grant, purpose: 'other' }))
    ).toBeNull();
  });

  test('a Pages code is not accepted as a device-auth viewer token', async () => {
    expect(await verifyDeviceAuthViewerToken(await createPagesAuthCode(grant))).toBeNull();
  });

  test.each([
    { ...grant, userId: '' },
    { ...grant, audience: '' },
    { ...grant, state: 'short' },
    { ...grant, state: `${'A'.repeat(42)}/` },
    { ...grant, state: 7 },
    { ...grant, challenge: 'short' },
    { ...grant, challenge: `${'C'.repeat(42)}/` },
    { ...grant, challenge: 7 },
    { ...grant, ssoSourceOrganizationId: '' },
    { ...grant, ssoSourceOrganizationId: 7 },
    { ...grant, browserSessionSsoOrganization: '' },
    { ...grant, browserSessionSsoOrganization: 7 },
  ])('a signed payload with an unusable field is refused: %j', async payload => {
    const code = await createSignedToken({ ...payload, purpose: 'pages-auth' });

    expect(await verifyPagesAuthCode(code)).toBeNull();
  });
});
