import { describe, expect, it } from 'vitest';
import {
  AUTO_ROUTING_UTS_AUDIENCE,
  AUTO_ROUTING_UTS_SCOPES,
  ProtectedResourceMetadataSchema,
  UTS_ENDPOINTS,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { protectedResourceMetadata } from './auth';
import {
  CUSTOM_ROUTER_UTS_ROUTES,
  autoRoutingProtectedResourceMetadata,
  utsRouteOf,
  type AutoRoutingUtsEnv,
} from './uts-route';

const ROUTES = ['decide', 'evalPlan', 'evalCase', 'evalResult'] as const;
const ORG = '22222222-2222-4222-8222-222222222222';

/** A Worker binding set: the fields these functions read, and nothing else. */
function bindings(overrides: Record<string, unknown> = {}): Env & AutoRoutingUtsEnv {
  return overrides as unknown as Env & AutoRoutingUtsEnv;
}

const STS_ENV = { STS_ENVIRONMENT: 'production' };
const ServedSchema = ProtectedResourceMetadataSchema.omit({ resource_name: true });

describe('the custom-router UTS contracts', () => {
  it.each(ROUTES)('selects the %s contract from the organization header alone', route => {
    expect(utsRouteOf(route, null)).toBe(`${route}Personal`);
    expect(utsRouteOf(route, ORG)).toBe(`${route}Organization`);
  });

  it.each(ROUTES)(
    'binds %s to its own session-bound scope in both organizations contexts',
    route => {
      const scope = AUTO_ROUTING_UTS_SCOPES[route];
      expect(CUSTOM_ROUTER_UTS_ROUTES[`${route}Personal`]).toEqual({
        scope,
        requiresSession: true,
        org: 'forbidden',
      });
      expect(CUSTOM_ROUTER_UTS_ROUTES[`${route}Organization`]).toEqual({
        scope,
        requiresSession: true,
        org: 'required',
      });
      // One scope per operation: a personal grant and an organization-bound one both mint it, and
      // no PAT or delegated token carries it.
      expect(utsScopeEntry(scope)).toMatchObject({
        audience: AUTO_ROUTING_UTS_AUDIENCE,
        allowedClients: ['kilo-cli'],
        requiresSession: true,
        requiresOrgClaim: false,
        patEligible: false,
        delegable: false,
        thirdPartySafe: false,
        issuance: 'grant',
      });
    }
  );
});

describe('the auto-routing protected-resource metadata', () => {
  it('answers nothing while UTS is off, keeping the STS document as it was', async () => {
    const sts = protectedResourceMetadata(bindings(STS_ENV));
    expect(sts?.status).toBe(200);
    expect(await autoRoutingProtectedResourceMetadata(bindings({}), null)).toBeNull();
    const kept = await autoRoutingProtectedResourceMetadata(bindings({}), sts);
    expect(kept).toBe(sts);
  });

  it('serves the UTS document alone when only UTS is configured', async () => {
    const fixture = await createUtsFixture();
    const response = await autoRoutingProtectedResourceMetadata(
      bindings({
        WORKER_ENV: 'development',
        UTS_FEED: fixture.feed,
      }),
      null
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      resource: 'http://localhost:8810',
      authorization_servers: [UTS_ENDPOINTS.development.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: Object.values(AUTO_ROUTING_UTS_SCOPES),
    });
    // The document reads configuration only: no key set, no head and no list.
    expect(fixture.calls).toEqual({ head: 0, list: 0, bootstrap: 0, jwks: 0 });
  });

  it('serves one document naming both families on the shared origin', async () => {
    const fixture = await createUtsFixture('production');
    const sts = protectedResourceMetadata(bindings(STS_ENV));
    const stsBody = ServedSchema.parse(await sts?.clone().json());
    const response = await autoRoutingProtectedResourceMetadata(
      bindings({
        ...STS_ENV,
        WORKER_ENV: 'production',
        UTS_FEED: fixture.feed,
      }),
      sts
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get('cache-control')).toBe('public, max-age=300');
    const published = await response?.json();
    expect(published).toEqual({
      resource: 'https://auto-routing.kiloapps.io',
      authorization_servers: [
        ...(stsBody.authorization_servers ?? []),
        UTS_ENDPOINTS.production.issuer,
      ],
      bearer_methods_supported: ['header'],
      scopes_supported: [
        ...(stsBody.scopes_supported ?? []),
        ...Object.values(AUTO_ROUTING_UTS_SCOPES),
      ],
    });
    expect(stsBody.scopes_supported).toHaveLength(4);
    expect(published).toMatchObject({
      scopes_supported: [
        'auto-routing:admin.read',
        'auto-routing:admin.write',
        'auto-routing:decide',
        'auto-routing:classify',
        'auto-routing:custom-router.decide',
        'auto-routing:custom-router.eval-plan',
        'auto-routing:custom-router.eval-case',
        'auto-routing:custom-router.eval-result',
      ],
    });
  });

  it('keeps the STS document when the two families name different resources', async () => {
    const fixture = await createUtsFixture('production');
    const otherResource = Response.json({
      resource: 'https://elsewhere.example.com',
      authorization_servers: [UTS_ENDPOINTS.production.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: ['other:scope'],
    });
    const response = await autoRoutingProtectedResourceMetadata(
      bindings({
        ...STS_ENV,
        WORKER_ENV: 'production',
        UTS_FEED: fixture.feed,
      }),
      otherResource
    );
    expect(response).toBe(otherResource);
  });

  it('keeps the STS document when either document leaves the published shape', async () => {
    const fixture = await createUtsFixture('production');
    const malformed = Response.json({
      resource: 'https://auto-routing.kiloapps.io',
      authorization_servers: [],
    });
    const response = await autoRoutingProtectedResourceMetadata(
      bindings({
        ...STS_ENV,
        WORKER_ENV: 'production',
        UTS_FEED: fixture.feed,
      }),
      malformed
    );
    expect(response).toBe(malformed);
  });
});
