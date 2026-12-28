import { NextRequest, NextResponse } from 'next/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';

declare const request: {
  url: string;
  nextUrl: { origin: string; pathname: string; searchParams: URLSearchParams; clone(): unknown };
};
declare const successPath: string;
declare const callbackUrl: string | null;
declare const externalUrl: URL;
declare const headers: Headers;
declare const response: Response;

export function relativeTarget(): Response {
  return NextResponse.redirect('/users/sign_in');
}

export function configuredOrigin(): Response {
  return NextResponse.redirect(new URL('/users/sign_in', APP_URL));
}

export function configuredVariable(): Response {
  const target = new URL(successPath, APP_URL);
  target.searchParams.set('callbackPath', '/profile');
  return NextResponse.redirect(target);
}

export function externalTarget(): Response {
  return Response.redirect(new URL('https://developers.example.com/path'));
}

export function externalVariable(): Response {
  const target = new URL('https://developers.example.com/path');
  return NextResponse.redirect(target);
}

export function readsRequestUrlForQuery(): URLSearchParams {
  const { searchParams } = new URL(request.url);
  return searchParams;
}

export function comparesIncomingPath(): boolean {
  return new URL(callbackUrl ?? '/', request.nextUrl.origin).pathname === '/profile';
}

export function readsIncomingOrigin(): boolean {
  return new URL(request.url).origin === request.nextUrl.origin;
}

export function readsLocationHeader(): string | null {
  const location = response.headers.get('location');
  if (location === null) return null;
  return new URL(location, request.url).pathname;
}

export function rebuildsRequestPath(): NextRequest {
  const url = request.nextUrl.clone();
  url.pathname = '/api/auth/callback';
  return new NextRequest(url, request);
}

export function relativeHeaders(): Response {
  const locationHeaders = new Headers({ Location: '/relative/path' });
  const responseHeaders = new Headers();
  responseHeaders.set('Location', '/relative/path');
  responseHeaders.append('location', externalUrl.toString());
  const init = { headers: { Location: new URL('/path', APP_URL).toString() } };
  return new Response(null, { status: 302, headers: locationHeaders ?? responseHeaders ?? init });
}

export function clonesAliasedBase(): Response {
  const base = request.nextUrl.origin;
  const parsed = new URL(base);
  const { pathname } = parsed;
  return NextResponse.redirect(new URL(pathname, APP_URL));
}

export function appOriginFromConfiguredUrl(): Response {
  const configured = new URL('/base', APP_URL);
  return NextResponse.redirect(new URL('/child', configured.origin));
}

export function computedNonLocationHeader(): Response {
  const location = 'X-Custom-Trace';
  const headers = { [location]: new URL('/dashboard', request.url).toString() };
  return new Response(null, { status: 302, headers });
}

export function destructuredPathnameLocationHeader(): void {
  const { pathname } = new URL(request.url);
  headers.set('Location', pathname);
}

export function guardedRelativeRedirect(): Response {
  return NextResponse.redirect(request.nextUrl.origin && '/sign-in');
}

export function payloadWithLocationField(): Response {
  const payload = { location: request.nextUrl.origin };
  return NextResponse.json(payload);
}

export function inlinePayloadWithLocationField(): Response {
  return NextResponse.json({ location: request.nextUrl.origin });
}

export function memberExpressionNonLocationHeader(): Response {
  const init: ResponseInit = {};
  init.headers = { 'X-Custom-Trace': request.url };
  return new Response(null, { status: 302, headers: init.headers });
}

export function deepRelativeAliasChain(): Response {
  const a0 = '/dashboard';
  const a1 = a0 + a0;
  const a2 = a1 + a1;
  const a3 = a2 + a2;
  const a4 = a3 + a3;
  const a5 = a4 + a4;
  const a6 = a5 + a5;
  const a7 = a6 + a6;
  const a8 = a7 + a7;
  const a9 = a8 + a8;
  const a10 = a9 + a9;
  const a11 = a10 + a10;
  const a12 = a11 + a11;
  const a13 = a12 + a12;
  const a14 = a13 + a13;
  const a15 = a14 + a14;
  const a16 = a15 + a15;
  const a17 = a16 + a16;
  const a18 = a17 + a17;
  const a19 = a18 + a18;
  const a20 = a19 + a19;
  const a21 = a20 + a20;
  const a22 = a21 + a21;
  const a23 = a22 + a22;
  const a24 = a23 + a23;
  const a25 = a24 + a24;
  const a26 = a25 + a25;
  const a27 = a26 + a26;
  const a28 = a27 + a27;
  const a29 = a28 + a28;
  const a30 = a29 + a29;
  return NextResponse.redirect(a30);
}

export function destructuredPathnameRedirect(): Response {
  const { pathname } = new URL(request.url);
  return NextResponse.redirect(pathname);
}

export function deepAliasChainWithCyclicBinding(): Response {
  const a0 = successPath && a0;
  const a1 = a0 + a0;
  const a2 = a1 + a1;
  const a3 = a2 + a2;
  const a4 = a3 + a3;
  const a5 = a4 + a4;
  const a6 = a5 + a5;
  const a7 = a6 + a6;
  const a8 = a7 + a7;
  const a9 = a8 + a8;
  const a10 = a9 + a9;
  const a11 = a10 + a10;
  const a12 = a11 + a11;
  const a13 = a12 + a12;
  const a14 = a13 + a13;
  const a15 = a14 + a14;
  const a16 = a15 + a15;
  const a17 = a16 + a16;
  const a18 = a17 + a17;
  const a19 = a18 + a18;
  const a20 = a19 + a19;
  const a21 = a20 + a20;
  const a22 = a21 + a21;
  const a23 = a22 + a22;
  const a24 = a23 + a23;
  const a25 = a24 + a24;
  const a26 = a25 + a25;
  const a27 = a26 + a26;
  const a28 = a27 + a27;
  const a29 = a28 + a28;
  const a30 = a29 + a29;
  return NextResponse.redirect(a30);
}
