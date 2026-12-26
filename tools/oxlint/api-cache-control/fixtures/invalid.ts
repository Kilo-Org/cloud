declare const token: string;
declare const apiToken: string;
declare const accessToken: string;
declare const refreshToken: string;
declare const externalHeaders: Record<string, string>;
declare function signStreamTicket(input: { userId: string }): Promise<unknown>;
declare function mintUtsEntryTicket(input: Record<string, unknown>): Promise<unknown>;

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
}
