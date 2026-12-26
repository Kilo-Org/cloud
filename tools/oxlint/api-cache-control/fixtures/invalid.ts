declare const token: string;
declare const apiToken: string;
declare const accessToken: string;
declare const refreshToken: string;
declare const externalHeaders: Record<string, string>;
declare const key: string;
const noStoreHeaders = { 'Cache-Control': 'no-store' };
const publicHeaders = { 'Cache-Control': 'public' };
declare function signStreamTicket(input: { userId: string }): Promise<{ response: unknown }>;
declare function mintUtsEntryTicket(input: Record<string, unknown>): Promise<unknown>;
declare function createToken(input: Record<string, unknown>): Promise<unknown>;
declare function signToken(input: Record<string, unknown>): Promise<unknown>;
declare function mintTicket(input: Record<string, unknown>): Promise<unknown>;
declare function createSecret(input: Record<string, unknown>): Promise<unknown>;
declare function createCredential(input: Record<string, unknown>): Promise<unknown>;
declare function createCredentials(input: Record<string, unknown>): Promise<unknown>;
declare function createApiKey(input: Record<string, unknown>): Promise<unknown>;
declare function generateApiKey(input: Record<string, unknown>): Promise<unknown>;
declare function generateAccessCode(userId: string): Promise<{ code: string; expiresAt: Date }>;
declare function createDeviceCode(input: Record<string, unknown>): Promise<unknown>;
declare function generateSignedUploadUrl(
  input: Record<string, unknown>
): Promise<{ signedUrl: string }>;

export async function invalidCases(cond: boolean) {
  const localBody = { token };
  const localPayload = { refreshToken };
  const otherHeaders = { 'X-Trace': '1' };
  const plainHeaders = { 'Content-Type': 'application/json' };
  const NO_CACHE = { 'Cache-Control': 'no-cache' };

  NextResponse.json({ token }); // reported
  NextResponse.json({ data: { nested: { token } } }); // reported
  NextResponse.json(cond ? { token } : { error: 'no' }); // reported
  NextResponse.json({ ...localBody }); // reported
  NextResponse.json(localPayload); // reported
  NextResponse.json(await signStreamTicket({ userId: 'u' })); // reported
  NextResponse.json({ apiToken }); // reported
  NextResponse.json({ refreshToken }, { status: 200 }); // reported
  NextResponse.json({ token }, { headers: { 'Cache-Control': 'no-cache' } }); // reported
  NextResponse.json({ token }, { headers: { 'X-Cache-Control': 'no-store' } }); // reported
  NextResponse.json({ token }, { headers: { 'Cache-Control': 'no-storeish' } }); // reported
  NextResponse.json({ token }, { headers: { 'Cache-Control': 'public, no-store=1' } }); // reported
  NextResponse.json(
    // reported
    { token },
    { headers: cond ? { 'Cache-Control': 'no-store' } : { 'X-Foo': '1' } }
  );
  NextResponse.json(
    // reported
    { token },
    { headers: { 'Cache-Control': cond ? 'no-store' : 'no-cache' } }
  );
  NextResponse.json({ token }, { headers: { ...otherHeaders } }); // reported
  NextResponse.json({ token }, { headers: plainHeaders }); // reported
  NextResponse.json({ token }, { headers: NO_CACHE }); // reported
  NextResponse.json(
    // reported
    { token },
    { headers: new Headers({ 'Content-Type': 'application/json' }) }
  );
  NextResponse.json({ token }, { headers: [['Cache-Control', 'no-cache']] }); // reported
  Response.json({ accessToken }); // reported
  NextResponse.json({ ['token']: token }); // reported
  NextResponse.json({ credentials: [] }); // reported
  NextResponse.json({ pendingLink: { token, provider: 'github' } }); // reported
  NextResponse.json(
    // reported
    { token },
    { headers: { ...{ 'Cache-Control': 'no-store' }, ...externalHeaders } }
  );
  NextResponse.json(
    // reported
    { token },
    { headers: { 'Cache-Control': 'no-store', ...{ 'Cache-Control': 'public' } } }
  );
  NextResponse.json(await mintUtsEntryTicket({})); // reported
  NextResponse.json(
    // reported
    { token },
    cond ? { headers: { 'Cache-Control': 'no-store' } } : { status: 200 }
  );
  NextResponse.json({ token }, { headers: new Headers() }); // reported
  NextResponse.json({ token }, { headers: [['Cache-Control']] }); // reported

  const issuance = await signStreamTicket({ userId: 'u' });
  NextResponse.json(issuance.response); // reported
  NextResponse.json(await createToken({})); // reported
  NextResponse.json(await signToken({})); // reported
  NextResponse.json(await mintTicket({})); // reported
  NextResponse.json(await createSecret({})); // reported
  NextResponse.json(await createCredential({})); // reported
  NextResponse.json(await createCredentials({})); // reported
  NextResponse.json(await createApiKey({})); // reported
  NextResponse.json(await generateApiKey({})); // reported
  NextResponse.json(await generateAccessCode('u')); // reported
  NextResponse.json(await createDeviceCode({})); // reported
  NextResponse.json(await generateSignedUploadUrl({})); // reported
  NextResponse.json({ signed_url: 'https://example.test/upload' }); // reported
  NextResponse.json({ signedUrl: 'https://example.test/upload' }); // reported
  NextResponse.json({ code: '123456' }); // reported
  NextResponse.json({ user_code: 'ABCD', device_code: 'secret' }); // reported
  NextResponse.json({ payload: await signStreamTicket({ userId: 'u' }) }); // reported
  NextResponse.json({ ...(await mintUtsEntryTicket({})) }); // reported
  const issued = await signStreamTicket({ userId: 'u' });
  NextResponse.json(cond ? { data: issued } : issued); // reported
  NextResponse.json(token); // reported
  NextResponse.json(accessToken); // reported
  const { code } = await generateAccessCode('u');
  NextResponse.json(code); // reported
  NextResponse.json(
    // reported
    { token },
    { headers: { 'Cache-Control': 'no-store', [key]: 'public' } }
  );
  NextResponse.json(
    // reported
    { token },
    { headers: noStoreHeaders, [key]: publicHeaders }
  );
}
