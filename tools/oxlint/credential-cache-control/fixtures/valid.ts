import { NextResponse } from 'next/server';

declare const extraHeaders: Record<string, string>;

const responseHeaders = { 'Cache-Control': 'no-store' };
const baseHeaders = { 'Cache-Control': 'no-store' };
const requestHeaders = { 'X-Request-Id': 'request-1' };
const publicHeaders = { 'Cache-Control': 'public, max-age=60' };
const noStoreHeaders = { 'Cache-Control': 'no-store' };
const noStoreInit = { status: 200, headers: { 'Cache-Control': 'no-store' } };
const baseInit = { headers: { 'Cache-Control': 'no-store' } };
const noStoreValue = 'no-store';
const statusPayload = { ok: true };
const cacheControlKey = 'Cache-Control';
const countKey = 'count';
const composedHeadersA = { ...noStoreHeaders, 'X-A': '1' };
const composedHeadersB = { ...noStoreHeaders, 'X-B': '2' };
const composedInit = { ...noStoreInit, status: 200 };

export function inlineNoStore(token: string) {
  return NextResponse.json({ token }, { headers: { 'Cache-Control': 'no-store' } });
}

export function inlineCaseInsensitive(token: string) {
  return NextResponse.json({ token }, { headers: { 'cache-control': 'NO-STORE' } });
}

export function inlineDirectiveAmongOthers(token: string) {
  return NextResponse.json(
    { token },
    { headers: { 'Cache-Control': 'private, max-age=0, No-Store' } }
  );
}

export function localHeadersObject(token: string) {
  return NextResponse.json({ token }, { headers: responseHeaders });
}

export function localInitObject(token: string) {
  return NextResponse.json({ token }, noStoreInit);
}

export function spreadHeadersPreserveNoStore(token: string) {
  return NextResponse.json({ token }, { headers: { ...baseHeaders, ...requestHeaders } });
}

export function spreadLaterNoStoreWins(token: string) {
  return NextResponse.json({ token }, { headers: { ...publicHeaders, ...noStoreHeaders } });
}

export function spreadInitObject(token: string) {
  return NextResponse.json({ token }, { ...baseInit, status: 200 });
}

export function unknownSpreadThenExplicitNoStore(token: string) {
  return NextResponse.json(
    { token },
    { headers: { ...extraHeaders, 'Cache-Control': 'no-store' } }
  );
}

export function headersSetBeforeReturn(token: string) {
  const response = NextResponse.json({ token });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export function headersSetCaseAndDirective(token: string) {
  const response = Response.json({ token });
  response.headers.set('cache-control', 'max-age=0, No-Store');
  return response;
}

export function valueBinding(token: string) {
  return NextResponse.json({ token }, { headers: { 'Cache-Control': noStoreValue } });
}

export function computedCacheControlKey(token: string) {
  return NextResponse.json({ token }, { headers: { [cacheControlKey]: noStoreValue } });
}

export function computedNonCredentialKey() {
  return NextResponse.json({ [countKey]: 5 });
}

export function sharedSpreadHeaders(token: string) {
  return NextResponse.json({ token }, { headers: { ...composedHeadersA, ...composedHeadersB } });
}

export function repeatedSpreadHeaders(token: string) {
  return NextResponse.json({ token }, { headers: { ...noStoreHeaders, ...noStoreHeaders } });
}

export function sharedSpreadInit(token: string) {
  return NextResponse.json({ token }, { ...composedInit, ...composedInit });
}

export function conditionalInitBothNoStore(token: string, ok: boolean) {
  return NextResponse.json(
    { token },
    ok
      ? { headers: { 'Cache-Control': 'no-store' } }
      : { headers: { 'Cache-Control': 'max-age=0, no-store' } }
  );
}

export function statusResponse() {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}

export function publicMetadata() {
  return Response.json({ scopes: ['sessions.read'], version: 1 });
}

export function localPublicPayload() {
  return NextResponse.json(statusPayload);
}

export function nonCredentialSimilarKeys() {
  return NextResponse.json({ tokenCount: 5, secretName: 'public' });
}

export function conditionalValueBinding(token: string, flag: boolean) {
  const value = flag ? 'no-store' : 'no-store';
  return NextResponse.json({ token }, { headers: { 'Cache-Control': value } });
}

export function headersConstructor(token: string) {
  return NextResponse.json({ token }, { headers: new Headers({ 'Cache-Control': 'no-store' }) });
}

export function headersTupleArray(token: string) {
  return NextResponse.json({ token }, { headers: [['Cache-Control', 'no-store']] });
}

export function headersAppendBeforeReturn(token: string) {
  const response = NextResponse.json({ token });
  response.headers.append('Cache-Control', 'no-store');
  return response;
}

export function mutableResponseSetBeforeReturn(token: string) {
  let response = NextResponse.json({ token });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export function conditionalReturnAfterNoStore(token: string, ok: boolean) {
  const response = NextResponse.json({ token }, { headers: { 'Cache-Control': 'no-store' } });
  return ok ? response : Response.json({ error: 'Unauthorized' }, { status: 401 });
}

export function aliasReturnAfterNoStore(token: string) {
  const response = NextResponse.json({ token }, { headers: { 'Cache-Control': 'no-store' } });
  const alias = response;
  return alias;
}

export function nestedCredentialWithNoStore(token: string) {
  return NextResponse.json(
    { pendingLink: { token } },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

export function aliasSetBeforeReturn(token: string) {
  const response = NextResponse.json({ token });
  const alias = response;
  alias.headers.set('Cache-Control', 'no-store');
  return alias;
}

export function mutableAliasReturnAfterNoStore(token: string) {
  const response = NextResponse.json({ token }, { headers: { 'Cache-Control': 'no-store' } });
  let alias = response;
  return alias;
}

export function mutableVarResponseSetBeforeReturn(token: string) {
  var response = NextResponse.json({ token });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

const formatter = { json: (body: unknown) => Response.json(body) };
export function unrelatedJson(token: string) {
  return formatter.json({ token });
}
