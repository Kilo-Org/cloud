import { describe, expect, it } from 'vitest';
import { ProtectedResourceMetadataSchema } from './metadata';

const RESOURCE = 'https://api.kilo.ai';

const FULL_DOCUMENT = {
  resource: RESOURCE,
  authorization_servers: ['https://uts.kilo.ai'],
  scopes_supported: ['kilo-api:code-reviews.dispatch'],
  bearer_methods_supported: ['header'],
  resource_name: 'Kilo API',
  resource_documentation: 'https://kilo.ai/docs/gateway/oauth',
} as const;

const OPTIONAL_MEMBERS = [
  'authorization_servers',
  'scopes_supported',
  'bearer_methods_supported',
  'resource_name',
  'resource_documentation',
] as const;

describe('ProtectedResourceMetadataSchema (RFC 9728 section 2)', () => {
  it('accepts a document with only the required resource member', () => {
    const parsed = ProtectedResourceMetadataSchema.parse({ resource: RESOURCE });
    expect(parsed).toEqual({ resource: RESOURCE });
  });

  it.each(OPTIONAL_MEMBERS)('accepts a document omitting the optional %s member', member => {
    const document = Object.fromEntries(
      Object.entries(FULL_DOCUMENT).filter(([key]) => key !== member)
    );
    expect(ProtectedResourceMetadataSchema.parse(document)).toEqual(document);
  });

  it('accepts every RFC 9728 member and preserves unknown members', () => {
    const document = { ...FULL_DOCUMENT, future_member: { enabled: true } };
    expect(ProtectedResourceMetadataSchema.parse(document)).toEqual(document);
  });

  it.each([
    ['a fragment delimiter', 'https://api.kilo.ai/%23section'],
    ['a query delimiter', 'https://api.kilo.ai/%3Fversion=1'],
  ])('accepts a resource URI with an encoded %s', (_name, resource) => {
    expect(ProtectedResourceMetadataSchema.parse({ resource })).toEqual({ resource });
  });

  it.each([
    ['missing resource', {}],
    ['empty document', { resource: undefined }],
    ['non-URL resource', { resource: 'not a url' }],
    ['empty resource', { resource: '' }],
    ['resource with a query component', { resource: 'https://api.kilo.ai?version=1' }],
    ['resource with a trailing query delimiter', { resource: 'https://api.kilo.ai?' }],
    ['resource with a host query', { resource: 'https://api.kilo.ai:443?version=1' }],
    [
      'resource with a path query component',
      { resource: 'https://api.kilo.ai/resource?version=1' },
    ],
    ['resource with a fragment', { resource: 'https://api.kilo.ai#section' }],
    ['resource with a trailing fragment delimiter', { resource: 'https://api.kilo.ai#' }],
    ['resource with a host fragment', { resource: 'https://api.kilo.ai:443#section' }],
    [
      'resource with a path fragment component',
      { resource: 'https://api.kilo.ai/resource#section' },
    ],
    [
      'resource with query and fragment components',
      { resource: 'https://api.kilo.ai/resource?version=1#section' },
    ],
    ['empty authorization_servers', { resource: RESOURCE, authorization_servers: [] }],
    ['invalid authorization_servers entry', { resource: RESOURCE, authorization_servers: ['x'] }],
    ['non-string scope', { resource: RESOURCE, scopes_supported: [1] }],
    ['unsupported bearer method', { resource: RESOURCE, bearer_methods_supported: ['body'] }],
    ['empty resource_name', { resource: RESOURCE, resource_name: '' }],
    ['invalid resource_documentation', { resource: RESOURCE, resource_documentation: 'docs' }],
  ])('rejects %s', (_name, document) => {
    expect(ProtectedResourceMetadataSchema.safeParse(document).success).toBe(false);
  });

  it.each([
    ['query', 'https://api.kilo.ai?version=1'],
    ['fragment', 'https://api.kilo.ai#section'],
  ])('reports the spec constraint for a resource URI with a %s component', (_name, resource) => {
    const result = ProtectedResourceMetadataSchema.safeParse({ resource });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('expected rejection');
    expect(result.error.issues).toMatchObject([
      {
        code: 'custom',
        path: ['resource'],
        message: 'Protected resource identifier must not contain a query or fragment component',
      },
    ]);
  });
});
