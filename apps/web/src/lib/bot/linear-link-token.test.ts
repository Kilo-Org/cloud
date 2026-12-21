import { describe, expect, test } from '@jest/globals';
import { createLinearLinkToken, verifyLinearLinkToken } from './linear-link-token';

const PLATFORM_INTEGRATION_ID = 'pi_linear_1';
const ORGANIZATION_ID = 'org-linear-123';

describe('linear link tokens', () => {
  test('round trips a payload', async () => {
    const token = await createLinearLinkToken({
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    expect(await verifyLinearLinkToken(token)).toEqual({
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
  });

  test('returns null for null tokens', async () => {
    expect(await verifyLinearLinkToken(null)).toBeNull();
  });

  test('returns null for tokens missing the signature separator', async () => {
    expect(await verifyLinearLinkToken('not-a-token')).toBeNull();
  });

  test('returns null when the signature is tampered with', async () => {
    const token = await createLinearLinkToken({
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    const dotIndex = token.indexOf('.');
    const tampered = `${token.slice(0, dotIndex)}.${'A'.repeat(token.length - dotIndex - 1)}`;
    expect(await verifyLinearLinkToken(tampered)).toBeNull();
  });

  test('returns null when the payload is tampered with', async () => {
    const token = await createLinearLinkToken({
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    const dotIndex = token.indexOf('.');
    const fakePayload = Buffer.from(
      JSON.stringify({
        platformIntegrationId: 'pi_evil',
        organizationId: ORGANIZATION_ID,
        iat: Math.floor(Date.now() / 1000),
        nonce: 'aaaa',
      })
    ).toString('base64url');
    expect(await verifyLinearLinkToken(`${fakePayload}.${token.slice(dotIndex + 1)}`)).toBeNull();
  });

  test('returns null for expired tokens', async () => {
    const realNow = Date.now;
    try {
      Date.now = () => 1_000_000_000_000;
      const token = await createLinearLinkToken({
        platformIntegrationId: PLATFORM_INTEGRATION_ID,
        organizationId: ORGANIZATION_ID,
      });
      // Jump 31 minutes forward — TTL is 30 minutes.
      Date.now = () => 1_000_000_000_000 + 31 * 60 * 1000;
      expect(await verifyLinearLinkToken(token)).toBeNull();
    } finally {
      Date.now = realNow;
    }
  });

  test('returns null when platformIntegrationId is missing', async () => {
    expect(
      await verifyLinearLinkToken(
        await createLinearLinkToken({ platformIntegrationId: '', organizationId: ORGANIZATION_ID })
      )
    ).toBeNull();
  });

  test('returns null when organizationId is missing', async () => {
    expect(
      await verifyLinearLinkToken(
        await createLinearLinkToken({
          platformIntegrationId: PLATFORM_INTEGRATION_ID,
          organizationId: '',
        })
      )
    ).toBeNull();
  });
});
