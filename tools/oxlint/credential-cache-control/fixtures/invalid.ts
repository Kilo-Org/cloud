import { NextResponse } from 'next/server';

declare const extraHeaders: Record<string, string>;

const noStoreHeaders = { 'Cache-Control': 'no-store' };
const publicHeaders = { 'Cache-Control': 'public, max-age=60' };
const credentialFields = { apiKey: 'secret-value' };
const localCredentialPayload = { ticket: 'ticket-value', expiresIn: 60 };
const localPublicInit = { status: 200, headers: { 'Cache-Control': 'public' } };
const credentialKey = 'token';
const cacheControlKey = 'Cache-Control';
const publicDirective = 'public, max-age=60';
const noStoreInit = { status: 200, headers: { 'Cache-Control': 'no-store' } };

export function missingInit(token: string) {
  return NextResponse.json({ token }); // reported
}

export function missingHeaders(accessToken: string) {
  return Response.json({ accessToken }, { status: 200 }); // reported
}

export function cacheControlOnlyPublic(refreshToken: string) {
  return NextResponse.json(
    // reported
    { refreshToken },
    { headers: { 'Cache-Control': 'public, max-age=60' } }
  );
}

export function lookalikeDirective(clientSecret: string) {
  return NextResponse.json(
    // reported
    { clientSecret },
    { headers: { 'Cache-Control': 'no-storex' } }
  );
}

export function wrongHeaderName(apiKey: string) {
  return NextResponse.json(
    // reported
    { apiKey },
    { headers: { 'X-Cache-Control': 'no-store' } }
  );
}

export function laterSpreadOverride(password: string) {
  return NextResponse.json(
    // reported
    { password },
    { headers: { ...noStoreHeaders, ...publicHeaders } }
  );
}

export function unknownSpreadOverride(secret: string) {
  return NextResponse.json(
    // reported
    { secret },
    { headers: { 'Cache-Control': 'no-store', ...extraHeaders } }
  );
}

export function localInitOverride(privateKey: string) {
  return NextResponse.json({ privateKey }, localPublicInit); // reported
}

export function localCredentialPayloadMissingHeaders() {
  return NextResponse.json(localCredentialPayload); // reported
}

export function payloadSpreadMissingHeaders() {
  return NextResponse.json({ ...credentialFields }); // reported
}

export function conditionalInitMissingNoStore(sessionToken: string, ok: boolean) {
  return NextResponse.json(
    // reported
    { sessionToken },
    ok
      ? { headers: { 'Cache-Control': 'no-store' } }
      : { headers: { 'Cache-Control': 'max-age=60' } }
  );
}

export function responseVariableMissingHeaders(idToken: string) {
  const response = NextResponse.json({ idToken }); // reported
  return response;
}

export function responseVariableWrongHeader(authToken: string) {
  const response = Response.json({ authToken }); // reported
  response.headers.set('Cache-Control', 'max-age=60');
  return response;
}

export function responseVariableHeaderAfterReturn(verificationToken: string) {
  const response = NextResponse.json({ verificationToken }); // reported
  return response;
  response.headers.set('Cache-Control', 'no-store');
}

export function responseVariableEarlyReturn(session_token: string, ok: boolean) {
  const response = NextResponse.json({ session_token }); // reported
  if (ok) return response;
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export function spreadInitWithoutHeaders(token: string) {
  const statusOnlyInit = { status: 201 };
  return NextResponse.json({ token }, { ...statusOnlyInit }); // reported
}

export function computedCredentialKey() {
  return NextResponse.json({ [credentialKey]: 'value' }); // reported
}

export function computedHeaderOverride(token: string) {
  return NextResponse.json(
    // reported
    { token },
    { headers: { 'Cache-Control': 'no-store', [cacheControlKey]: publicDirective } }
  );
}

export function negatedNoStoreDirective(token: string) {
  return NextResponse.json(
    // reported
    { token },
    { headers: { 'Cache-Control': 'no-store=false' } }
  );
}

export function headerDeletedAfterInit(token: string) {
  const response = NextResponse.json({ token }, noStoreInit); // reported
  response.headers.delete('Cache-Control');
  return response;
}

export function nestedHeaderOverrideAfterInit(token: string, ok: boolean) {
  const response = NextResponse.json({ token }, noStoreInit); // reported
  if (ok) {
    response.headers.set('Cache-Control', 'public');
  }
  return response;
}

export function conditionalHeaderDelete(token: string, ok: boolean) {
  const response = NextResponse.json({ token }); // reported
  response.headers.set('Cache-Control', 'no-store');
  if (ok) response.headers.delete('cache-control');
  return response;
}

export function unresolvedComputedHeaderOverride(token: string, dynamicKey: string) {
  return NextResponse.json(
    // reported
    { token },
    { headers: { 'Cache-Control': 'no-store', [dynamicKey]: publicDirective } }
  );
}

export function unresolvedComputedInitOverride(token: string, dynamicKey: string) {
  return NextResponse.json(
    // reported
    { token },
    {
      headers: { 'Cache-Control': 'no-store' },
      [dynamicKey]: { headers: { 'Cache-Control': publicDirective } },
    }
  );
}

export function unresolvedComputedCredentialKey(dynamicKey: string) {
  return NextResponse.json({ [dynamicKey]: 'value' }); // reported
}

export function nestedCredentialPayloadMissingHeaders() {
  return NextResponse.json(
    // reported
    { error: 'DIFFERENT-OAUTH', pendingLink: { token: 'pending-link-secret' } },
    { status: 403 }
  );
}

export function headerAppendAfterInit(token: string) {
  const response = NextResponse.json({ token }, noStoreInit); // reported
  response.headers.append('Cache-Control', 'public');
  return response;
}

export function dynamicHeaderSetAfterInit(token: string, headerName: string) {
  const response = NextResponse.json({ token }, noStoreInit); // reported
  response.headers.set(headerName, publicDirective);
  return response;
}

export function dynamicHeaderDeleteAfterInit(token: string, headerName: string) {
  const response = NextResponse.json({ token }, noStoreInit); // reported
  response.headers.delete(headerName);
  return response;
}

export function conditionalEarlyReturnBeforeNoStore(token: string, ok: boolean, flag: boolean) {
  const response = NextResponse.json({ token }); // reported
  if (ok) {
    return flag ? response : NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export function mutableResponseOverwritten(token: string) {
  let response = NextResponse.json({ token }, noStoreInit); // reported
  response.headers.set('Cache-Control', 'public');
  return response;
}

export function aliasResponseOverwritten(token: string) {
  const response = NextResponse.json({ token }, noStoreInit); // reported
  const alias = response;
  alias.headers.set('Cache-Control', 'public');
  return alias;
}

export function mutableVarResponseOverwritten(token: string) {
  var response = NextResponse.json({ token }, noStoreInit); // reported
  response.headers.set('Cache-Control', 'public');
  return response;
}

export function initNoStorePassedToConsumer(token: string, consume: (response: Response) => void) {
  consume(NextResponse.json({ token }, noStoreInit)); // reported
}
