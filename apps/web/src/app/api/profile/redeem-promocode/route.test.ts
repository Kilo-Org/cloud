import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { redeemSelfServicePromoCode } from '@kilocode/web-shared/lib/promotionalCredits';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/promotionalCredits', () => ({
  redeemSelfServicePromoCode: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedRedeemSelfServicePromoCode = jest.mocked(redeemSelfServicePromoCode);

const USER = { id: 'user-1' } as never;
const ROUTE_URL = 'https://app.kilo.ai/api/profile/redeem-promocode';

function makeRequest(body?: string) {
  return new NextRequest(ROUTE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body } : {}),
  });
}

describe('POST /api/profile/redeem-promocode', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: USER,
      authFailedResponse: null,
    } as never);
  });

  it('returns 400 for malformed JSON', async () => {
    const response = await POST(makeRequest('{not-json'));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid JSON in request body' });
    expect(mockedRedeemSelfServicePromoCode).not.toHaveBeenCalled();
  });

  it.each([
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', '"promo"'],
    ['a number', '42'],
    ['a boolean', 'true'],
    ['an object without credit_category', '{}'],
    ['a non-string credit_category', '{"credit_category":42}'],
  ])('returns 400 for valid JSON that is %s', async (_label, body) => {
    const response = await POST(makeRequest(body));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Promotional code is required' });
    expect(mockedRedeemSelfServicePromoCode).not.toHaveBeenCalled();
  });

  it('redeems a valid promo code', async () => {
    mockedRedeemSelfServicePromoCode.mockResolvedValue({
      success: true,
      message: 'Redeemed',
      creditAmount: 100,
      expiryDate: '2027-02-01T00:00:00.000Z',
    } as never);

    const response = await POST(makeRequest(JSON.stringify({ credit_category: 'promo-1' })));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'Redeemed',
      creditAmount: 100,
      expiryDate: '2027-02-01T00:00:00.000Z',
    });
    expect(mockedRedeemSelfServicePromoCode).toHaveBeenCalledWith(USER, 'promo-1');
  });
});
