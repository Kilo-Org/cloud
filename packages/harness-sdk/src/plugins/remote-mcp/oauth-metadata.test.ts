import { describe, expect, it } from 'vitest';
import { withAuthorizationEndpointValidation } from './credential.js';

const nonHttpEndpoint = ['java', 'script:alert(1)'].join('');
const metadataUrl = 'https://idp.example.test/.well-known/oauth-authorization-server';

const wrappedResponse = (makeResponse: () => Response) =>
  withAuthorizationEndpointValidation(async () => makeResponse());

const metadataWith = (authorizationEndpoint: unknown): Response =>
  Response.json({ authorization_endpoint: authorizationEndpoint });

const rejecting = (): ReturnType<typeof withAuthorizationEndpointValidation> =>
  withAuthorizationEndpointValidation(async () => metadataWith(nonHttpEndpoint));

describe('oauth metadata URL paths', () => {
  it.each([
    metadataUrl,
    `${metadataUrl}/tenant`,
    'https://idp.example.test/.well-known/openid-configuration',
    'https://idp.example.test/.well-known/openid-configuration/tenant',
    'https://idp.example.test/issuer/.well-known/openid-configuration',
  ])('rejects a non-HTTP endpoint advertised at %s', async url => {
    await expect(rejecting()(url)).rejects.toThrow(/http or https/iu);
  });

  it('accepts a metadata URL given as a URL object', async () => {
    await expect(rejecting()(new URL(metadataUrl))).rejects.toThrow(/http or https/iu);
  });

  it.each([
    'https://idp.example.test/mcp',
    'https://idp.example.test/issuer/.well-known/oauth-authorization-server',
    'not a url',
  ])('leaves responses from %s untouched', async url => {
    const response = metadataWith(nonHttpEndpoint);
    await expect(wrappedResponse(() => response)(url)).resolves.toBe(response);
  });
});

describe('oauth metadata response shapes', () => {
  it.each([
    () => new Response('not json', { headers: { 'content-type': 'application/json' } }),
    () => new Response('null', { headers: { 'content-type': 'application/json' } }),
    () => Response.json('value'),
    () => Response.json([]),
    () => Response.json({ issuer: 'https://idp.example.test' }),
    () => Response.json({ authorization_endpoint: 42 }),
  ])('keeps metadata without a usable endpoint', async makeResponse => {
    const response = makeResponse();
    await expect(wrappedResponse(() => response)(metadataUrl)).resolves.toBe(response);
  });

  it.each(['http://idp.example.test/authorize', 'https://idp.example.test/authorize'])(
    'accepts the HTTP(S) endpoint %s without consuming the response',
    async endpoint => {
      const response = metadataWith(endpoint);
      const returned = await wrappedResponse(() => response)(metadataUrl);
      expect(returned).toBe(response);
      await expect(returned.json()).resolves.toEqual({ authorization_endpoint: endpoint });
    }
  );
});

const withoutContentType = (authorizationEndpoint: unknown): Response => {
  const response = metadataWith(authorizationEndpoint);
  response.headers.delete('content-type');
  return response;
};

describe('oauth metadata content-type and status handling', () => {
  it.each([
    () =>
      Response.json(
        { authorization_endpoint: nonHttpEndpoint },
        { headers: { 'content-type': 'text/plain' } }
      ),
    () => withoutContentType(nonHttpEndpoint),
    () =>
      Response.json(
        { authorization_endpoint: nonHttpEndpoint },
        { headers: { 'content-type': 'Application/JSON; charset=utf-8' } }
      ),
  ])('validates JSON metadata regardless of content-type', async makeResponse => {
    await expect(wrappedResponse(makeResponse)(metadataUrl)).rejects.toThrow(/http or https/iu);
  });

  it('leaves non-JSON plain-text metadata responses untouched', async () => {
    const response = new Response('not json', { headers: { 'content-type': 'text/plain' } });
    await expect(wrappedResponse(() => response)(metadataUrl)).resolves.toBe(response);
  });

  it('leaves non-ok metadata responses untouched for discovery fallback', async () => {
    const response = Response.json({ authorization_endpoint: nonHttpEndpoint }, { status: 404 });
    await expect(wrappedResponse(() => response)(metadataUrl)).resolves.toBe(response);
  });
});

describe('oauth metadata response errors', () => {
  it('rejects an authorization endpoint that is not a URL', async () => {
    const wrapped = wrappedResponse(() => metadataWith('not a url'));
    await expect(wrapped(metadataUrl)).rejects.toThrow(/http or https/iu);
  });

  it('cancels the response body when authorization endpoint validation throws', async () => {
    let canceled = false;
    const response = new Response(
      new ReadableStream({
        cancel() {
          canceled = true;
        },
      }),
      { headers: { 'content-type': 'application/json' } }
    );
    Object.defineProperty(response, 'clone', {
      value: () => metadataWith(nonHttpEndpoint),
    });
    const wrapped = withAuthorizationEndpointValidation(async () => response);
    await expect(wrapped(metadataUrl)).rejects.toThrow(/http or https/iu);
    expect(canceled).toBe(true);
  });
});
