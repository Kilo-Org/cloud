declare const NextResponse: {
  json(body: unknown, init?: { status?: number; headers?: unknown }): Response;
};
declare const Response: { json(body: unknown, init?: { headers?: unknown }): Response };
declare const signStreamTicket: (input: unknown) => Promise<unknown>;
declare const mintUtsEntryTicket: (input: unknown) => Promise<unknown>;
declare const verifyAuthentication: (input: unknown) => Promise<{ ticket: string }>;
declare const generateAccessCode: (input: unknown) => Promise<{ code: string; expiresAt: Date }>;
declare const generateSignedUploadUrl: (
  input: unknown
) => Promise<{ signedUrl: string; key: string }>;
declare const unknownHeaders: Record<string, string>;
declare const unknownOptions: Record<string, unknown>;
declare const tokenValue: string;
declare const dynamicKey: string;
declare const keyHolder: { k: string };
declare const flag: boolean;

export async function missingCacheControl() {
  const v = tokenValue;
  const weakHeaders = { 'Cache-Control': 'private' };
  return NextResponse.json({ token: v }); // reported
  return NextResponse.json({ refreshToken: v }, { status: 200 }); // reported
  return Response.json({ accessToken: v }); // reported
  return NextResponse.json({ idToken: v }, { headers: { 'Cache-Control': 'public' } }); // reported
  return NextResponse.json({ apiKey: v }, { headers: { 'Cache-Control': 'public' } }); // reported
  return NextResponse.json({ clientSecret: v }, { headers: weakHeaders }); // reported
  return NextResponse.json({ sessionToken: v }, { headers: { 'X-Test': '1' } }); // reported
  return NextResponse.json({ authorization: v }, { headers: {} }); // reported
  return NextResponse.json({ ticket: v }); // reported
  return NextResponse.json({ streamTicket: v }); // reported
  return NextResponse.json({ widgetToken: v }); // reported
  return NextResponse.json({ pendingLink: { token: v } }); // reported
  return NextResponse.json({ data: { nested: { refreshToken: v } } }); // reported
  return NextResponse.json(await signStreamTicket({})); // reported
  return NextResponse.json(await mintUtsEntryTicket({})); // reported
}

export async function weakHeaderShapes() {
  const headersWithoutCache = { 'X-Other': 'value' };
  const overriddenHeaders = { 'Cache-Control': 'no-store', ...unknownHeaders };
  const weakHeader = { 'Cache-Control': 'no-cache' };
  const weakEntries = [['Cache-Control', 'max-age=0']];
  const payload = { token: tokenValue };
  const v = tokenValue;
  return NextResponse.json({ token: v }, { headers: headersWithoutCache }); // reported
  return NextResponse.json({ token: v }, { headers: overriddenHeaders }); // reported
  return NextResponse.json({ token: v }, { headers: new Headers(weakHeader) }); // reported
  return NextResponse.json({ token: v }, { headers: new Headers(weakEntries) }); // reported
  return NextResponse.json(payload); // reported
}

export function computedKeysAndReassignedBindings() {
  const v = tokenValue;
  const cacheControlKey = 'Cache-Control';
  const headersKey = 'headers';
  const tokenKey = 'token';
  let cacheControlValue = 'no-store';
  cacheControlValue = 'public';
  let headers = { 'Cache-Control': 'no-store' };
  headers = {};
  let options = { headers: { 'Cache-Control': 'no-store' } };
  options = { headers: {} };
  const computedOverride = { 'Cache-Control': 'no-store', [cacheControlKey]: 'public' };
  const memberKeyOverride = { 'Cache-Control': 'no-store', [keyHolder.k]: 'public' };
  const dynamicKeyOverride = { 'Cache-Control': 'no-store', [dynamicKey]: {} };
  const constantOptionsOverride = { headers: { 'Cache-Control': 'no-store' }, [headersKey]: {} };
  const reassignedValueHeaders = { 'Cache-Control': cacheControlValue };
  const malformedHeader = { 'Cache-Control': 'no-store=public' };
  const tokenKeyPayload = { [tokenKey]: v };
  const publicHeader = { 'Cache-Control': 'public' };
  return NextResponse.json({ token: v }, { headers: computedOverride }); // reported
  return NextResponse.json({ token: v }, { headers: memberKeyOverride }); // reported
  return NextResponse.json({ token: v }, { headers: dynamicKeyOverride }); // reported
  return NextResponse.json({ token: v }, constantOptionsOverride); // reported
  return NextResponse.json({ token: v }, { headers: reassignedValueHeaders }); // reported
  return NextResponse.json({ token: v }, { headers }); // reported
  return NextResponse.json({ token: v }, options); // reported
  return NextResponse.json(tokenKeyPayload, { headers: publicHeader }); // reported
  return NextResponse.json({ token: v }, { headers: malformedHeader }); // reported
}

export async function reviewedCredentialRecognition() {
  const v = tokenValue;
  const { code, expiresAt } = await generateAccessCode('user');
  const { signedUrl } = await generateSignedUploadUrl({});
  const expiresIn = Math.floor((expiresAt.getTime() - Date.now()) / 1000);
  return NextResponse.json(await verifyAuthentication({})); // reported
  return NextResponse.json({ code, expiresIn }); // reported
  return NextResponse.json({ signed_url: signedUrl }); // reported
}

export function nestedUnknownAndComputedOverrides() {
  const v = tokenValue;
  const noStore = { 'Cache-Control': 'no-store' };
  const innerHeaders = { ...unknownHeaders };
  const innerComputedHeaders = { [dynamicKey]: 'public' };
  const innerOptions = { ...unknownOptions };
  const innerComputedOptions = { [dynamicKey]: 'public' };
  const headersA = { ...noStore, ...innerHeaders };
  const headersB = { ...noStore, ...innerComputedHeaders };
  const optionsA = { headers: noStore, ...innerOptions };
  const optionsB = { headers: noStore, ...innerComputedOptions };
  return NextResponse.json({ token: v }, { headers: headersA }); // reported
  return NextResponse.json({ token: v }, { headers: headersB }); // reported
  return NextResponse.json({ token: v }, optionsA); // reported
  return NextResponse.json({ token: v }, optionsB); // reported
}

export function computedCredentialKeyAfterValue() {
  const tokenKey = 'token';
  return NextResponse.json({ label: tokenKey, [tokenKey]: 'secret' }); // reported
}

export async function destructuredCredentialFromVariable() {
  const result = await generateAccessCode('user');
  const { code } = result;
  return NextResponse.json({ code }); // reported
}

export function destructuredCredentialAlias() {
  const { token: value } = { token: 'secret' };
  const { ticket: ticketValue = 'secret' } = { ticket: 'secret' };
  return NextResponse.json({ value }); // reported
  return NextResponse.json({ ticketValue }); // reported
}

export function destructuredHeaderBinding() {
  const v = tokenValue;
  const { foo: headers } = {
    'Cache-Control': 'no-store',
    foo: { 'Cache-Control': 'public' },
  };
  return NextResponse.json({ token: v }, { headers }); // reported
}
