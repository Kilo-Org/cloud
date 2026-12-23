import { type NextFetchEvent, type NextMiddleware, NextResponse } from 'next/server';
import type { MiddlewareFactory } from '@/middleware/types';
import {
  PAYMENT_RETURN_URL_COOKIE_NAME,
  paymentReturnUrlCookieOptions,
} from '@/lib/payment-return-url-cookie';

const TOP_UP_SUCCESS_PATH = '/payments/topup/success';

export const withPaymentReturnUrlCookie: MiddlewareFactory = (nextMiddleware: NextMiddleware) => {
  return async (request, nextFetchEvent: NextFetchEvent) => {
    const result = await nextMiddleware(request, nextFetchEvent);
    const normalizedPath = request.nextUrl.pathname.replace(/\/+$/, '') || '/';
    if (normalizedPath !== TOP_UP_SUCCESS_PATH || !result) return result;
    if (!request.cookies.get(PAYMENT_RETURN_URL_COOKIE_NAME)) return result;

    const response =
      result instanceof NextResponse ? result : NextResponse.next({ headers: result.headers });
    response.cookies.set({
      name: PAYMENT_RETURN_URL_COOKIE_NAME,
      value: '',
      ...paymentReturnUrlCookieOptions(0),
    });
    return response;
  };
};
