declare const NextResponse: {
  json(body: unknown, init?: { status?: number; headers?: unknown }): Response;
};
declare const Response: { json(body: unknown, init?: { headers?: unknown }): Response };
declare const signStreamTicket: (input: unknown) => Promise<unknown>;
declare const mintUtsEntryTicket: (input: unknown) => Promise<unknown>;
declare const tokenValue: string;
declare const otherHeaders: Record<string, string>;
declare const buildStatus: () => { ok: boolean };
declare const flag: boolean;

const baseHeaders = { 'Cache-Control': 'no-store' };
const lowercaseHeaders = { 'cache-control': 'NO-STORE' };
const responseHeaders = { ...otherHeaders, 'Cache-Control': 'no-store' };

export async function validCacheControl() {
  return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  return NextResponse.json({ status: 'ok' }, { headers: { 'X-Request-Id': '1' } });
  return NextResponse.json({ token: tokenValue }, { headers: { 'Cache-Control': 'no-store' } });
  return NextResponse.json(
    { refreshToken: tokenValue },
    { status: 200, headers: { 'cache-control': 'NO-STORE' } }
  );
  return NextResponse.json({ accessToken: tokenValue }, { headers: baseHeaders });
  return NextResponse.json({ idToken: tokenValue }, { headers: lowercaseHeaders });
  return NextResponse.json(
    { apiKey: tokenValue },
    {
      headers: { ...otherHeaders, 'Cache-Control': 'no-store' },
    }
  );
  return NextResponse.json({ clientSecret: tokenValue }, { headers: responseHeaders });
  return NextResponse.json(
    { sessionToken: tokenValue },
    { headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate' } }
  );
  return NextResponse.json(
    { token: tokenValue },
    { headers: new Headers({ 'Cache-Control': 'no-store' }) }
  );
  return NextResponse.json(
    { token: tokenValue },
    { headers: new Headers([['Cache-Control', 'no-store']]) }
  );
  const options = { status: 200, headers: { 'Cache-Control': 'no-store' } };
  return NextResponse.json({ token: tokenValue }, options);
  return NextResponse.json(
    { pendingLink: { token: tokenValue } },
    { status: 403, headers: { 'Cache-Control': 'no-store' } }
  );
  return Response.json({ ticket: tokenValue }, { headers: baseHeaders });
  return NextResponse.json(await signStreamTicket({}), {
    headers: { 'Cache-Control': 'no-store' },
  });
  return NextResponse.json(await mintUtsEntryTicket({}), {
    headers: { 'Cache-Control': 'no-store' },
  });
  return NextResponse.json(
    { token: tokenValue },
    {
      headers: flag ? { 'Cache-Control': 'no-store' } : { 'cache-control': 'no-store' },
    }
  );
  return NextResponse.json(
    { token: tokenValue },
    {
      headers: { ...otherHeaders, 'Cache-Control': 'no-store' },
    }
  );
  return NextResponse.json({ error: 'token expired' });
  return NextResponse.json({ message: 'ticket created' });
  return NextResponse.json(buildStatus());
}

export function hoistedHeaders() {
  return NextResponse.json({ token: tokenValue }, { headers: baseHeaders });
}

export function computedConstantKeys() {
  const cacheControlKey = 'Cache-Control';
  const headersKey = 'headers';
  return NextResponse.json({ token: tokenValue }, { headers: { [cacheControlKey]: 'no-store' } });
  return NextResponse.json(
    { token: tokenValue },
    { [headersKey]: { [cacheControlKey]: 'no-store' } }
  );
  return Response.json({ ['ticket']: tokenValue }, { headers: { ['Cache-Control']: 'no-store' } });
}

export function conditionalDirectivesAndOptions() {
  return NextResponse.json(
    { token: tokenValue },
    {
      headers: flag ? { 'Cache-Control': 'no-store, private' } : { 'Cache-Control': 'no-store' },
    }
  );
  const noHeadersOptions = flag ? { status: 200 } : { status: 201 };
  return NextResponse.json(
    { token: tokenValue },
    { headers: { 'Cache-Control': 'no-store' }, ...noHeadersOptions }
  );
}

export function destructuredNonCredentialBinding() {
  const { label } = { token: tokenValue, label: 'ok' };
  return NextResponse.json({ label });
}

export function destructuredNonCredentialFromVariable() {
  const payload = { token: tokenValue, label: 'ok' };
  const { label } = payload;
  return NextResponse.json({ label });
}
