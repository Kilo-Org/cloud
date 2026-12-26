declare const token: string;
declare const refreshToken: string;
declare const credentialId: string;
declare const challengeId: string;
declare const options: Record<string, unknown>;
declare const cond: boolean;
declare function signStreamTicket(input: Record<string, unknown>): Promise<unknown>;

const NO_STORE = { 'Cache-Control': 'no-store' };
const NO_STORE_INIT = { status: 200, headers: NO_STORE };
const localBody = { token };
const baseHeaders = { 'X-Trace': '1' };

export async function validCases() {
  NextResponse.json({ error: 'Invalid turnstile token' });
  NextResponse.json({ error: 'token expired' });
  NextResponse.json({ credentialId, challengeId, options });
  NextResponse.json({ status: 'ok' });
  NextResponse.json({ tokenCount: 1 });
  NextResponse.json(cond ? { error: 'a' } : { status: 'ok' });
  NextResponse.json({ token }, { headers: { 'Cache-Control': 'no-store' } });
  NextResponse.json({ token }, { headers: { 'cache-control': 'No-Store' } });
  NextResponse.json(
    {
      token,
    },
    { headers: { 'CACHE-CONTROL': 'private, max-age=0, no-store' } }
  );
  NextResponse.json({ token }, { headers: NO_STORE });
  NextResponse.json({ token }, NO_STORE_INIT);
  NextResponse.json(
    { token },
    { status: 200, headers: { ...baseHeaders, 'Cache-Control': 'no-store' } }
  );
  NextResponse.json({ token }, { headers: { ...{ 'Cache-Control': 'no-store' }, ...baseHeaders } });
  NextResponse.json({ token }, { headers: new Headers({ 'Cache-Control': 'no-store' }) });
  NextResponse.json({ token }, { headers: new Headers([['cache-control', 'no-store']]) });
  NextResponse.json({ token }, { headers: [['Cache-Control', 'no-store']] });
  NextResponse.json(
    { token },
    { headers: cond ? { 'Cache-Control': 'no-store' } : { 'Cache-Control': 'no-store, private' } }
  );
  NextResponse.json({ token }, { headers: { 'Cache-Control': cond ? 'no-store' : 'No-Store' } });
  NextResponse.json(await signStreamTicket({ userId: 'u' }), {
    headers: { 'Cache-Control': 'no-store' },
  });
  NextResponse.json(localBody, { headers: { 'Cache-Control': 'no-store' } });
  NextResponse.json({ ...localBody }, { headers: { 'Cache-Control': 'no-store' } });
  Response.json({ refreshToken }, { headers: { 'Cache-Control': 'no-store' } });
  NextResponse.json({ token }, { headers: { 'Cache-Control': `no-store` } });
}
