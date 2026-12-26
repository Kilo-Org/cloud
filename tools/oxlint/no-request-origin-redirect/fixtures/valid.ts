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
