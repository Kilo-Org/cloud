import { describe, expect, it } from 'vitest';
import {
  KILO_EXTENSION_RELEASE_CHROME_ID,
  KILO_EXTENSION_RELEASE_REDIRECT_URIS,
  KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL,
  KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS,
  KILO_MOBILE_CLIENT_ID,
  clientIdMetadataUrlProblem,
  isClientIdMetadataDocumentUrl,
} from './clients';
import { UTS_TOKEN_EXCHANGE_ACTOR } from './exchange';
import {
  orgPendingInteractionsGrant,
  type OrgPendingInteractionsGrant,
} from './org-pending-interactions';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
} from './scopes';

const CLIENT_ID = 'https://client.example.com/oauth/client.json';
const ORG_ID = '123e4567-e89b-12d3-a456-426614174001';
const SID = '123e4567-e89b-12d3-a456-426614174000';

describe('client id metadata document URL guard', () => {
  it('accepts a canonical HTTPS URL with a non-root path', () => {
    expect(clientIdMetadataUrlProblem(CLIENT_ID)).toBeNull();
    expect(isClientIdMetadataDocumentUrl(CLIENT_ID)).toBe(true);
  });

  it.each([
    ['not a url', 'not a URL'],
    ['http://client.example.com/oauth/client.json', 'not HTTPS'],
    ['https://client.example.com', 'not in canonical form'],
    ['https://CLIENT.example.com/oauth/client.json', 'not in canonical form'],
    ['https://user:pw@client.example.com/oauth/client.json', 'carries credentials'],
    ['https://client.example.com:8443/oauth/client.json', 'names a port'],
    ['https://client.example.com/oauth/client.json?x=1', 'has a query or fragment'],
    ['https://client.example.com/oauth/client.json#x', 'has a query or fragment'],
    ['https://client.example.com/oauth/client.json?', 'has a query or fragment'],
    ['https://client.example.com/oauth/client.json#', 'has a query or fragment'],
    ['https://client.example.com/', 'has no path'],
  ])('refuses %s: %s', (clientId, problem) => {
    expect(clientIdMetadataUrlProblem(clientId)).toBe(problem);
    expect(isClientIdMetadataDocumentUrl(clientId)).toBe(false);
  });
});

describe('orgPendingInteractionsGrant client id validation', () => {
  const mcpClaims = (clientId: string): Parameters<typeof orgPendingInteractionsGrant>[0] => ({
    scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    sub: 'user-1',
    sid: SID,
    org: ORG_ID,
    client_id: clientId,
    act: { sub: UTS_TOKEN_EXCHANGE_ACTOR },
    req: UTS_TOKEN_EXCHANGE_ACTOR,
  });

  it('accepts a canonical CIMD client id for the MCP scope', () => {
    expect(orgPendingInteractionsGrant(mcpClaims(CLIENT_ID))).toEqual<OrgPendingInteractionsGrant>({
      subject: 'user-1',
      grantId: SID,
      organizationId: ORG_ID,
      clientId: CLIENT_ID,
      scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    });
  });

  it.each([
    'https://client.example.com:8443/oauth/client.json',
    'https://client.example.com/oauth/client.json?',
    'https://client.example.com/oauth/client.json#',
    'https://CLIENT.example.com/oauth/client.json',
    'https://client.example.com/',
  ])('refuses malformed CIMD client id %s', clientId => {
    expect(orgPendingInteractionsGrant(mcpClaims(clientId))).toBeNull();
  });

  it('keeps the mobile client id unchanged', () => {
    expect(
      orgPendingInteractionsGrant({
        scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
        sub: 'user-1',
        sid: SID,
        org: ORG_ID,
        client_id: KILO_MOBILE_CLIENT_ID,
      })
    ).toMatchObject({ clientId: KILO_MOBILE_CLIENT_ID });
  });
});

describe('extension remote MCP client metadata contract', () => {
  it('uses a canonical CIMD URL and the released browser callbacks', () => {
    expect(KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL).toBe(
      'https://app.kilo.ai/.well-known/oauth-client/extension.json'
    );
    expect(clientIdMetadataUrlProblem(KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL)).toBeNull();
    expect(isClientIdMetadataDocumentUrl(KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL)).toBe(true);
    const expectedRemoteRedirects = KILO_EXTENSION_RELEASE_REDIRECT_URIS.map(uri =>
      uri.replace('/kilo-account', '/remote-mcp')
    );
    expect(KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS).toStrictEqual(expectedRemoteRedirects);
    expect(KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS[0]).toBe(
      `https://${KILO_EXTENSION_RELEASE_CHROME_ID}.chromiumapp.org/remote-mcp`
    );
  });
});
