import { beforeEach, describe, expect, test } from '@jest/globals';
import type { StateAdapter } from 'chat';
import {
  assertLinearBotLinkAuthorized,
  LINEAR_LINK_AUTHORIZATION_TTL_MS,
  LinearBotLinkAuthorizationUnavailableError,
  LinearBotLinkReconnectRequired,
  linearLinkAuthorizationKey,
  recordLinearBotLinkAuthorization,
} from './linear-link-authorization';
import type { EffectiveOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';

const mockResolveEffectiveOrganizationSsoPolicy = jest.fn<
  Promise<EffectiveOrganizationSsoPolicy>,
  [string]
>();
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: (organizationId: string) =>
    mockResolveEffectiveOrganizationSsoPolicy(organizationId),
}));

const USER_ID = 'kilo-user-1';
const INTEGRATION_ID = 'pi-linear-1';
const LINEAR_ORGANIZATION_ID = 'linear-org-1';
const KILO_ORGANIZATION_ID = 'org-1';
const LINEAR_USER_ID = 'linear-user-1';

type MemoryState = {
  values: Map<string, unknown>;
  setCalls: { key: string; ttlMs: number }[];
  get: jest.Mock;
  set: jest.Mock;
  delete: jest.Mock;
};

function createMemoryState(): MemoryState {
  const values = new Map<string, unknown>();
  const setCalls: { key: string; ttlMs: number }[] = [];
  return {
    values,
    setCalls,
    get: jest.fn(async (key: string) => values.get(key) ?? null),
    set: jest.fn(async (key: string, value: unknown, ttlMs?: number) => {
      values.set(key, value);
      setCalls.push({ key, ttlMs: ttlMs ?? 0 });
    }),
    delete: jest.fn(async (key: string) => {
      values.delete(key);
    }),
  };
}

async function record(
  state: MemoryState,
  overrides: Partial<Parameters<typeof recordLinearBotLinkAuthorization>[0]> = {}
) {
  return await recordLinearBotLinkAuthorization({
    state: state as unknown as StateAdapter,
    identity: {
      platform: 'linear',
      teamId: LINEAR_ORGANIZATION_ID,
      userId: LINEAR_USER_ID,
    },
    integrationId: INTEGRATION_ID,
    organizationId: LINEAR_ORGANIZATION_ID,
    userId: USER_ID,
    webSessionPepper: 'web-pepper',
    apiTokenPepper: 'api-pepper',
    browserSso: {},
    now: 1_000,
    ...overrides,
  });
}

function assertAuthorized(
  state: MemoryState,
  overrides: Partial<Parameters<typeof assertLinearBotLinkAuthorized>[0]> = {}
) {
  return assertLinearBotLinkAuthorized({
    state: state as unknown as StateAdapter,
    platform: 'linear',
    adapter: 'linear',
    integrationId: INTEGRATION_ID,
    organizationId: LINEAR_ORGANIZATION_ID,
    ownerOrganizationId: KILO_ORGANIZATION_ID,
    providerAccountId: LINEAR_USER_ID,
    subject: USER_ID,
    user: { web_session_pepper: 'web-pepper', api_token_pepper: 'api-pepper' },
    now: 2_000,
    ...overrides,
  });
}

beforeEach(() => {
  mockResolveEffectiveOrganizationSsoPolicy.mockReset();
  mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
    status: 'not_required',
    organizationId: KILO_ORGANIZATION_ID,
  });
});

describe('Linear bot link authorization', () => {
  test('records bindings and a non-sliding hard expiry that reads do not renew', async () => {
    const state = createMemoryState();
    const recordValue = await record(state);

    expect(recordValue.expiresAt).toBe(1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS);
    expect(recordValue.browserSessionPepperBinding).not.toContain('web-pepper');
    expect(recordValue.apiTokenPepperBinding).not.toContain('api-pepper');
    expect(state.setCalls).toEqual([
      {
        key: linearLinkAuthorizationKey({
          integrationId: INTEGRATION_ID,
          organizationId: LINEAR_ORGANIZATION_ID,
          providerAccountId: LINEAR_USER_ID,
        }),
        ttlMs: LINEAR_LINK_AUTHORIZATION_TTL_MS,
      },
    ]);

    await assertAuthorized(state, { now: 1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS - 1 });
    expect(state.setCalls).toHaveLength(1);

    await expect(
      assertAuthorized(state, { now: 1_000 + LINEAR_LINK_AUTHORIZATION_TTL_MS })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(state.values.size).toBe(0);
    expect(state.setCalls).toHaveLength(1);
  });

  test.each([
    ['web_session_pepper', { web_session_pepper: 'rotated-web-pepper' }],
    ['api_token_pepper', { api_token_pepper: 'rotated-api-pepper' }],
  ] as const)('invalidates the link when %s rotates', async (_name, user) => {
    const state = createMemoryState();
    await record(state);

    await expect(
      assertAuthorized(state, {
        user: { web_session_pepper: 'web-pepper', api_token_pepper: 'api-pepper', ...user },
      })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(state.values.size).toBe(0);
  });

  test('rejects missing, malformed, or mismatched bindings and clears the record', async () => {
    const state = createMemoryState();
    await record(state);
    const key = linearLinkAuthorizationKey({
      integrationId: INTEGRATION_ID,
      organizationId: LINEAR_ORGANIZATION_ID,
      providerAccountId: LINEAR_USER_ID,
    });

    state.values.set(key, 'not-an-object');
    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(state.values.size).toBe(0);

    await record(state);
    await expect(assertAuthorized(state, { subject: 'other-user' })).rejects.toBeInstanceOf(
      LinearBotLinkReconnectRequired
    );

    await record(state);
    await expect(
      assertAuthorized(state, { integrationId: 'other-integration' })
    ).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);

    await record(state);
    await expect(assertAuthorized(state, { platform: 'slack' })).rejects.toBeInstanceOf(
      LinearBotLinkReconnectRequired
    );
    await expect(assertAuthorized(state, { adapter: 'slack' })).rejects.toBeInstanceOf(
      LinearBotLinkReconnectRequired
    );
    await expect(assertAuthorized(state, { providerAccountId: undefined })).rejects.toBeInstanceOf(
      LinearBotLinkReconnectRequired
    );
  });

  test('evaluates the live organization SSO policy against recorded browser provenance', async () => {
    const state = createMemoryState();
    await record(state, {
      browserSso: { ssoOrganizationId: KILO_ORGANIZATION_ID },
    });
    mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValueOnce({
      status: 'required',
      organizationId: KILO_ORGANIZATION_ID,
      source: 'self',
      sourceOrganizationId: KILO_ORGANIZATION_ID,
      domains: ['example.com'],
    });

    await expect(assertAuthorized(state)).resolves.toMatchObject({
      userId: USER_ID,
      organizationId: LINEAR_ORGANIZATION_ID,
    });
    expect(mockResolveEffectiveOrganizationSsoPolicy).toHaveBeenCalledWith(KILO_ORGANIZATION_ID);
  });

  test('rejects a link whose SSO provenance no longer satisfies the live policy', async () => {
    const state = createMemoryState();
    await record(state, { browserSso: {} });
    mockResolveEffectiveOrganizationSsoPolicy.mockResolvedValueOnce({
      status: 'required',
      organizationId: KILO_ORGANIZATION_ID,
      source: 'self',
      sourceOrganizationId: KILO_ORGANIZATION_ID,
      domains: ['example.com'],
    });

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(LinearBotLinkReconnectRequired);
    expect(state.values.size).toBe(0);
  });

  test('fails closed when the live SSO policy cannot be read and keeps the link', async () => {
    const state = createMemoryState();
    await record(state, {
      browserSso: { ssoOrganizationId: KILO_ORGANIZATION_ID },
    });
    mockResolveEffectiveOrganizationSsoPolicy.mockRejectedValueOnce(new Error('db down'));

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(
      LinearBotLinkAuthorizationUnavailableError
    );
    expect(state.values.size).toBe(1);
  });

  test('fails closed when the authorization store cannot be read', async () => {
    const state = createMemoryState();
    state.get.mockRejectedValueOnce(new Error('redis down'));

    await expect(assertAuthorized(state)).rejects.toBeInstanceOf(
      LinearBotLinkAuthorizationUnavailableError
    );
  });

  test('does not require organization SSO for a personal integration', async () => {
    const state = createMemoryState();
    await record(state, { browserSso: {} });

    await expect(assertAuthorized(state, { ownerOrganizationId: null })).resolves.toMatchObject({
      userId: USER_ID,
    });
    expect(mockResolveEffectiveOrganizationSsoPolicy).not.toHaveBeenCalled();
  });
});
