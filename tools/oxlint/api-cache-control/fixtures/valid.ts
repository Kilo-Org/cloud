declare const token: string;
declare const refreshToken: string;
declare const credentialId: string;
declare const challengeId: string;
declare const options: Record<string, unknown>;
declare const error: { code: string };
declare const cond: boolean;
declare function signStreamTicket(input: Record<string, unknown>): Promise<unknown>;
declare function mintUtsEntryTicket(input: Record<string, unknown>): Promise<{ expiresAt: number }>;
declare function generateAccessCode(userId: string): Promise<{ code: string }>;

const NO_STORE = { 'Cache-Control': 'no-store' };
const NO_STORE_INIT = { status: 200, headers: NO_STORE };
const localBody = { token };
const baseHeaders = { 'X-Trace': '1' };
const CACHE_KEY = 'Cache-Control';
const HEADERS_KEY = 'headers';
const STATUS_KEY = 'status';
const CUSTOM_KEY = 'X-Custom';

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
  NextResponse.json({ token }, { headers: { [CACHE_KEY]: 'no-store' } });
  NextResponse.json({ token }, { [HEADERS_KEY]: { 'Cache-Control': 'no-store' } });
  NextResponse.json({ token }, { [HEADERS_KEY]: NO_STORE });
  NextResponse.json({ token }, { headers: { [CACHE_KEY]: 'no-store', [CUSTOM_KEY]: '1' } });
  NextResponse.json({ token }, { headers: { 'Cache-Control': 'no-store' }, [STATUS_KEY]: 200 });
  NextResponse.json({ token }, { headers: { 'Cache-Control': 'no-store', [CUSTOM_KEY]: '1' } });
  NextResponse.json(
    { signed_url: 'https://example.test/upload' },
    { headers: { 'Cache-Control': 'no-store' } }
  );
  NextResponse.json({ code: '123456' }, { headers: { 'Cache-Control': 'no-store' } });
  NextResponse.json(await generateAccessCode('u'), {
    headers: { 'Cache-Control': 'no-store' },
  });
  const { expiresAt } = await mintUtsEntryTicket({});
  NextResponse.json(expiresAt);
  NextResponse.json({ error: error.code });
  const credential = { credential_id: 'id' };
  NextResponse.json({ credentialId: credential.credential_id });
}
