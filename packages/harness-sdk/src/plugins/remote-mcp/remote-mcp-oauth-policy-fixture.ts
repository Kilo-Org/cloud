import { memoryProvider, type MemoryProvider } from './remote-mcp-oauth-fixture.js';

const registeredProvider = async (): Promise<{
  readonly authProvider: MemoryProvider;
  readonly opened: () => URL[];
}> => {
  const urls: URL[] = [];
  const baseProvider = memoryProvider({ turnsBack: true });
  await baseProvider.saveClientInformation?.({ client_id: 'client-1' });
  return {
    authProvider: {
      ...baseProvider,
      redirectToAuthorization: async (url: URL) => {
        urls.push(new URL(url.href));
        await baseProvider.redirectToAuthorization(url);
      },
    },
    opened: () => urls,
  };
};

const ipv4 = (...octets: readonly number[]): string => octets.join('.');

const metadataWithEndpoint =
  (authorizationEndpoint: string, contentType = 'application/json') =>
  async (url: string | URL, init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const href = typeof url === 'string' ? url : url.href;
    if (href.includes('/.well-known/oauth-authorization-server')) {
      const { origin } = new URL(href);
      return Response.json(
        {
          issuer: origin,
          authorization_endpoint: authorizationEndpoint,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        },
        { headers: { 'content-type': contentType } }
      );
    }
    return fetch(url, init);
  };

const urlWithUserInfo = new URL('https://idp.example.test/authorize');
urlWithUserInfo.username = ['us', 'er'].join('');
urlWithUserInfo.password = ['pa', 'ss'].join('');

export { ipv4, metadataWithEndpoint, registeredProvider, urlWithUserInfo };
