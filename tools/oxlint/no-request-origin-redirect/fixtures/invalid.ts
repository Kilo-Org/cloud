import { NextResponse } from 'next/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';

declare const request: {
  url: string;
  nextUrl: { origin: string; pathname: string; searchParams: URLSearchParams; clone(): unknown };
};
declare const req: {
  url: string;
  nextUrl: { origin: string };
};
declare const headers: Headers;
declare const responseHeaders: Headers;
declare const path: string;

export function inlineRequestUrl(): Response {
  return NextResponse.redirect(new URL('/users/sign_in', request.url)); // reported
}

export function inlineRequestNextUrlOrigin(): Response {
  return NextResponse.redirect(new URL('/users/sign_in', request.nextUrl.origin)); // reported
}

export function inlineReqUrl(): Response {
  return Response.redirect(new URL('/users/sign_in', req.url)); // reported
}

export function inlineReqNextUrlOrigin(): Response {
  return Response.redirect(new URL('/users/sign_in', req.nextUrl.origin)); // reported
}

export function inlineRequestNextUrl(): Response {
  return NextResponse.redirect(new URL('/users/sign_in', request.nextUrl)); // reported
}

export function variableBinding(): Response {
  const signInUrl = new URL('/users/sign_in', request.url);
  signInUrl.searchParams.set('callbackPath', request.nextUrl.pathname);
  return NextResponse.redirect(signInUrl); // reported
}

export function variableBase(): Response {
  const base = request.nextUrl.origin;
  return NextResponse.redirect(new URL('/users/sign_in', base)); // reported
}

export function parsedRequestOrigin(): Response {
  const origin = new URL(request.url).origin;
  return NextResponse.redirect(new URL('/users/sign_in', origin)); // reported
}

export function toStringUrl(): Response {
  const target = new URL('/dashboard', request.nextUrl.origin);
  return NextResponse.redirect(target.toString()); // reported
}

export function hrefUrl(): Response {
  const target = new URL('/dashboard', request.url);
  return NextResponse.redirect(target.href); // reported
}

export function clonedRequestNextUrl(): Response {
  const target = request.nextUrl.clone() as { origin: string };
  return NextResponse.redirect(new URL(path, target.origin)); // reported
}

export function locationHeaderObject(): Response {
  const headers = { Location: new URL('/dashboard', request.url).toString() }; // reported
  return new Response(null, { status: 302, headers });
}

export function lowercaseLocationHeaderObject(): Response {
  const headers = { location: new URL('/dashboard', request.nextUrl.origin).href }; // reported
  return new Response(null, { status: 302, headers });
}

export function templateLocationHeader(): Response {
  const origin = new URL(request.url).origin;
  const locations = { LOCATION: `${origin}/dashboard` }; // reported
  return new Response(null, { status: 302, headers: locations });
}

export function headersSetter(): void {
  headers.set('Location', new URL('/dashboard', request.url).toString()); // reported
}

export function headersAppender(): void {
  responseHeaders.append('location', `${request.nextUrl.origin}/dashboard`); // reported
}

export function templateRedirect(): Response {
  return NextResponse.redirect(`${request.nextUrl.origin}/dashboard`); // reported
}

export function concatenatedRedirect(): Response {
  return NextResponse.redirect(request.url + '/dashboard'); // reported
}

export function computedLocationHeader(): Response {
  const LOCATION_HEADER = 'Location';
  const headers = { [LOCATION_HEADER]: new URL('/dashboard', request.url).toString() }; // reported
  return new Response(null, { status: 302, headers });
}

export function hrefBaseString(): Response {
  return NextResponse.redirect(new URL('/dashboard', new URL(request.url).href)); // reported
}

export function parsedUrlToStringBase(): Response {
  const parsed = new URL(request.url);
  return NextResponse.redirect(new URL('/dashboard', parsed.toString())); // reported
}

export function requestUrlInFirstArgument(): Response {
  return NextResponse.redirect(new URL(request.url, APP_URL)); // reported
}

export function toJsonRedirect(): Response {
  const target = new URL('/dashboard', request.url);
  return NextResponse.redirect(target.toJSON()); // reported
}

export function clonesRequestNextUrl(): Response {
  return NextResponse.redirect(request.nextUrl.clone()); // reported
}

export function clonedNextUrlAsBase(): Response {
  return NextResponse.redirect(new URL('/dashboard', request.nextUrl.clone())); // reported
}

export function requestUrlToStringRedirect(): Response {
  return NextResponse.redirect(request.url.toString()); // reported
}

export function originToStringHeader(): void {
  const origin = request.nextUrl.origin;
  headers.set('Location', origin.toString()); // reported
}

export function templateUrlBase(): Response {
  return NextResponse.redirect(new URL(`${request.nextUrl.origin}/dashboard`)); // reported
}

export function conditionalOriginBase(): Response {
  return NextResponse.redirect(
    new URL('/dashboard', path ? request.nextUrl.origin : APP_URL) // reported
  );
}

export function constLocationHeaderSetter(): void {
  const LOCATION_HEADER = 'Location';
  headers.set(LOCATION_HEADER, request.url); // reported
}

export function concatenatedOriginBase(): Response {
  return NextResponse.redirect(new URL('/dashboard', request.nextUrl.origin + '')); // reported
}

export function logicalOriginBase(): Response {
  return NextResponse.redirect(
    new URL('/dashboard', request.nextUrl.origin || APP_URL) // reported
  );
}

export function assignedLocationHeaderObject(): Response {
  let init: Record<string, string>;
  init = { Location: request.url }; // reported
  return new Response(null, { status: 302, headers: init });
}

export function typeAssertedHeadersObject(): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: request.url } as HeadersInit, // reported
  });
}

export function typeAssertedHeadersArgument(): Headers {
  return new Headers({
    Location: request.url, // reported
  } as HeadersInit);
}

export function satisfiesHeadersObject(): Response {
  const init = {
    Location: request.url, // reported
  } satisfies Record<string, string>;
  return new Response(null, { status: 302, headers: init });
}

export function typeAssertedHeaderVariable(): Response {
  const init = { Location: request.url }; // reported
  return new Response(null, { status: 302, headers: init as HeadersInit });
}

export function nonNullHeaderVariable(): Response {
  const init = { Location: request.url }; // reported
  return new Response(null, { status: 302, headers: init! as HeadersInit });
}

export function memberExpressionLocationHeader(): Response {
  const init: ResponseInit = {};
  init.headers = { Location: request.url }; // reported
  return new Response(null, { status: 302, headers: init.headers });
}

export function memberExpressionAliasedLocationHeader(): Response {
  const extra = { Location: request.url }; // reported
  const init: ResponseInit = {};
  init.headers = extra;
  return new Response(null, { status: 302, headers: init.headers });
}
