import {
  calculateJwkThumbprint,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  SignJWT,
} from 'jose';
import {
  ACCESS_TOKEN_TYPE as CanonicalAccessTokenType,
  ActorSchema as CanonicalActorSchema,
  DPOP_ALGORITHMS as CanonicalDpopAlgorithms,
  FEED_HEAD_TYPE as CanonicalFeedHeadType,
  FEED_INLINE_LIST_MAX_BYTES as CanonicalFeedInlineListMaxBytes,
  FEED_SHARD_COUNT as CanonicalFeedShardCount,
  NumericDateSchema as CanonicalNumericDateSchema,
  signerOfTokenKid as canonicalSignerOfTokenKid,
  StsEnvironmentSchema as CanonicalStsEnvironmentSchema,
  GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN,
  PAGES_DEPLOYMENTS,
  SESSION_SYNC_PRODUCTION_ORIGIN,
  StrictActorSchema as CanonicalStrictActorSchema,
  UTS_FEED_KID_PREFIX as CanonicalUtsFeedKidPrefix,
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER as CanonicalUtsJwksIncompleteSignersHeader,
  UTS_JWKS_OLDEST_AGE_HEADER as CanonicalUtsJwksOldestAgeHeader,
  UTS_JWKS_OLDEST_READ_AT_HEADER as CanonicalUtsJwksOldestReadAtHeader,
  UTS_SIGNER_COUNT as CanonicalUtsSignerCount,
  UTS_TOKEN_KID_PREFIX as CanonicalUtsTokenKidPrefix,
} from '@kilocode/sts-contracts';
import type * as StsContracts from '@kilocode/sts-contracts';
import type * as StsServiceNames from '@kilocode/sts-contracts/service-names';
import {
  APPROVER_STEP_UP_MAX_AGE_SECONDS as CanonicalApproverStepUpMaxAgeSeconds,
  BotKeyRecordSchema,
  CLOUD_AGENT_NEXT_AUDIENCE as CANONICAL_CLOUD_AGENT_NEXT_AUDIENCE,
  KILO_API_AUDIENCE as CANONICAL_KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE as CANONICAL_KILO_GATEWAY_AUDIENCE,
  PatRecordSchema,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
  UTS_SCOPE_PATTERN,
  UTS_SERVICE_NAME_PATTERN,
} from '@kilocode/sts-contracts/service-names';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import { CLOUD_AGENT_NEXT_AUDIENCE } from './work-grants';
import { KILO_MCP_PUBLIC_ORIGIN } from './mcp-discovery';
import type * as McpDiscovery from './mcp-discovery';
import {
  UTS_ENDPOINTS,
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER,
  UTS_JWKS_MAX_AGE_SECONDS,
  UTS_JWKS_OLDEST_AGE_HEADER,
  UTS_JWKS_OLDEST_READ_AT_HEADER,
  UTS_JWKS_STALE_IF_ERROR_SECONDS,
  UtsEnvironmentSchema,
} from './environment';
import {
  feedKid,
  feedOfFeedKid,
  oidcKid,
  signerOfOidcKid,
  signerOfSignerKid,
  signerOfTokenKid,
  tokenKid,
  UTS_FEED_KID_PREFIX,
  UTS_SIGNER_COUNT,
  UTS_TOKEN_KID_PREFIX,
  UtsJwksSchema,
  UtsTokenKidSchema,
  type UtsPublicJwk,
} from './jwks';
import {
  isDynamicThirdPartyClientId,
  isPreregisteredThirdPartyClientId,
  KILO_CLI_CLIENT_ID,
  KILO_WEB_CLIENT_ID,
  UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX,
  UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS,
} from './clients';
import { AuthorizationServerMetadataSchema, OpenIdProviderMetadataSchema } from './metadata';
import { UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER, UTS_REGISTRATION_PATH } from './oauth';
import {
  emailStartAttestationChallengeInput,
  UTS_EMAIL_START_ATTESTATION_CHALLENGE_LABEL,
} from './attestation';
import {
  UTS_NATIVE_CHALLENGE_METHODS,
  UTS_NATIVE_CODE_LIFETIME_SECONDS,
  UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_SIGNIN_ERRORS,
  UtsNativeChallengeResponseSchema,
  UtsNativeEmailStartRequestSchema,
} from './native-signin';
import {
  AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE,
  AI_ATTRIBUTION_AUDIENCE,
  AI_ATTRIBUTION_IDENTITY_READ_SCOPE,
  BFF_ATTRIBUTION_RESOURCE_SCOPES,
  BFF_RESOURCE_SCOPES,
  BROWSER_SESSION_COALESCABLE_SCOPES,
  BROWSER_SESSION_MINT_SCOPES,
  CLOUD_AGENT_NEXT_ALLOCATION_OFFERS_READ_SCOPE,
  CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE,
  CLOUD_AGENT_NEXT_MESSAGE_RESULT_READ_SCOPE,
  CLOUD_AGENT_NEXT_ORG_MESSAGE_RESULT_READ_SCOPE,
  CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
  CLOUD_AGENT_NEXT_PENDING_INTERACTIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_PREVIEW_OPTIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_SESSION_HISTORY_HYDRATE_SCOPE,
  CLOUD_AGENT_NEXT_SESSION_ROUTE_POLICIES,
  CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_PREVIEW_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_WRITE_SCOPE,
  CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE,
  EVENT_SERVICE_SUBSCRIBE_SCOPE,
  KILO_API_CLOUD_AGENT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
  KILO_API_CLOUD_AGENT_SESSION_HISTORY_HYDRATE_SCOPE,
  KILO_MCP_AUDIENCE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  PAGES_DEV_TOOLS_USE_SCOPE,
  PAGES_TOOLS_USE_SCOPE,
  SANDBOX_V1_SCOPE_VALUES,
  UTS_SCOPE_REGISTRY,
  bffAttributionResourceScopes,
  isSandboxV1Scope,
  utsGrantScopesForAudience,
} from './scopes';
import {
  GATEWAY_CI_BOTS,
  gatewayCiBotAccountId,
  gatewayCiBotMaxLifetimeSeconds,
  isGatewayCiBotAccountId,
  isGatewayCiBotWorkload,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
} from './ci';
import { InternalBotAccountInputSchema } from './bot-token';
import {
  PatSummarySchema,
  UtsBotKeyLookupResultSchema,
  UtsBotKeyRecordSchema,
  UtsPatLookupResultSchema,
  UtsPatRecordSchema,
  utsPatRecordScopes,
} from './account';
import {
  UTS_OPENAI_WEB_CONNECT_CALLBACK_PATH,
  UTS_OPENAI_WEB_CONNECT_CALLBACK_PARAMS,
  UTS_OPENAI_WEB_CONNECT_STATE_PREFIX,
  isUtsOpenAiWebConnectState,
  utsOpenAiWebConnectRedirectUri,
} from './signin-methods';
import {
  UTS_SCOPE_PATTERN as UTS_SCOPE_PATTERN_FROM_TOKEN,
  UTS_SERVICE_NAME_PATTERN as UTS_SERVICE_NAME_PATTERN_FROM_TOKEN,
} from './token';
import {
  AccountCheckAnswerSchema,
  AccountCheckRequestSchema,
  AccountImportRequestSchema,
  AuthorityKindSchema,
  aaguidOrNull,
  rfc9562AaguidOrNull,
  CredentialResetRequestSchema,
  GrantsLiveAnswerSchema,
  GrantsLiveHeldAnswerSchema,
  GrantsLiveHeldRequestSchema,
  GrantsLiveRequestSchema,
  MembershipRemovedRequestSchema,
  reasonAllowed,
  SsoDomainSchema,
  WorkosRelinkRequestSchema,
  SubjectOperationRequestSchema,
  UTS_ACCOUNT_CHECK_PATH,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_GRANTS_LIVE_MAX_PAIRS,
  UTS_SUBJECT_OPERATIONS,
  WebMirrorImportRequestSchema,
  type EndBrowserSessionsReason,
  webEndBrowserSessionsActorAllowed,
} from './subjects';
import { AuthorityHoldPrepareSchema } from './authority-holds';
import {
  NON_INTERACTIVE_LEGACY_TOKEN_SOURCES,
  UTS_ACCESS_TOKEN_TYPE,
  UtsAccessTokenClaimsSchema,
  UtsClientAccessTokenClaimsSchema,
  isInteractiveLegacyCredential,
} from './token';
import {
  decodeBase64Url,
  disposeRpcResult,
  encodeBase64Url,
  FEED_HEAD_TYPE,
  FEED_INLINE_LIST_MAX_BYTES,
  FEED_LISTS_MAX_TOTAL_BYTES,
  FEED_MAX_FUTURE_MS,
  FEED_READS_LIST_MAX_LENGTH,
  FEED_SHARD_COUNT,
  FeedHeadPayloadSchema,
  FeedListHashesSchema,
  FeedListHashSchema,
  FeedReaderHeadSchema,
  FeedReaderListsSchema,
  FeedReadsHeadSchema,
  FeedReadsListSchema,
  FeedReadsListsSchema,
  feedListHash,
  feedReaderSources,
  httpsFeedSources,
  incompleteSignersHeader,
  plainRpcCopy,
  plainRpcResult,
  RevocationListWireSchema,
  UTS_BOOTSTRAP_PATH,
  UTS_FEED_AUDIENCE,
  UTS_FEED_HEAD_AGE_HEADER,
  UTS_FEED_HEAD_MAX_SERVED_AGE_MS,
  UTS_FEED_HEAD_PATH,
  UTS_FEED_HTTPS_WORKLOADS,
  UTS_FEED_LISTS_PATH,
  UTS_FEED_LIST_PATH_PREFIX,
  UTS_FEED_READ_SCOPE,
  UTS_FEED_READER_ENTRYPOINT,
  UTS_FEED_READS_ENTRYPOINT,
  UTS_FEED_WIDGET_SCOPE,
  UTS_FEED_LIST_BODY_LIMIT,
  withRpcResult,
  type FeedFetch,
  type FeedReaderBinding,
  type RevocationListWire,
} from './revocation';
import {
  SignerKeysAnswerSchema,
  SignerKeysReadSchema,
  UTS_KEY_SET_COPY_MS,
  UTS_KEY_SET_SHARD_DEADLINE_MS,
  UTS_SIGNER_KEYS_ENTRYPOINT,
  UTS_SIGNER_KEYS_HOLD_MS,
  type FeedKeysEntry,
  SignerKeysEntrySchema,
  type SignerKeysEntry,
} from './signer-keys';
import { UTS_ACCESS_TOKEN_TYPE_URN } from './exchange';
import { BotTokenRequestSchema } from './bot-token';
import {
  CLOUD_AGENT_STREAM_TICKET_AUDIENCE,
  CLOUD_AGENT_TERMINAL_TICKET_AUDIENCE,
  cloudAgentEntryTicketScopeAndAudience,
  ticketMappingOfAudience,
  UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  UTS_SIGN_IN_FLOW_LIFETIME_SECONDS,
  UTS_TICKET_SCOPE_MAPPING,
} from './signin';
import {
  BENCHMARK_BOT,
  BENCHMARK_BOT_GRANT,
  BOUNCER_WATCH_BOT,
  BOUNCER_WATCH_BOT_GRANT,
  BOT_EMAIL_DOMAIN,
  CI_BOT_ID_PREFIX,
  DEFAULT_BENCHMARK_BOT_SLUG,
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
  INTERNAL_BOT_PAYER_ORGANIZATION_ID,
  INTERNAL_BOT_SLUG_PATTERN,
  INTERNAL_BOT_USER_ID_PATTERN,
  INTERNAL_BOT_USER_ID_PREFIX,
  InternalBotUserIdSchema,
  PRODUCT_BOTS,
  PRODUCT_BOT_TYPES,
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_USER_ID_PATTERN,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
  ServiceAccountUserIdSchema,
  StoredServiceAccountUserIdSchema,
  UTS_BOT_ACCOUNT_PATTERN,
  UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_CI_TOKEN_MAX_LIFETIME_SECONDS,
  WEBHOOK_BOT_EMAIL_SUFFIX,
  WEBHOOK_BOT_ID_PREFIX,
  productBotDisplayName,
  productBotUserEmail,
  productBotUserId,
  internalBotUserEmail,
  internalBotUserId,
  isServiceAccountUserId,
  serviceAccountEmail,
  serviceAccountUserId,
  webhookBotUserId,
} from './index';
import {
  HomeWidgetGrantResponseSchema,
  UTS_HOME_WIDGET_GRANTS_PER_HOUR,
  UTS_REFRESH_TOKEN_TYPE_URN,
} from './home-widget';
import {
  audienceOfResource,
  gatewayEndpointResource,
  gatewayProtectedResourceScopes,
  KILO_GATEWAY_ENDPOINT_PATHS,
  KILO_GATEWAY_PROFILE_PATH,
  OAuthErrorSchema,
  resourceOriginOf,
  UTS_DPOP_ALGORITHMS,
  UTS_RESOURCE_ORIGINS,
  TokenResponseSchema,
} from './oauth';
import {
  KILO_PI_CLIENT_ID,
  firstPartyClient,
  isKiloWebLoopbackRedirect,
  isPrivateUseRedirectUri,
} from './clients';
import {
  BENCHMARK_BOT_SCOPES,
  KILO_API_AUDIENCE,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_GATEWAY_PROFILE_READ_SCOPE,
  PERSONAL_RUNTIME_CONTROL_LIFETIME_SECONDS,
  SESSION_INGEST_INSTANCES_READ_SCOPE,
  THIRD_PARTY_CLIENTS,
  UTS_ACCOUNT_AUDIENCE,
  UTS_OPENID_EMAIL_SCOPE,
  UTS_OPENID_SCOPE,
  UTS_PREREGISTERED_THIRD_PARTY_SCOPES,
  grantCoversScope,
  isOidcScope,
  oidcClaimsOf,
  oidcScopeOfWire,
  utsScopeEntry,
  wireScopeOf,
} from './scopes';
import {
  RevokeKidRequestSchema,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_KEYS_STAFF_LIST,
} from './key-revocation';
import { UTS_RECOVERY_CLEAR_SCOPE } from './credential-recovery';
import {
  BrowserReadProxyMintTargetSchema,
  BrowserRecoveryClearTargetSchema,
  BrowserSecretCrudWriteTargetSchema,
  DeviceGrantSchema,
  DeviceListSchema,
  INTERNAL_READ_PROXY_MINT_ACTION,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  STS_SECRET_CRUD_SCOPE,
  UTS_BROWSER_READ_PROXY_MINT_PARAM,
  UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
  UTS_BROWSER_RECOVERY_CLEAR_PARAM,
  UTS_BROWSER_SECRET_CRUD_WRITE_PARAM,
  UTS_BROWSER_STAFF_STEP_UP_MAX_AGE_SECONDS,
  UTS_CLIENT_ASSERTION_TYPE,
  UTS_DEVICE_LIST_MAX,
  UTS_DEVICE_LIST_PATH,
  isPersonalRuntimeControlAdmitted,
} from './browser-sessions';

const THUMBPRINT = 'A'.repeat(43);

function jwk(signer: number, x = THUMBPRINT): UtsPublicJwk {
  return { kty: 'OKP', crv: 'Ed25519', x, kid: tokenKid(signer, x), alg: 'EdDSA', use: 'sig' };
}

describe('the private-use redirect URI', () => {
  it.each([
    'com.kilocode.kiloapp:/oauth/callback',
    'com.example.app:/oauth/callback',
    'com.example.my-app:/oauth/callback',
  ])('accepts %s', uri => {
    expect(isPrivateUseRedirectUri(uri)).toBe(true);
  });

  it.each([
    ['a single-label scheme', 'kiloapp:/oauth/callback'],
    ['a two-slash URI', 'com.kilocode.kiloapp://oauth/callback'],
    ['a query suffix', 'com.kilocode.kiloapp:/oauth/callback?x=1'],
    ['a fragment suffix', 'com.kilocode.kiloapp:/oauth/callback#x'],
    ['an empty path segment', 'com.kilocode.kiloapp:/oauth//callback'],
    ['a trailing path segment', 'com.kilocode.kiloapp:/oauth/callback/'],
    ['a missing path', 'com.kilocode.kiloapp:/'],
  ])('rejects %s', (_name, uri) => {
    expect(isPrivateUseRedirectUri(uri)).toBe(false);
  });
});

describe('the development web loopback redirect', () => {
  it.each([
    'http://localhost:3000/api/auth/uts/callback',
    'http://127.0.0.1:3000/api/auth/uts/callback',
    'http://localhost/api/auth/uts/callback',
    'http://127.0.0.1:4100/api/auth/uts/callback',
  ])('accepts %s', redirect => {
    expect(isKiloWebLoopbackRedirect(redirect)).toBe(true);
  });

  it.each([
    ['another scheme', 'https://localhost:3000/api/auth/uts/callback'],
    ['a non-HTTP scheme', 'ftp://localhost/api/auth/uts/callback'],
    ['another host', 'http://evil.example:3000/api/auth/uts/callback'],
    ['the wildcard bind address', 'http://0.0.0.0:3000/api/auth/uts/callback'],
    ['the IPv6 loopback', 'http://[::1]:3000/api/auth/uts/callback'],
    ['another path', 'http://localhost:3000/api/auth/uts/other'],
    ['a trailing slash', 'http://localhost:3000/api/auth/uts/callback/'],
    ['a query', 'http://localhost:3000/api/auth/uts/callback?x=1'],
    ['a fragment', 'http://localhost:3000/api/auth/uts/callback#x'],
    ['a non-canonical host', 'http://LOCALHOST:3000/api/auth/uts/callback'],
    ['a dot segment', 'http://localhost:3000/api/auth/uts/../uts/callback'],
    ['a relative path', '/api/auth/uts/callback'],
  ])('rejects %s', (_name, redirect) => {
    expect(isKiloWebLoopbackRedirect(redirect)).toBe(false);
  });

  it('rejects synthetic user information in a loopback redirect', () => {
    const redirect = new URL('http://localhost:3000/api/auth/uts/callback');
    redirect.username = 'fixture-user';
    expect(isKiloWebLoopbackRedirect(redirect.href)).toBe(false);
    redirect.password = 'fixture-only';
    expect(isKiloWebLoopbackRedirect(redirect.href)).toBe(false);
  });
});

describe('BFF attribution resource scopes', () => {
  it('offers attribution only with a registered origin', () => {
    expect(bffAttributionResourceScopes(false)).toEqual([]);
    expect(bffAttributionResourceScopes(true)).toEqual(BFF_ATTRIBUTION_RESOURCE_SCOPES);
  });
});

describe('Sandbox v1 scope values', () => {
  it('derives the full capability list in canonical order and agrees with the guard', () => {
    expect(SANDBOX_V1_SCOPE_VALUES).toEqual([
      'cloud-agent-next:sandboxes.v1.read',
      'cloud-agent-next:sandboxes.v1.use',
      'cloud-agent-next:sandboxes.v1.config',
    ]);
    for (const scope of SANDBOX_V1_SCOPE_VALUES) {
      expect(isSandboxV1Scope(scope)).toBe(true);
    }
    expect(isSandboxV1Scope('cloud-agent-next:sandboxes.v1.unknown')).toBe(false);
  });
});

describe('event-service subscribe scope', () => {
  it('registers the shared constant with browser-session minting metadata', () => {
    expect(EVENT_SERVICE_SUBSCRIBE_SCOPE).toBe('event-service:events.subscribe');
    const entry = UTS_SCOPE_REGISTRY[EVENT_SERVICE_SUBSCRIBE_SCOPE];
    expect(entry?.audience).toBe('event-service');
    expect(entry?.requiresSession).toBe(true);
    expect(entry?.browserSessionMint).toBe(true);
    expect(entry?.browserSessionCoalescable).toBe(true);
  });
});

describe('cloud-agent-next sessions.read scope', () => {
  it('keeps the canonical wire value and registry metadata on the shared constant', () => {
    expect(CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE).toBe('cloud-agent-next:sessions.read');
    const entry = UTS_SCOPE_REGISTRY[CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE];
    expect(entry?.audience).toBe('cloud-agent-next');
    expect(entry?.requiresSession).toBe(true);
    expect(entry?.browserSessionMint).toBe(true);
    expect(entry?.browserSessionCoalescable).toBe(true);
  });
});

describe('cloud-agent-next sessions.preview scope', () => {
  it('keeps the canonical wire value and registry metadata on the shared constant', () => {
    expect(CLOUD_AGENT_NEXT_SESSIONS_PREVIEW_SCOPE).toBe('cloud-agent-next:sessions.preview');
    const entry = UTS_SCOPE_REGISTRY[CLOUD_AGENT_NEXT_SESSIONS_PREVIEW_SCOPE];
    expect(entry?.audience).toBe('cloud-agent-next');
    expect(entry?.allowedClients).toEqual([KILO_WEB_CLIENT_ID]);
    expect(entry?.requiresSession).toBe(true);
    expect(entry?.browserSessionMint).toBe(true);
  });
});

describe('shared Cloud Agent scope constants', () => {
  type ExpectedSharedScope = {
    audience: string;
    clients: readonly string[];
    coalescable?: true;
    orgRoles?: 'any';
    accountOnly?: true;
    browserSessionMint?: true;
  };
  const sharedScopeCases: readonly [string, string, ExpectedSharedScope][] = [
    [
      CLOUD_AGENT_NEXT_SESSIONS_WRITE_SCOPE,
      'cloud-agent-next:sessions.write',
      { audience: 'cloud-agent-next', clients: [KILO_WEB_CLIENT_ID, KILO_CLI_CLIENT_ID] },
    ],
    [
      CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE,
      'cloud-agent-next:sessions.delete',
      { audience: 'cloud-agent-next', clients: [KILO_WEB_CLIENT_ID, KILO_CLI_CLIENT_ID] },
    ],
    [
      CLOUD_AGENT_NEXT_PENDING_INTERACTIONS_READ_SCOPE,
      'cloud-agent-next:pending-interactions.read',
      { audience: 'cloud-agent-next', clients: [KILO_WEB_CLIENT_ID], coalescable: true },
    ],
    [
      CLOUD_AGENT_NEXT_PREVIEW_OPTIONS_READ_SCOPE,
      'cloud-agent-next:preview-options.read',
      { audience: 'cloud-agent-next', clients: [KILO_WEB_CLIENT_ID], coalescable: true },
    ],
    [
      CLOUD_AGENT_NEXT_ORG_MESSAGE_RESULT_READ_SCOPE,
      'cloud-agent-next:org-message-result.read',
      { audience: 'cloud-agent-next', clients: [KILO_WEB_CLIENT_ID], orgRoles: 'any' },
    ],
    [
      CLOUD_AGENT_NEXT_ALLOCATION_OFFERS_READ_SCOPE,
      'cloud-agent-next:allocation-offers.read',
      { audience: 'cloud-agent-next', clients: [KILO_WEB_CLIENT_ID], orgRoles: 'any' },
    ],
    [
      CLOUD_AGENT_NEXT_MESSAGE_RESULT_READ_SCOPE,
      'cloud-agent-next:message-result.read',
      { audience: 'cloud-agent-next', clients: [KILO_WEB_CLIENT_ID], coalescable: true },
    ],
    [
      CLOUD_AGENT_NEXT_SESSION_HISTORY_HYDRATE_SCOPE,
      'cloud-agent-next:session-history.hydrate',
      { audience: 'cloud-agent-next', clients: [KILO_WEB_CLIENT_ID], coalescable: true },
    ],
    [
      CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
      'cloud-agent-next:org-session-history.hydrate',
      { audience: 'cloud-agent-next', clients: [KILO_WEB_CLIENT_ID], orgRoles: 'any' },
    ],
    [
      CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE,
      'cloud-agent-next:worktrees.delete-sole-session',
      { audience: 'cloud-agent-next', clients: [KILO_WEB_CLIENT_ID] },
    ],
    [
      CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE,
      'cloud-agent-next:hosted-workspace-sessions.delete-personal',
      { audience: 'cloud-agent-next', clients: [KILO_WEB_CLIENT_ID] },
    ],
    [
      KILO_API_CLOUD_AGENT_SESSION_HISTORY_HYDRATE_SCOPE,
      'kilo-api:cloud-agent.session-history.hydrate',
      {
        audience: 'kilo-api',
        clients: ['kilo-mobile', 'kilo-extension'],
        accountOnly: true,
      },
    ],
    [
      KILO_API_CLOUD_AGENT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
      'kilo-api:cloud-agent.org-session-history.hydrate',
      { audience: 'kilo-api', clients: ['kilo-mobile', 'kilo-extension'] },
    ],
  ];
  it.each(sharedScopeCases)(
    '%s keeps its wire value and registry metadata',
    (scope, wire, expected) => {
      expect(scope).toBe(wire);
      const entry = UTS_SCOPE_REGISTRY[scope];
      expect(entry?.audience).toBe(expected.audience);
      expect(entry?.allowedClients).toEqual(expected.clients);
      expect(entry?.requiresSession).toBe(true);
      expect(entry?.browserSessionMint).toBe(
        expected.browserSessionMint ?? (expected.audience === 'cloud-agent-next' ? true : undefined)
      );
      expect(entry?.browserSessionCoalescable).toBe(expected.coalescable ?? undefined);
      expect(entry?.subjects).toEqual(
        expected.orgRoles === undefined
          ? { kind: 'any_user' }
          : { kind: 'org_member', roles: expected.orgRoles }
      );
      expect(entry?.accountOnly).toBe(expected.accountOnly);
    }
  );

  it('shares one policy table for every Cloud Agent session route', () => {
    expect(CLOUD_AGENT_NEXT_SESSION_ROUTE_POLICIES).toEqual({
      read: {
        scope: CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
        requiresSession: true,
        org: 'forbidden',
      },
      write: {
        scope: CLOUD_AGENT_NEXT_SESSIONS_WRITE_SCOPE,
        requiresSession: true,
        org: 'forbidden',
      },
      delete: {
        scope: CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE,
        requiresSession: true,
        org: 'forbidden',
      },
      'read.org': {
        scope: CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
        requiresSession: true,
        org: 'required',
      },
      'write.org': {
        scope: CLOUD_AGENT_NEXT_SESSIONS_WRITE_SCOPE,
        requiresSession: true,
        org: 'required',
      },
      'delete.org': {
        scope: CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE,
        requiresSession: true,
        org: 'required',
      },
    });
  });
});

describe('Kilo MCP grant scopes', () => {
  it('derives every Kilo MCP grant scope from the registry', () => {
    expect(utsGrantScopesForAudience(KILO_MCP_AUDIENCE)).toEqual([
      KILO_MCP_CATALOG_READ_SCOPE,
      KILO_MCP_CATALOG_INVOKE_SCOPE,
      KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    ]);
    expect(utsGrantScopesForAudience(KILO_MCP_AUDIENCE)).toEqual(
      Object.entries(UTS_SCOPE_REGISTRY)
        .filter(([, entry]) => entry.audience === KILO_MCP_AUDIENCE && entry.issuance === 'grant')
        .map(([scope]) => scope)
    );
  });

  it('keys the production resource origin from KILO_MCP_PUBLIC_ORIGIN', async () => {
    expect(UTS_RESOURCE_ORIGINS.production[`${KILO_MCP_PUBLIC_ORIGIN}/mcp`]).toBe(
      KILO_MCP_AUDIENCE
    );
    expect(resourceOriginOf('production', KILO_MCP_AUDIENCE)).toBe(`${KILO_MCP_PUBLIC_ORIGIN}/mcp`);

    const sentinelOrigin = 'https://sentinel-mcp.example';
    vi.resetModules();
    vi.doMock('./mcp-discovery', async importOriginal => ({
      ...(await importOriginal<typeof McpDiscovery>()),
      KILO_MCP_PUBLIC_ORIGIN: sentinelOrigin,
    }));
    try {
      const { UTS_RESOURCE_ORIGINS: mockedOrigins } = await import('./oauth');
      expect(mockedOrigins.production[`${sentinelOrigin}/mcp`]).toBe(KILO_MCP_AUDIENCE);
      expect(mockedOrigins.production['https://mcp.kiloapps.io/mcp']).toBeUndefined();
    } finally {
      vi.doUnmock('./mcp-discovery');
      vi.resetModules();
    }
  });
});

describe('browser-session scope metadata', () => {
  it('derives the mint and coalescing allowlists from the registry', () => {
    const entries = Object.entries(UTS_SCOPE_REGISTRY);
    expect([...BROWSER_SESSION_MINT_SCOPES].sort()).toEqual(
      entries
        .filter(([, entry]) => entry.browserSessionMint === true)
        .map(([scope]) => scope)
        .sort()
    );
    expect([...BROWSER_SESSION_COALESCABLE_SCOPES].sort()).toEqual(
      entries
        .filter(([, entry]) => entry.browserSessionCoalescable === true)
        .map(([scope]) => scope)
        .sort()
    );
    for (const scope of BROWSER_SESSION_COALESCABLE_SCOPES) {
      expect(BROWSER_SESSION_MINT_SCOPES.has(scope), scope).toBe(true);
      const entry = utsScopeEntry(scope);
      expect(entry?.stepUp, scope).toBe(false);
      expect(entry?.privileged, scope).toBe(false);
      expect(entry?.subjects.kind === 'staff', scope).toBe(false);
    }
    for (const scope of BFF_RESOURCE_SCOPES) {
      expect(BROWSER_SESSION_MINT_SCOPES.has(scope), scope).toBe(true);
    }
    expect(BROWSER_SESSION_MINT_SCOPES.has('session-sync:grants.exchange')).toBe(false);
    expect(BROWSER_SESSION_MINT_SCOPES.has('kilo-api:dev-fixtures.write')).toBe(false);
  });
});

describe('UTS endpoints', () => {
  it('fixes the issuer and key set URL of each environment', () => {
    expect(UTS_ENDPOINTS).toEqual({
      production: {
        issuer: 'https://uts.kiloapps.io',
        feedOrigin: 'https://uts-feed.kiloapps.io',
        jwksUri: 'https://uts-feed.kiloapps.io/.well-known/jwks.json',
      },
      development: {
        issuer: 'http://localhost:8800',
        feedOrigin: 'http://localhost:8801',
        jwksUri: 'http://localhost:8801/.well-known/jwks.json',
      },
    });
  });

  it('fixes the key-set cache limits and the oldest-age header name', () => {
    expect(UTS_JWKS_MAX_AGE_SECONDS).toBe(300);
    expect(UTS_JWKS_STALE_IF_ERROR_SECONDS).toBe(86400);
    expect(UTS_JWKS_OLDEST_AGE_HEADER).toBe('Kilo-Key-Set-Oldest-Age');
  });

  it('rejects the removed staging environment', () => {
    expect(UtsEnvironmentSchema.safeParse('staging').success).toBe(false);
  });

  it('aliases the private-key JWT client assertion type onto the canonical oauth URN', () => {
    expect(UTS_CLIENT_ASSERTION_TYPE).toBe(UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER);
    expect(UTS_CLIENT_ASSERTION_TYPE).toBe(
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
    );
  });
});

describe('the device list contract', () => {
  const device = {
    sid: '4f1c3a52-8f0e-4d7e-9c4b-2a1e6b5d7c90',
    client_id: 'kilo-cli',
    device_label: 'MacBook Pro',
    platform: 'darwin',
    org: null,
    signed_in_at: 1_700_000_000,
    last_used_at: 1_700_100_000,
    expires_at: 1_701_000_000,
  };

  it('fixes the path and bound, and accepts a personal and an organization device', () => {
    expect(UTS_DEVICE_LIST_PATH).toBe('/account/devices/list');
    expect(UTS_DEVICE_LIST_MAX).toBe(100);
    expect(DeviceListSchema.parse({ devices: [] })).toEqual({ devices: [] });
    expect(DeviceGrantSchema.parse(device)).toEqual(device);
    expect(
      DeviceGrantSchema.parse({ ...device, org: '4f1c3a52-8f0e-4d7e-9c4b-2a1e6b5d7c91' }).org
    ).toBe('4f1c3a52-8f0e-4d7e-9c4b-2a1e6b5d7c91');
  });

  it('refuses more than the bound, an uppercase sid, extra members and empty labels', () => {
    expect(
      DeviceListSchema.safeParse({ devices: Array(UTS_DEVICE_LIST_MAX + 1).fill(device) }).success
    ).toBe(false);
    expect(DeviceGrantSchema.safeParse({ ...device, sid: device.sid.toUpperCase() }).success).toBe(
      false
    );
    expect(DeviceGrantSchema.safeParse({ ...device, extra: 1 }).success).toBe(false);
    expect(DeviceGrantSchema.safeParse({ ...device, device_label: '' }).success).toBe(false);
    expect(DeviceGrantSchema.safeParse({ ...device, signed_in_at: 0 }).success).toBe(false);
  });
});

describe('the AI gateway resource', () => {
  it('has one fixed origin per environment for kilo-gateway', () => {
    const origins = {
      production: 'https://ai-gateway.kilo.ai',
      development: 'http://localhost:3010',
    } as const;
    for (const environment of ['production', 'development'] as const) {
      expect(resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE)).toBe(origins[environment]);
      expect(audienceOfResource(origins[environment], environment)).toBe('kilo-gateway');
      expect(audienceOfResource('urn:kilo:service:kilo-gateway', environment)).toBe('kilo-gateway');
      for (const other of ['production', 'development'] as const) {
        if (other !== environment) {
          expect(audienceOfResource(origins[other], environment)).toBeNull();
        }
      }
    }
    expect(utsScopeEntry(KILO_GATEWAY_INFERENCE_SCOPE)?.audience).toBe('kilo-gateway');
    expect(utsScopeEntry(KILO_GATEWAY_PROFILE_READ_SCOPE)?.audience).toBe('kilo-gateway');
  });

  it.each([
    ['production', 'https://ai-gateway.kilo.ai'],
    ['development', 'http://localhost:3010'],
  ] as const)(
    'names each public inference endpoint of %s as its own exact resource',
    (environment, origin) => {
      for (const path of KILO_GATEWAY_ENDPOINT_PATHS) {
        expect(gatewayEndpointResource(environment, path)).toBe(`${origin}${path}`);
        expect(audienceOfResource(`${origin}${path}`, environment)).toBe('kilo-gateway');
      }
      for (const near of [
        `${origin}/`,
        `${origin}/api/v1`,
        `${origin}/api/v1/chat`,
        `${origin}/api/v1/chat/completions/`,
        `${origin}/api/v1/chat/completions?stream=true`,
        `${origin}/api/v1/internal/benchmark/case-inference`,
        `${origin}${KILO_GATEWAY_ENDPOINT_PATHS[0]}`.toUpperCase(),
      ]) {
        expect(audienceOfResource(near, environment)).toBeNull();
      }
      expect(gatewayEndpointResource(environment, '/api/v1/systemone')).toBe(
        `${origin}/api/v1/systemone`
      );
      expect(gatewayEndpointResource(environment, KILO_GATEWAY_PROFILE_PATH)).toBe(
        `${origin}${KILO_GATEWAY_PROFILE_PATH}`
      );
      expect(audienceOfResource(`${origin}${KILO_GATEWAY_PROFILE_PATH}`, environment)).toBe(
        'kilo-gateway'
      );
      expect(gatewayProtectedResourceScopes(KILO_GATEWAY_PROFILE_PATH)).toEqual([
        KILO_GATEWAY_PROFILE_READ_SCOPE,
      ]);
      expect(gatewayProtectedResourceScopes('/api/v1/chat/completions')).toEqual([
        KILO_GATEWAY_INFERENCE_SCOPE,
      ]);
      expect(
        gatewayProtectedResourceScopes('/api/v1/internal/benchmark/case-inference')
      ).toBeNull();
      expect(gatewayEndpointResource(environment, '/api/v1/chat/completions/')).toBeNull();
    }
  );

  it('accepts an endpoint resource only in the environment that serves its origin', () => {
    const path = KILO_GATEWAY_ENDPOINT_PATHS[0];
    expect(audienceOfResource(`https://ai-gateway.kilo.ai${path}`, 'development')).toBeNull();
    expect(audienceOfResource(`https://ai-gateway.kilo.ai${path}`, 'production')).toBe(
      'kilo-gateway'
    );
    expect(audienceOfResource(`http://localhost:3010${path}`, 'development')).toBe('kilo-gateway');
    expect(audienceOfResource(`http://localhost:3010${path}`, 'production')).toBeNull();
  });
});

describe('the canonical service audiences', () => {
  it('re-exports the audience identifiers defined once in sts-contracts', () => {
    expect(KILO_API_AUDIENCE).toBe(CANONICAL_KILO_API_AUDIENCE);
    expect(KILO_API_AUDIENCE).toBe('kilo-api');
    expect(KILO_GATEWAY_AUDIENCE).toBe(CANONICAL_KILO_GATEWAY_AUDIENCE);
    expect(KILO_GATEWAY_AUDIENCE).toBe('kilo-gateway');
    expect(CLOUD_AGENT_NEXT_AUDIENCE).toBe(CANONICAL_CLOUD_AGENT_NEXT_AUDIENCE);
    expect(CLOUD_AGENT_NEXT_AUDIENCE).toBe('cloud-agent-next');
  });

  it('derives the Pages UTS scopes from the canonical Pages deployment registry', () => {
    expect(PAGES_TOOLS_USE_SCOPE).toBe(PAGES_DEPLOYMENTS.pages.utsScope);
    expect(PAGES_DEV_TOOLS_USE_SCOPE).toBe(PAGES_DEPLOYMENTS['pages-dev'].utsScope);
    expect(PAGES_TOOLS_USE_SCOPE).toBe('pages:tools.use');
    expect(PAGES_DEV_TOOLS_USE_SCOPE).toBe('pages-dev:tools.use');
  });
});

describe('the AI attribution resource', () => {
  it('keeps the audience, scopes and origins on one canonical audience value', () => {
    expect(AI_ATTRIBUTION_AUDIENCE).toBe('ai-attribution');
    expect(AI_ATTRIBUTION_IDENTITY_READ_SCOPE).toBe('ai-attribution:identity.read');
    expect(AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE).toBe('ai-attribution:attributions.write');
    expect(resourceOriginOf('production', AI_ATTRIBUTION_AUDIENCE)).toBe(
      'https://ai-attribution.kiloapps.io'
    );
    const developmentOrigin = resourceOriginOf('development', AI_ATTRIBUTION_AUDIENCE);
    expect(audienceOfResource('https://ai-attribution.kiloapps.io', 'production')).toBe(
      AI_ATTRIBUTION_AUDIENCE
    );
    if (developmentOrigin === null) throw new Error('expected a development origin');
    expect(audienceOfResource(developmentOrigin, 'development')).toBe(AI_ATTRIBUTION_AUDIENCE);
    for (const scope of [
      AI_ATTRIBUTION_IDENTITY_READ_SCOPE,
      AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE,
    ]) {
      expect(utsScopeEntry(scope)?.audience).toBe(AI_ATTRIBUTION_AUDIENCE);
      expect(BFF_RESOURCE_SCOPES.has(scope)).toBe(true);
    }
  });
});

describe('the account-wide instance roster scope', () => {
  it('is one explicit, session-bound read of the account roster on Session Ingest', () => {
    const entry = utsScopeEntry(SESSION_INGEST_INSTANCES_READ_SCOPE);
    expect(entry).toMatchObject({
      audience: 'session-ingest',
      allowedClients: ['kilo-web'],
      requiresSession: true,
      requiresOrgClaim: false,
      accountOnly: true,
      patEligible: false,
      delegable: false,
      thirdPartySafe: false,
      issuance: 'grant',
      consentText: null,
    });
    expect(resourceOriginOf('production', 'session-ingest')).toBe('https://ingest.kilosessions.ai');
  });
});

describe('the session-sync resource origin', () => {
  it('keys the session-sync audience by the canonical production origin', () => {
    expect(SESSION_SYNC_PRODUCTION_ORIGIN).toBe('https://session-sync.kiloapps.io');
    expect(UTS_RESOURCE_ORIGINS.production[SESSION_SYNC_PRODUCTION_ORIGIN]).toBe('session-sync');
    expect(resourceOriginOf('production', 'session-sync')).toBe('https://session-sync.kiloapps.io');
  });
});

describe('the git-token-service resource origin', () => {
  it('keys the git-token-service audience by the canonical production origin', () => {
    expect(GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN).toBe('https://git-token-service.kilosessions.ai');
    expect(UTS_RESOURCE_ORIGINS.production[GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN]).toBe(
      'git-token-service'
    );
    const developmentIssuer = new URL(UTS_ENDPOINTS.development.issuer);
    const developmentOrigin = `${developmentIssuer.protocol}//${developmentIssuer.hostname}:8802`;
    expect(UTS_RESOURCE_ORIGINS.development[developmentOrigin]).toBe('git-token-service');
    expect(resourceOriginOf('production', 'git-token-service')).toBe(
      'https://git-token-service.kilosessions.ai'
    );
  });
});

describe('token kids', () => {
  it('name the signer and the key thumbprint', () => {
    const kid = tokenKid(7, THUMBPRINT);
    expect(kid).toBe(`uts-token-07-${THUMBPRINT}`);
    expect(signerOfTokenKid(kid)).toBe(7);
    expect(UtsTokenKidSchema.safeParse(kid).success).toBe(true);
  });

  it('reject signers outside the 16 and values that are not token kids', () => {
    expect(() => tokenKid(16, THUMBPRINT)).toThrow();
    expect(() => tokenKid(0, 'short')).toThrow();
    expect(signerOfTokenKid(`uts-token-16-${THUMBPRINT}`)).toBeNull();
    expect(signerOfTokenKid(`uts-feed-00-${THUMBPRINT}`)).toBeNull();
    expect(UtsTokenKidSchema.safeParse(`uts-token-16-${THUMBPRINT}`).success).toBe(false);
  });
});

describe('ES384 OIDC keys', () => {
  const es384 = (signer: number) => ({
    kty: 'EC' as const,
    crv: 'P-384' as const,
    x: 'X'.repeat(64),
    y: 'Y'.repeat(64),
    kid: oidcKid(signer, THUMBPRINT),
    alg: 'ES384' as const,
    use: 'sig' as const,
  });

  it('name the signer under their own prefix and never parse as a token or feed kid', () => {
    const kid = oidcKid(7, THUMBPRINT);
    expect(kid).toBe(`uts-oidc-07-${THUMBPRINT}`);
    expect(signerOfOidcKid(kid)).toBe(7);
    expect(signerOfTokenKid(kid)).toBeNull();
    expect(feedOfFeedKid(kid)).toBeNull();
    expect(UtsTokenKidSchema.safeParse(kid).success).toBe(false);
    expect(signerOfOidcKid(tokenKid(7, THUMBPRINT))).toBeNull();
    expect(signerOfOidcKid(`uts-oidc-16-${THUMBPRINT}`)).toBeNull();
    expect(() => oidcKid(16, THUMBPRINT)).toThrow();
  });

  it('are published only as P-384 public keys under an OIDC kid', () => {
    expect(UtsJwksSchema.safeParse({ keys: [jwk(0), es384(0)] }).success).toBe(true);
    for (const broken of [
      { kid: tokenKid(0, THUMBPRINT) },
      { kid: feedKid(0, THUMBPRINT) },
      { crv: 'P-256' },
      { alg: 'ES256' },
      { x: 'X'.repeat(43) },
      { y: undefined },
      { d: 'D'.repeat(64) },
    ]) {
      expect(
        UtsJwksSchema.safeParse({ keys: [{ ...es384(0), ...broken }] }).success,
        JSON.stringify(broken)
      ).toBe(false);
    }
  });

  it('can be named in an emergency removal like a token key, and a feed key cannot', () => {
    for (const [kid, accepted] of [
      [tokenKid(3, THUMBPRINT), true],
      [oidcKid(3, THUMBPRINT), true],
      [feedKid(1, THUMBPRINT), false],
      [`uts-oidc-16-${THUMBPRINT}`, false],
    ] as const) {
      expect(RevokeKidRequestSchema.safeParse({ kid }).success, kid).toBe(accepted);
      expect(signerOfSignerKid(kid), kid).toBe(accepted ? 3 : null);
    }
  });

  it('are accepted in the entry of their own signer only', () => {
    const entry = (signer: number, key: UtsPublicJwk) =>
      SignerKeysEntrySchema.safeParse({
        signer,
        status: 'ok',
        keys: [jwk(signer), key],
        readAt: 1,
      }).success;
    expect(entry(3, es384(3))).toBe(true);
    expect(entry(3, es384(4))).toBe(false);
    // An Ed25519 key stays bound to the token prefix.
    expect(entry(3, { ...jwk(3), kid: oidcKid(3, THUMBPRINT) })).toBe(false);
  });

  it('never make a signer entry on their own: it needs a token key', () => {
    expect(
      SignerKeysEntrySchema.safeParse({ signer: 3, status: 'ok', keys: [es384(3)], readAt: 1 })
        .success
    ).toBe(false);
  });

  it('are named as evicted by an OIDC kid only', () => {
    const answer = (evictedOidcKids: string[]) =>
      SignerKeysAnswerSchema.safeParse({
        signers: Array.from({ length: UTS_SIGNER_COUNT }, (_, signer) => ({
          signer,
          status: 'unavailable',
        })),
        evictedOidcKids,
      });
    const kid = oidcKid(3, THUMBPRINT);
    expect(answer([kid]).data?.evictedOidcKids).toEqual([kid]);
    expect(answer([tokenKid(3, THUMBPRINT)]).success).toBe(false);
  });
});

describe('UtsJwksSchema', () => {
  it('accepts Ed25519 public keys and rejects private parts, other key types and duplicate kids', () => {
    expect(UtsJwksSchema.parse({ keys: [jwk(0), jwk(1)] }).keys).toHaveLength(2);
    expect(UtsJwksSchema.safeParse({ keys: [{ ...jwk(0), d: THUMBPRINT }] }).success).toBe(false);
    expect(UtsJwksSchema.safeParse({ keys: [{ ...jwk(0), crv: 'X25519' }] }).success).toBe(false);
    expect(UtsJwksSchema.safeParse({ keys: [jwk(0), jwk(0)] }).success).toBe(false);
    expect(UtsJwksSchema.safeParse({ keys: [] }).success).toBe(false);
  });

  it('is a key set jose verifies an EdDSA at+jwt against', async () => {
    const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    const exported = await exportJWK(pair.publicKey);
    const x = String(exported.x);
    const kid = tokenKid(4, await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x }));
    const jwks = UtsJwksSchema.parse({ keys: [{ ...jwk(4, x), kid }] });
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      iss: 'https://uts.kiloapps.io',
      aud: 'gateway',
      scope: 'gateway:models.read',
      iat: now,
      exp: now + 600,
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .sign(pair.privateKey);
    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
      issuer: 'https://uts.kiloapps.io',
      audience: 'gateway',
      typ: 'at+jwt',
      algorithms: ['EdDSA'],
    });
    expect(payload.scope).toBe('gateway:models.read');
  });
});

describe('feed kids', () => {
  it('name the feed object and the key thumbprint, and never parse as a token kid', () => {
    const kid = feedKid(1, THUMBPRINT);
    expect(kid).toBe(`uts-feed-1-${THUMBPRINT}`);
    expect(kid.startsWith(UTS_FEED_KID_PREFIX)).toBe(true);
    expect(feedOfFeedKid(kid)).toBe(1);
    expect(signerOfTokenKid(kid)).toBeNull();
    expect(feedOfFeedKid(tokenKid(1, THUMBPRINT))).toBeNull();
    expect(tokenKid(1, THUMBPRINT).startsWith(UTS_TOKEN_KID_PREFIX)).toBe(true);
  });

  it('reject feed objects outside the two', () => {
    expect(() => feedKid(2, THUMBPRINT)).toThrow();
    expect(feedOfFeedKid(`uts-feed-2-${THUMBPRINT}`)).toBeNull();
  });
});

describe('SignerKeysAnswerSchema', () => {
  const READ_AT = 1_800_000_000_000;
  const signers = (): SignerKeysEntry[] =>
    Array.from({ length: 16 }, (_, signer) => ({
      signer,
      status: 'ok',
      keys: [jwk(signer)],
      readAt: READ_AT,
    }));
  const feedJwk = (feed: number, x = THUMBPRINT): UtsPublicJwk => ({
    ...jwk(0, x),
    kid: feedKid(feed, x),
  });
  const feeds = (): FeedKeysEntry[] =>
    [0, 1].map(feed => ({ feed, status: 'ok', keys: [feedJwk(feed)], readAt: READ_AT }));

  it('accepts every signer and feed object exactly once, each with its keys and read time or a failure', () => {
    const answer = signers();
    answer[3] = { signer: 3, status: 'misconfigured' };
    answer[7] = { signer: 7, status: 'unavailable' };
    const feedEntries = feeds();
    feedEntries[1] = { feed: 1, status: 'unavailable' };
    const parsed = SignerKeysAnswerSchema.parse({ signers: answer, feeds: feedEntries });
    expect(parsed.signers[7]).toEqual({ signer: 7, status: 'unavailable' });
    expect(parsed.feeds?.[1]).toEqual({ feed: 1, status: 'unavailable' });
    const failing = Array.from({ length: 16 }, (_, signer) => ({ signer, status: 'unavailable' }));
    expect(SignerKeysAnswerSchema.safeParse({ signers: failing, feeds: feeds() }).success).toBe(
      true
    );
    const withoutReadTime = Array.from({ length: 16 }, (_, signer) => ({
      signer,
      status: 'ok',
      keys: [jwk(signer)],
    }));
    expect(
      SignerKeysAnswerSchema.safeParse({ signers: withoutReadTime, feeds: feeds() }).success
    ).toBe(false);
    // An answer from a mint Worker of the previous release has no `feeds`; it is accepted for one
    // release.
    expect(SignerKeysAnswerSchema.safeParse({ signers: signers() }).success).toBe(true);
    // A field a later mint Worker adds is dropped, so a feed Worker that does not know it yet keeps
    // serving keys during a deploy or after its own rollback.
    const later = SignerKeysReadSchema.safeParse({
      status: 'answered',
      answer: { signers: signers(), feeds: feeds(), later: true },
      later: true,
    });
    expect(later.success && later.data).toEqual({
      status: 'answered',
      answer: { signers: signers(), feeds: feeds() },
    });
    // The one top-level field this release names: the signers whose keys are held from an
    // earlier read. An earlier mint Worker omits it; an earlier feed Worker drops it.
    const held = { signers: signers(), heldSigners: [5] };
    expect(SignerKeysAnswerSchema.parse(held)).toEqual(held);
    expect(
      SignerKeysAnswerSchema.safeParse({ signers: signers(), heldSigners: [16] }).success
    ).toBe(false);
  });

  it('names the signer-keys entrypoint, holds keys 24 hours, and reads its wire results', () => {
    expect(UTS_SIGNER_KEYS_ENTRYPOINT).toBe('SignerKeys');
    expect(UTS_SIGNER_KEYS_HOLD_MS).toBe(24 * 60 * 60 * 1000);
    expect(UTS_KEY_SET_COPY_MS).toBe(5 * 1000);
    expect(UTS_KEY_SET_SHARD_DEADLINE_MS).toBe(8 * 1000);
    const answer = { signers: signers(), feeds: feeds() };
    expect(SignerKeysReadSchema.parse({ status: 'answered', answer })).toEqual({
      status: 'answered',
      answer,
    });
    expect(SignerKeysReadSchema.parse({ status: 'refused' })).toEqual({ status: 'refused' });
    expect(SignerKeysReadSchema.parse({ status: 'misconfigured' })).toEqual({
      status: 'misconfigured',
    });
    expect(SignerKeysReadSchema.safeParse({ status: 'answered' }).success).toBe(false);
    expect(
      SignerKeysReadSchema.safeParse({ status: 'answered', answer: { signers: [], feeds: [] } })
        .success
    ).toBe(false);
  });

  it('rejects a missing or repeated signer or feed object, a kid of another object, and a kid twice', () => {
    const parse = (signerEntries: unknown[], feedEntries: unknown[] = feeds()) =>
      SignerKeysAnswerSchema.safeParse({ signers: signerEntries, feeds: feedEntries }).success;
    expect(parse(signers().slice(1))).toBe(false);
    const repeated = signers();
    repeated[1] = { signer: 0, status: 'unavailable' };
    expect(parse(repeated)).toBe(false);
    const foreignKid = signers();
    foreignKid[2] = { signer: 2, status: 'ok', keys: [jwk(3)], readAt: READ_AT };
    expect(parse(foreignKid)).toBe(false);
    const twice = signers();
    twice[5] = { signer: 5, status: 'ok', keys: [jwk(5), jwk(5)], readAt: READ_AT };
    expect(parse(twice)).toBe(false);
    expect(parse(signers(), feeds().slice(1))).toBe(false);
    expect(parse(signers(), [feeds()[0], feeds()[0]])).toBe(false);
    expect(
      parse(signers(), [{ feed: 0, status: 'ok', keys: [feedJwk(1)], readAt: READ_AT }, feeds()[1]])
    ).toBe(false);
    const tokenKeyAsFeedKey = { feed: 0, status: 'ok', keys: [jwk(0)], readAt: READ_AT };
    expect(parse(signers(), [tokenKeyAsFeedKey, feeds()[1]])).toBe(false);
  });
});

describe('revocation feed shapes', () => {
  const list: RevocationListWire = {
    revoked_before: { 'user-a': 1_800_000_000 },
    revoked_sids: ['grant-1'],
    revoked_kids: [],
    revoked_pat_ids: [],
    blocked_accounts: [],
  };

  it('fix the head type, paths and entrypoint names', () => {
    expect(FEED_HEAD_TYPE).toBe('kilo-feed-head+jwt');
    expect(FEED_MAX_FUTURE_MS).toBe(5_000);
    expect(UTS_FEED_HEAD_PATH).toBe('/revocation/head');
    expect(UTS_FEED_LIST_PATH_PREFIX).toBe('/revocation/list/');
    expect(UTS_FEED_LISTS_PATH).toBe('/revocation/lists');
    expect(UTS_BOOTSTRAP_PATH).toBe('/revocation/bootstrap');
    expect(UTS_FEED_READER_ENTRYPOINT).toBe('FeedReader');
    expect(UTS_FEED_READS_ENTRYPOINT).toBe('FeedReads');
  });

  it('accept the head payload and list UTS publishes and nothing more', () => {
    expect(FeedHeadPayloadSchema.parse({ iat: 1, list_hash: THUMBPRINT })).toEqual({
      iat: 1,
      list_hash: THUMBPRINT,
    });
    expect(FeedHeadPayloadSchema.safeParse({ iat: 1, list_hash: 'x' }).success).toBe(false);
    expect(FeedHeadPayloadSchema.parse({ iat: 1, list_hash: THUMBPRINT, rev: 10 })).toEqual({
      iat: 1,
      list_hash: THUMBPRINT,
      rev: 10,
    });
    expect(
      FeedHeadPayloadSchema.safeParse({ iat: 1, list_hash: THUMBPRINT, rev: -1 }).success
    ).toBe(false);
    expect(
      FeedHeadPayloadSchema.safeParse({ iat: 1, list_hash: THUMBPRINT, rev: 1.5 }).success
    ).toBe(false);
    expect(
      FeedHeadPayloadSchema.safeParse({
        iat: 1,
        list_hash: THUMBPRINT,
        rev: Number.MAX_SAFE_INTEGER,
      }).success
    ).toBe(true);
    expect(
      FeedHeadPayloadSchema.safeParse({
        iat: 1,
        list_hash: THUMBPRINT,
        rev: Number.MAX_SAFE_INTEGER + 1,
      }).success
    ).toBe(false);
    expect(RevocationListWireSchema.parse(list)).toEqual(list);
    expect(RevocationListWireSchema.safeParse({ ...list, revoked_sids: [''] }).success).toBe(false);
  });

  it('fixes the shard count at 16 and accepts exactly that many shard hashes beside list_hash', () => {
    expect(FEED_SHARD_COUNT).toBe(16);
    const shards = Array.from({ length: FEED_SHARD_COUNT }, () => THUMBPRINT);
    // Absent is the legacy head every earlier release sends and accepts.
    expect(FeedHeadPayloadSchema.parse({ iat: 1, list_hash: THUMBPRINT })).toEqual({
      iat: 1,
      list_hash: THUMBPRINT,
    });
    expect(FeedHeadPayloadSchema.parse({ iat: 1, list_hash: THUMBPRINT, rev: 3, shards })).toEqual({
      iat: 1,
      list_hash: THUMBPRINT,
      rev: 3,
      shards,
    });
    expect(
      FeedHeadPayloadSchema.safeParse({ iat: 1, list_hash: THUMBPRINT, shards: shards.slice(1) })
        .success
    ).toBe(false);
    expect(
      FeedHeadPayloadSchema.safeParse({
        iat: 1,
        list_hash: THUMBPRINT,
        shards: [...shards, THUMBPRINT],
      }).success
    ).toBe(false);
    expect(
      FeedHeadPayloadSchema.safeParse({
        iat: 1,
        list_hash: THUMBPRINT,
        shards: [...shards.slice(1), 'x'],
      }).success
    ).toBe(false);
  });

  it('refuses unknown keys on producer schemas and weakened canonical constraints', () => {
    expect(
      FeedHeadPayloadSchema.safeParse({ iat: 1, list_hash: THUMBPRINT, extra: true }).success
    ).toBe(false);
    expect(RevocationListWireSchema.safeParse({ ...list, extra: true }).success).toBe(false);
    expect(FeedListHashSchema.safeParse('A'.repeat(42)).success).toBe(false);
    expect(FeedListHashSchema.safeParse('A'.repeat(43)).success).toBe(true);
  });

  it('accept a FeedReads head with no list, with the opt-in list, and nothing beyond the bound', () => {
    const headOnly = { status: 'ok', head: 'a.b.c', listHash: THUMBPRINT, issuedAt: 1 };
    // The shape every earlier release sends and accepts: no `list` field at all.
    expect(FeedReadsHeadSchema.parse(headOnly)).toEqual(headOnly);
    expect(FeedReadsHeadSchema.parse({ ...headOnly, list: '{"revoked_before":{}}' })).toEqual({
      ...headOnly,
      list: '{"revoked_before":{}}',
    });
    const atBound = 'x'.repeat(FEED_READS_LIST_MAX_LENGTH);
    expect(FeedReadsHeadSchema.safeParse({ ...headOnly, list: atBound }).success).toBe(true);
    expect(FeedReadsHeadSchema.safeParse({ ...headOnly, list: `${atBound}x` }).success).toBe(false);
    expect(FeedReadsHeadSchema.safeParse({ ...headOnly, list: '' }).success).toBe(false);
    expect(FeedReadsHeadSchema.safeParse({ ...headOnly, extra: true }).success).toBe(false);
    expect(FeedReadsHeadSchema.parse({ status: 'unavailable' })).toEqual({
      status: 'unavailable',
    });
  });

  it('accepts a FeedReads list only up to the same bound', () => {
    const atBound = 'x'.repeat(FEED_READS_LIST_MAX_LENGTH);
    expect(FeedReadsListSchema.safeParse({ status: 'ok', list: atBound }).success).toBe(true);
    expect(FeedReadsListSchema.safeParse({ status: 'ok', list: `${atBound}x` }).success).toBe(
      false
    );
    expect(FeedReadsListSchema.safeParse({ status: 'ok', list: '' }).success).toBe(false);
  });

  it('accepts a batched list answer only with one entry per hash within the shard bound', () => {
    const atBound = 'x'.repeat(FEED_READS_LIST_MAX_LENGTH);
    expect(
      FeedReadsListsSchema.parse({
        status: 'ok',
        lists: [{ status: 'ok', list: atBound }, { status: 'not_found' }],
      })
    ).toEqual({
      status: 'ok',
      lists: [{ status: 'ok', list: atBound }, { status: 'not_found' }],
    });
    expect(FeedReadsListsSchema.safeParse({ status: 'ok', lists: [] }).success).toBe(false);
    expect(
      FeedReadsListsSchema.safeParse({
        status: 'ok',
        lists: Array.from({ length: FEED_SHARD_COUNT + 1 }, () => ({ status: 'not_found' })),
      }).success
    ).toBe(false);
    expect(
      FeedReaderListsSchema.parse({
        status: 'ok',
        lists: [{ status: 'ok', list: new Uint8Array([1]) }, { status: 'not_found' }],
      })
    ).toMatchObject({ status: 'ok' });
    expect(
      FeedListHashesSchema.safeParse(Array.from({ length: FEED_SHARD_COUNT }, () => THUMBPRINT))
        .success
    ).toBe(true);
    expect(FeedListHashesSchema.safeParse([]).success).toBe(false);
    expect(FeedListHashesSchema.safeParse(['not-a-hash']).success).toBe(false);
  });

  it('bounds each batched list and the whole batch for both list answer shapes', () => {
    // The batch budget leaves room for RPC message framing inside Cloudflare's 32 MiB limit.
    expect(FEED_LISTS_MAX_TOTAL_BYTES).toBeLessThan(32 * 1024 * 1024);
    expect(FEED_LISTS_MAX_TOTAL_BYTES).toBeGreaterThan(UTS_FEED_LIST_BODY_LIMIT);
    expect(FeedReadsListsSchema.parse({ status: 'too_large' })).toEqual({ status: 'too_large' });
    expect(FeedReaderListsSchema.parse({ status: 'too_large' })).toEqual({ status: 'too_large' });
    const tenMiB = 'x'.repeat(10 * 1024 * 1024);
    // Two 10 MiB lists total 20 MiB: each is under the per-list bound and the batch is under
    // the 32 MiB aggregate budget.
    expect(
      FeedReadsListsSchema.safeParse({
        status: 'ok',
        lists: [
          { status: 'ok', list: tenMiB },
          { status: 'ok', list: tenMiB },
        ],
      }).success
    ).toBe(true);
    // Three 11 MiB lists total 33 MiB, over the aggregate budget.
    const elevenMiBText = 'x'.repeat(11 * 1024 * 1024);
    expect(
      FeedReadsListsSchema.safeParse({
        status: 'ok',
        lists: [
          { status: 'ok', list: elevenMiBText },
          { status: 'ok', list: elevenMiBText },
          { status: 'ok', list: elevenMiBText },
        ],
      }).success
    ).toBe(false);
    // The FeedReader bytes shape applies the same per-list and aggregate bounds.
    const tenMiBChunk = new Uint8Array(10 * 1024 * 1024);
    expect(
      FeedReaderListsSchema.safeParse({
        status: 'ok',
        lists: [
          { status: 'ok', list: tenMiBChunk },
          { status: 'ok', list: tenMiBChunk },
        ],
      }).success
    ).toBe(true);
    expect(
      FeedReaderListsSchema.safeParse({
        status: 'ok',
        lists: [{ status: 'ok', list: new Uint8Array(UTS_FEED_LIST_BODY_LIMIT + 1) }],
      }).success
    ).toBe(false);
    const elevenMiBChunk = new Uint8Array(11 * 1024 * 1024);
    expect(
      FeedReaderListsSchema.safeParse({
        status: 'ok',
        lists: [
          { status: 'ok', list: elevenMiBChunk },
          { status: 'ok', list: elevenMiBChunk },
          { status: 'ok', list: elevenMiBChunk },
        ],
      }).success
    ).toBe(false);
  });

  it('hash and encode list bytes as base64url without padding', async () => {
    // RFC 6234 test vector: SHA-256 of "abc".
    expect(await feedListHash(new TextEncoder().encode('abc'))).toBe(
      'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0'
    );
    const bytes = Uint8Array.from([0xfb, 0xff, 0xbf, 0x01]);
    expect(encodeBase64Url(bytes)).toBe('-_-_AQ');
    expect(decodeBase64Url('-_-_AQ')).toEqual(bytes);
    const text = new TextEncoder().encode(JSON.stringify(list));
    expect(decodeBase64Url(encodeBase64Url(text))).toEqual(text);
    expect(decodeBase64Url('')).toEqual(new Uint8Array());
  });

  it('read the feed over a FeedReader binding, validating and disposing each result', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(list));
    const disposed: string[] = [];
    // Node has `Symbol.dispose`; the ES2024 lib this package compiles against does not name it.
    const dispose: unknown = Reflect.get(Symbol, 'dispose');
    if (typeof dispose !== 'symbol') throw new Error('this runtime has no Symbol.dispose');
    const withDisposer = <T extends object>(value: T, name: string): T =>
      Object.defineProperty(value, dispose, { value: () => disposed.push(name) });
    const binding: FeedReaderBinding = {
      head: async () => withDisposer({ status: 'ok', head: 'a.b.c' }, 'head'),
      list: async hash =>
        withDisposer(
          hash === 'known' ? { status: 'ok', list: bytes } : { status: 'not_found' },
          'list'
        ),
      bootstrap: async () =>
        withDisposer(
          {
            status: 'ok',
            jwks: { keys: [] },
            keyAges: { newest: 3, oldest: 7200 },
            head: 'a.b.c',
            list: bytes,
          },
          'boot'
        ),
      jwks: async () =>
        withDisposer(
          { status: 'ok', jwks: { keys: [] }, keyAges: { newest: 2, oldest: 60 } },
          'jwks'
        ),
    };
    const sources = feedReaderSources(binding);
    expectTypeOf<Awaited<ReturnType<typeof sources.jwks>>['age']>().toEqualTypeOf<number>();
    expectTypeOf<Awaited<ReturnType<typeof sources.jwks>>['oldestAge']>().toEqualTypeOf<number>();
    const signal = new AbortController().signal;
    expect(await sources.feed.head(signal)).toBe('a.b.c');
    expect(await sources.feed.list('known', signal)).toEqual(bytes);
    await expect(sources.feed.list('other', signal)).rejects.toThrow('not_found');
    expect(await sources.bootstrap(signal)).toEqual({
      jwks: { keys: [] },
      keyAges: { newest: 3, oldest: 7200 },
      head: 'a.b.c',
      list: bytes,
    });
    expect(await sources.jwks(signal)).toEqual({ body: { keys: [] }, age: 2, oldestAge: 60 });
    expect(disposed).toEqual(['head', 'list', 'list', 'boot', 'jwks']);

    const refusing: FeedReaderBinding = {
      head: async () => ({ status: 'refused' }),
      list: async () => ({ status: 'unavailable', retryAfterSeconds: 5 }),
      // A bootstrap without key ages, or with the newest older than the oldest, is refused.
      bootstrap: async () => ({
        status: 'ok',
        jwks: { keys: [] },
        keyAges: { newest: 9, oldest: 3 },
        head: 'a.b.c',
        list: new Uint8Array(),
      }),
      jwks: async () => ({ status: 'unavailable', retryAfterSeconds: 10 }),
    };
    const refused = feedReaderSources(refusing);
    await expect(refused.feed.head(signal)).rejects.toThrow('refused');
    await expect(refused.feed.list('known', signal)).rejects.toThrow('unavailable');
    await expect(refused.bootstrap(signal)).rejects.toThrow();
    await expect(refused.jwks(signal)).rejects.toThrow('unavailable');
    await expect(
      feedReaderSources({ ...refusing, jwks: async () => ({ status: 'refused' }) }).jwks(signal)
    ).rejects.toThrow('refused');
    // An ok arm without its ages, or with the newest older than the oldest, is refused.
    for (const bad of [
      { status: 'ok', jwks: { keys: [] } },
      { status: 'ok', jwks: { keys: [] }, keyAges: { newest: 61, oldest: 60 } },
      { status: 'ok', jwks: [], keyAges: { newest: 0, oldest: 0 } },
    ]) {
      await expect(
        feedReaderSources({ ...refusing, jwks: async () => bad }).jwks(signal)
      ).rejects.toThrow();
    }
  });

  it('reads several lists in one FeedReader.lists call and falls back to single list reads', async () => {
    const signal = new AbortController().signal;
    const bytesA = new TextEncoder().encode('{"a":1}');
    const bytesB = new TextEncoder().encode('{"b":2}');
    const otherHash = 'B'.repeat(43);
    const asked: unknown[][] = [];
    const batchBinding: FeedReaderBinding = {
      head: async () => ({ status: 'ok', head: 'a.b.c' }),
      list: async () => ({ status: 'not_found' }),
      lists: async (...args: unknown[]) => {
        asked.push(args);
        return {
          status: 'ok',
          lists: [
            { status: 'ok', list: bytesA },
            { status: 'not_found' },
            { status: 'ok', list: bytesB },
          ],
        };
      },
      bootstrap: async () => ({ status: 'refused' }),
      jwks: async () => ({ status: 'refused' }),
    };
    // One batched call carries every hash; a not_found entry rejects like a single list read.
    const batch = feedReaderSources(batchBinding);
    await expect(batch.feed.lists([THUMBPRINT, otherHash, 'C'.repeat(43)], signal)).rejects.toThrow(
      'not_found'
    );
    expect(asked).toEqual([[[THUMBPRINT, otherHash, 'C'.repeat(43)]]]);
    // Every present entry is copied out of the RPC result in request order.
    const allOk = feedReaderSources({
      ...batchBinding,
      lists: async () => ({
        status: 'ok',
        lists: [
          { status: 'ok', list: bytesA },
          { status: 'ok', list: bytesB },
        ],
      }),
    });
    const lists = await allOk.feed.lists([THUMBPRINT, otherHash], signal);
    expect(lists).toEqual([bytesA, bytesB]);
    expect(lists[0]).not.toBe(bytesA);

    // A plain binding without `lists` answers through single list reads.
    const listCalls: string[] = [];
    const served = new Map([
      [THUMBPRINT, bytesA],
      [otherHash, bytesB],
    ]);
    const plain: FeedReaderBinding = {
      head: async () => ({ status: 'ok', head: 'a.b.c' }),
      list: async hash => {
        listCalls.push(hash);
        const bytes = served.get(hash);
        return bytes === undefined ? { status: 'not_found' } : { status: 'ok', list: bytes };
      },
      bootstrap: async () => ({ status: 'refused' }),
      jwks: async () => ({ status: 'refused' }),
    };
    expect(await feedReaderSources(plain).feed.lists([THUMBPRINT, otherHash], signal)).toEqual([
      bytesA,
      bytesB,
    ]);
    expect(listCalls).toEqual([THUMBPRINT, otherHash]);
    // A Worker RPC stub exposes every property as a function; an older feed Worker rejects the
    // method, and the caller falls back to single list reads.
    listCalls.length = 0;
    const older: FeedReaderBinding = {
      ...plain,
      lists: async () => {
        throw new Error('The RPC receiver does not implement the method "lists"');
      },
    };
    expect(await feedReaderSources(older).feed.lists([THUMBPRINT], signal)).toEqual([bytesA]);
    expect(listCalls).toEqual([THUMBPRINT]);
    // Other errors are not a deploy skew and propagate.
    await expect(
      feedReaderSources({
        ...plain,
        lists: async () => {
          throw new Error('batched lists failed');
        },
      }).feed.lists([THUMBPRINT], signal)
    ).rejects.toThrow('batched lists failed');
  });

  it('cancels sibling reads and stops queued reads when a fallback batch fails', async () => {
    const signal = new AbortController().signal;
    const hashes = Array.from({ length: 6 }, (_, index) => `${String(index)}${'A'.repeat(42)}`);
    const started: string[] = [];
    const { promise: allStarted, resolve: markAllStarted } = Promise.withResolvers<void>();
    const { promise: releaseSiblings, resolve: unblockSiblings } = Promise.withResolvers<void>();
    const binding: FeedReaderBinding = {
      head: async () => ({ status: 'ok', head: 'a.b.c' }),
      list: async hash => {
        started.push(hash);
        if (started.length === 4) markAllStarted();
        await allStarted;
        if (hash === hashes[0]) throw new Error('first list read failed');
        await releaseSiblings;
        return { status: 'ok', list: new Uint8Array() };
      },
      bootstrap: async () => ({ status: 'refused' }),
      jwks: async () => ({ status: 'refused' }),
    };
    const pending = feedReaderSources(binding).feed.lists(hashes, signal);
    await expect(pending).rejects.toThrow('first list read failed');
    // Resolve the sibling reads after the failure and let their continuations run: the first
    // bounded wave ran, and no queued read started.
    unblockSiblings();
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    expect(started.sort()).toEqual(hashes.slice(0, 4).sort());
  });

  it('carries a large valid batch and size refusals through the RPC list transport', async () => {
    const signal = new AbortController().signal;
    const otherHash = 'B'.repeat(43);
    const tenMiBA = new Uint8Array(10 * 1024 * 1024);
    const tenMiBB = new Uint8Array(10 * 1024 * 1024).fill(1);
    const large = feedReaderSources({
      head: async () => ({ status: 'ok', head: 'a.b.c' }),
      list: async () => ({ status: 'not_found' }),
      lists: async () => ({
        status: 'ok',
        lists: [
          { status: 'ok', list: tenMiBA },
          { status: 'ok', list: tenMiBB },
        ],
      }),
      bootstrap: async () => ({ status: 'refused' }),
      jwks: async () => ({ status: 'refused' }),
    });
    // Two 10 MiB lists: each is under the per-list bound and the batch is over the old
    // single-list body cap but within the RPC batch budget.
    const lists = await large.feed.lists([THUMBPRINT, otherHash], signal);
    expect(lists.map(list => list.byteLength)).toEqual([tenMiBA.byteLength, tenMiBB.byteLength]);
    const refused = feedReaderSources({
      head: async () => ({ status: 'ok', head: 'a.b.c' }),
      list: async () => ({ status: 'not_found' }),
      lists: async () => ({ status: 'too_large' }),
      bootstrap: async () => ({ status: 'refused' }),
      jwks: async () => ({ status: 'refused' }),
    });
    await expect(refused.feed.lists([THUMBPRINT, otherHash], signal)).rejects.toThrow('too_large');
  });

  it('passes a held list hash to the FeedReader and carries an inline list back', async () => {
    const signal = new AbortController().signal;
    const bytes = new TextEncoder().encode('{"revoked_sids":[]}');
    const asked: unknown[][] = [];
    const binding = (head: FeedReaderBinding['head']): FeedReaderBinding => ({
      head,
      list: async () => ({ status: 'not_found' }),
      bootstrap: async () => ({ status: 'refused' }),
      jwks: async () => ({ status: 'refused' }),
    });
    // A newer feed Worker: head-only unasked, the changed list inline when the held hash differs.
    const newer = feedReaderSources(
      binding(async (...args: unknown[]) => {
        asked.push(args);
        return args[0] === undefined
          ? { status: 'ok', head: 'a.b.c' }
          : { status: 'ok', head: 'a.b.c', list: bytes };
      })
    );
    expect(await newer.feed.head(signal)).toBe('a.b.c');
    expect(await newer.feed.head(signal, 'held-list-hash')).toEqual({ head: 'a.b.c', list: bytes });
    // Unasked, no argument crosses the binding at all; asked, exactly the held hash does.
    expect(asked).toEqual([[], [{ heldListHash: 'held-list-hash' }]]);
    // An older feed Worker ignores the argument and answers head-only: the caller still gets
    // the legacy string answer, never an object without a list pretending to carry one.
    const older = feedReaderSources(binding(async () => ({ status: 'ok', head: 'a.b.c' })));
    expect(await older.feed.head(signal, 'held-list-hash')).toBe('a.b.c');
    // The schema accepts the legacy head-only answer and the inline one, and no other list.
    expect(FeedReaderHeadSchema.parse({ status: 'ok', head: 'a.b.c' })).toEqual({
      status: 'ok',
      head: 'a.b.c',
    });
    expect(FeedReaderHeadSchema.parse({ status: 'ok', head: 'a.b.c', list: bytes })).toEqual({
      status: 'ok',
      head: 'a.b.c',
      list: bytes,
    });
    expect(() =>
      FeedReaderHeadSchema.parse({ status: 'ok', head: 'a.b.c', list: 'text' })
    ).toThrow();
  });

  it('forwards a provided STS token as trailing auth and keeps tokenless calls byte-identical', async () => {
    const signal = new AbortController().signal;
    const bytes = new TextEncoder().encode('{}');
    const calls: unknown[][] = [];
    const binding: FeedReaderBinding = {
      head: async (...args: unknown[]) => {
        calls.push(['head', ...args]);
        return { status: 'ok', head: 'a.b.c' };
      },
      list: async (...args: unknown[]) => {
        calls.push(['list', ...args]);
        return { status: 'ok', list: bytes };
      },
      lists: async (...args: unknown[]) => {
        calls.push(['lists', ...args]);
        return { status: 'ok', lists: [{ status: 'ok', list: bytes }] };
      },
      bootstrap: async (...args: unknown[]) => {
        calls.push(['bootstrap', ...args]);
        return {
          status: 'ok',
          jwks: { keys: [] },
          keyAges: { newest: 1, oldest: 2 },
          head: 'a.b.c',
          list: bytes,
        };
      },
      jwks: async (...args: unknown[]) => {
        calls.push(['jwks', ...args]);
        return { status: 'ok', jwks: { keys: [] }, keyAges: { newest: 1, oldest: 2 } };
      },
    };
    const authed = feedReaderSources(binding, async () => 'sts-token-1');
    await authed.feed.head(signal);
    await authed.feed.head(signal, 'held-hash');
    await authed.feed.list('some-hash', signal);
    await authed.feed.lists(['some-hash'], signal);
    await authed.bootstrap(signal);
    await authed.jwks(signal);
    expect(calls).toEqual([
      ['head', undefined, 'sts-token-1'],
      ['head', { heldListHash: 'held-hash' }, 'sts-token-1'],
      ['list', 'some-hash', 'sts-token-1'],
      ['lists', ['some-hash'], 'sts-token-1'],
      ['bootstrap', { incompleteSigners: true }, 'sts-token-1'],
      ['jwks', { incompleteSigners: true }, 'sts-token-1'],
    ]);
    calls.length = 0;
    // No provider, and a provider resolving undefined, both keep the legacy argument lists.
    const legacy = feedReaderSources(binding);
    await legacy.feed.head(signal);
    await legacy.feed.list('some-hash', signal);
    await legacy.feed.lists(['some-hash'], signal);
    const undef = feedReaderSources(binding, async () => undefined);
    await undef.feed.head(signal);
    await undef.jwks(signal);
    expect(calls).toEqual([
      ['head'],
      ['list', 'some-hash'],
      ['lists', ['some-hash']],
      ['head'],
      ['jwks', { incompleteSigners: true }],
    ]);
  });

  it('races a hung auth provider against the signal and never calls the binding', async () => {
    const bindingCalls: string[] = [];
    const binding: FeedReaderBinding = {
      head: async () => {
        bindingCalls.push('head');
        return { status: 'ok', head: 'a.b.c' };
      },
      list: async () => {
        bindingCalls.push('list');
        return { status: 'ok', list: new Uint8Array() };
      },
      bootstrap: async () => {
        bindingCalls.push('bootstrap');
        return { status: 'refused' };
      },
      jwks: async () => {
        bindingCalls.push('jwks');
        return { status: 'refused' };
      },
    };
    // A provider that never resolves: the abort, not the provider, settles the read.
    const hung = vi.fn<(signal: AbortSignal) => Promise<string | undefined>>(
      () => new Promise<string | undefined>(() => undefined)
    );
    const sources = feedReaderSources(binding, hung);
    const controller = new AbortController();
    const pending = sources.feed.head(controller.signal);
    await vi.waitFor(() => expect(hung).toHaveBeenCalledOnce());
    expect(hung.mock.calls[0]?.[0]).toBe(controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(bindingCalls).toEqual([]);

    // A signal aborted before the call rejects without invoking the provider or the binding.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(sources.jwks(preAborted.signal)).rejects.toThrow();
    expect(hung).toHaveBeenCalledOnce();
    expect(bindingCalls).toEqual([]);
  });

  it('never calls the binding when auth resolves after the signal aborted', async () => {
    const bindingCalls: string[] = [];
    const binding: FeedReaderBinding = {
      head: async () => {
        bindingCalls.push('head');
        return { status: 'ok', head: 'a.b.c' };
      },
      list: async () => {
        bindingCalls.push('list');
        return { status: 'ok', list: new Uint8Array() };
      },
      bootstrap: async () => {
        bindingCalls.push('bootstrap');
        return { status: 'refused' };
      },
      jwks: async () => {
        bindingCalls.push('jwks');
        return { status: 'refused' };
      },
    };
    const controller = new AbortController();
    // A provider that ignores `signal`: it aborts the caller, then resolves anyway.
    const sources = feedReaderSources(binding, async () => {
      controller.abort();
      return 'late-token';
    });
    await expect(sources.feed.head(controller.signal)).rejects.toThrow();
    // Flush microtask continuations that would (incorrectly) reach the binding.
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    expect(bindingCalls).toEqual([]);
  });

  it('surfaces an auth provider rejection cleanly without calling the binding', async () => {
    const bindingCalls: string[] = [];
    const binding: FeedReaderBinding = {
      head: async () => {
        bindingCalls.push('head');
        return { status: 'ok', head: 'a.b.c' };
      },
      list: async () => {
        bindingCalls.push('list');
        return { status: 'ok', list: new Uint8Array() };
      },
      bootstrap: async () => {
        bindingCalls.push('bootstrap');
        return { status: 'refused' };
      },
      jwks: async () => {
        bindingCalls.push('jwks');
        return { status: 'refused' };
      },
    };
    const failing = feedReaderSources(binding, async () => {
      throw new Error('sts token provider down');
    });
    const signal = new AbortController().signal;
    await expect(failing.feed.list('some-hash', signal)).rejects.toThrow('sts token provider down');
    await expect(failing.jwks(signal)).rejects.toThrow('sts token provider down');
    expect(bindingCalls).toEqual([]);
  });

  it('keys port sets by provider identity in a WeakMap, so distinct providers get distinct sources', async () => {
    const binding: FeedReaderBinding = {
      head: async () => ({ status: 'ok', head: 'a.b.c' }),
      list: async () => ({ status: 'ok', list: new Uint8Array() }),
      bootstrap: async () => ({ status: 'refused' }),
      jwks: async () => ({ status: 'refused' }),
    };
    const providerA = async () => 'token-a';
    const providerB = async () => 'token-b';
    const sourcesA = feedReaderSources(binding, providerA);
    const sourcesB = feedReaderSources(binding, providerB);
    // The same provider closure reuses its port set; a different one (a per-request
    // closure that is later discarded) gets its own, held only weakly by the cache.
    expect(feedReaderSources(binding, providerA)).toBe(sourcesA);
    expect(sourcesB).not.toBe(sourcesA);
    expect(sourcesB.feed).not.toBe(sourcesA.feed);
    expect(feedReaderSources(binding)).toBe(feedReaderSources(binding));
    expect(feedReaderSources(binding)).not.toBe(sourcesA);
    // A different binding object never shares a port set, even for the same provider.
    const otherBinding: FeedReaderBinding = { ...binding };
    expect(feedReaderSources(otherBinding, providerA)).not.toBe(sourcesA);
  });

  it('disposes a result its schema refuses exactly once', async () => {
    const dispose: unknown = Reflect.get(Symbol, 'dispose');
    if (typeof dispose !== 'symbol') throw new Error('this runtime has no Symbol.dispose');
    let disposed = 0;
    // An ok arm whose `head` is not a string answers, then fails the schema after the call.
    const result = Object.defineProperty({ status: 'ok', head: 7 }, dispose, {
      value: () => {
        disposed++;
      },
    });
    const binding: FeedReaderBinding = {
      head: async () => result,
      list: async () => ({ status: 'not_found' }),
      bootstrap: async () => ({ status: 'refused' }),
      jwks: async () => ({ status: 'refused' }),
    };
    await expect(
      feedReaderSources(binding).feed.head(new AbortController().signal)
    ).rejects.toThrow();
    await Promise.resolve();
    expect(disposed).toBe(1);
  });

  it('asks the FeedReader for the incomplete signers and keeps what it answers', async () => {
    const requests: unknown[] = [];
    const binding: FeedReaderBinding = {
      head: async () => ({ status: 'ok', head: 'a.b.c' }),
      list: async () => ({ status: 'not_found' }),
      bootstrap: async options => {
        requests.push(options);
        return {
          status: 'ok',
          jwks: { keys: [] },
          keyAges: { newest: 0, oldest: 0 },
          head: 'a.b.c',
          list: new Uint8Array(),
          incompleteSigners: [7],
        };
      },
      jwks: async options => {
        requests.push(options);
        return {
          status: 'ok',
          jwks: { keys: [] },
          keyAges: { newest: 0, oldest: 0 },
          incompleteSigners: [2],
        };
      },
    };
    const sources = feedReaderSources(binding);
    const signal = new AbortController().signal;
    expect((await sources.bootstrap(signal)).incompleteSigners).toEqual([7]);
    expect((await sources.jwks(signal)).incompleteSigners).toEqual([2]);
    expect(requests).toEqual([{ incompleteSigners: true }, { incompleteSigners: true }]);
  });

  it('rejects a binding call once its signal aborts', async () => {
    const hanging: FeedReaderBinding = {
      head: () => new Promise(() => undefined),
      list: () => new Promise(() => undefined),
      bootstrap: () => new Promise(() => undefined),
      jwks: () => new Promise(() => undefined),
    };
    const controller = new AbortController();
    const pending = feedReaderSources(hanging).feed.head(controller.signal);
    controller.abort(new Error('timed out'));
    await expect(pending).rejects.toThrow('timed out');
    await expect(
      feedReaderSources(hanging).feed.head(AbortSignal.abort(new Error('already')))
    ).rejects.toThrow('already');
  });

  it('rejects a binding call that throws synchronously, as one whose promise rejects', async () => {
    const throwing: FeedReaderBinding = {
      head: () => {
        throw new Error('stub head threw');
      },
      list: () => {
        throw new Error('stub list threw');
      },
      bootstrap: () => {
        throw new Error('stub bootstrap threw');
      },
      jwks: () => {
        throw new Error('stub jwks threw');
      },
    };
    const sources = feedReaderSources(throwing);
    const signal = new AbortController().signal;
    const head = sources.feed.head(signal);
    expect(head).toBeInstanceOf(Promise);
    await expect(head).rejects.toThrow('stub head threw');
    await expect(sources.feed.list('known', signal)).rejects.toThrow('stub list threw');
    await expect(sources.bootstrap(signal)).rejects.toThrow('stub bootstrap threw');
    await expect(sources.jwks(signal)).rejects.toThrow('stub jwks threw');
  });

  it('requires the caller to supply the authenticated HTTPS fetcher', () => {
    expectTypeOf<typeof httpsFeedSources>().parameters.toEqualTypeOf<[string, FeedFetch]>();
  });

  it('refuses HTTPS feed reads without a fetcher and makes no anonymous request', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(new Response('anonymous response')));
    try {
      // @ts-expect-error A JavaScript caller can omit the required fetcher.
      const sources = httpsFeedSources('https://feed.example');
      const signal = new AbortController().signal;
      const outcomes = await Promise.allSettled([
        sources.feed.head(signal),
        sources.feed.list(THUMBPRINT, signal),
        sources.bootstrap(signal),
      ]);
      expect(fetch).not.toHaveBeenCalled();
      expect(outcomes.map(outcome => outcome.status)).toEqual(['rejected', 'rejected', 'rejected']);
    } finally {
      fetch.mockRestore();
    }
  });

  it('read the feed over HTTPS and refuse a non-200 answer', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(list));
    const requested: string[] = [];
    const fetcher = async (url: string) => {
      requested.push(url);
      if (url.endsWith('/revocation/head')) return new Response('a.b.c');
      if (url.endsWith(`/revocation/list/${THUMBPRINT}`)) return new Response(bytes);
      if (url.endsWith('/revocation/bootstrap')) {
        return Response.json({
          jwks: { keys: [] },
          key_ages: { newest: 0, oldest: 42 },
          head: 'a.b.c',
          list: encodeBase64Url(bytes),
        });
      }
      return new Response('no', { status: 503 });
    };
    const sources = httpsFeedSources('https://feed.example/', fetcher);
    const signal = new AbortController().signal;
    expect(await sources.feed.head(signal)).toBe('a.b.c');
    expect(await sources.feed.list(THUMBPRINT, signal)).toEqual(bytes);
    expect(await sources.bootstrap(signal)).toEqual({
      jwks: { keys: [] },
      keyAges: { newest: 0, oldest: 42 },
      head: 'a.b.c',
      list: bytes,
    });
    await expect(sources.feed.list('not-a-hash', signal)).rejects.toThrow();
    expect(requested).toEqual([
      'https://feed.example/revocation/head',
      `https://feed.example/revocation/list/${THUMBPRINT}`,
      'https://feed.example/revocation/bootstrap',
    ]);
    const failing = httpsFeedSources(
      'https://feed.example',
      async () => new Response('', { status: 503 })
    );
    await expect(failing.feed.head(signal)).rejects.toThrow('HTTP 503');
  });

  it('reads several lists over HTTPS in one request and falls back to single reads on 404', async () => {
    const bytesA = new TextEncoder().encode('{"a":1}');
    const bytesB = new TextEncoder().encode('{"b":2}');
    const otherHash = 'B'.repeat(43);
    const text = new TextDecoder();
    const requests: string[] = [];
    const batch = httpsFeedSources('https://feed.example/', async url => {
      requests.push(url);
      return new Response(`${text.decode(bytesA)}\n${text.decode(bytesB)}`);
    });
    const signal = new AbortController().signal;
    expect(await batch.feed.lists([THUMBPRINT, otherHash], signal)).toEqual([bytesA, bytesB]);
    expect(requests).toEqual([
      `https://feed.example/revocation/lists?hashes=${THUMBPRINT},${otherHash}`,
    ]);
    // A null line is not_found for that hash.
    const missing = httpsFeedSources('https://feed.example', async () => new Response('null'));
    await expect(missing.feed.lists([THUMBPRINT], signal)).rejects.toThrow('not_found');
    // A wrong number of lines is not a valid batch answer.
    const short = httpsFeedSources('https://feed.example', async () => new Response('{}'));
    await expect(short.feed.lists([THUMBPRINT, otherHash], signal)).rejects.toThrow();
    // An earlier feed Worker answers 404: the client reads the hashes one by one.
    const single: string[] = [];
    const fallback = httpsFeedSources('https://feed.example', async url => {
      single.push(url);
      if (url.includes('/revocation/lists')) return new Response('null', { status: 404 });
      if (url.endsWith(`/revocation/list/${THUMBPRINT}`)) return new Response(bytesA);
      if (url.endsWith(`/revocation/list/${otherHash}`)) return new Response(bytesB);
      return new Response('no', { status: 503 });
    });
    expect(await fallback.feed.lists([THUMBPRINT, otherHash], signal)).toEqual([bytesA, bytesB]);
    expect(single[0]).toBe(
      `https://feed.example/revocation/lists?hashes=${THUMBPRINT},${otherHash}`
    );
    expect(single.slice(1).sort()).toEqual(
      [
        `https://feed.example/revocation/list/${THUMBPRINT}`,
        `https://feed.example/revocation/list/${otherHash}`,
      ].sort()
    );
    // An unavailable or malformed batched answer fails without per-hash fallback.
    const failing = httpsFeedSources(
      'https://feed.example',
      async () => new Response('', { status: 503 })
    );
    await expect(failing.feed.lists([THUMBPRINT], signal)).rejects.toThrow('HTTP 503');
  });

  it('splits batched HTTPS list bytes on newlines without UTF-8 round-tripping', async () => {
    const signal = new AbortController().signal;
    const otherHash = 'B'.repeat(43);
    const thirdHash = 'C'.repeat(43);
    const utf8A = new TextEncoder().encode('{"sign":"café-😀-日本語"}');
    const utf8B = new TextEncoder().encode('{"n":1}');
    const joined = new Uint8Array(utf8A.byteLength + 1 + utf8B.byteLength);
    joined.set(utf8A, 0);
    joined[utf8A.byteLength] = 0x0a;
    joined.set(utf8B, utf8A.byteLength + 1);

    const decode = vi.spyOn(TextDecoder.prototype, 'decode');
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const batch = httpsFeedSources('https://feed.example', async () => new Response(joined));
      const lists = await batch.feed.lists([THUMBPRINT, otherHash], signal);
      // Multi-byte UTF-8 payloads are preserved byte-for-byte as zero-copy views over the
      // single capped response buffer, with no TextDecoder/TextEncoder pass.
      expect(lists.map(list => Array.from(list))).toEqual([Array.from(utf8A), Array.from(utf8B)]);
      expect(lists[0]?.buffer).toBe(lists[1]?.buffer);
      expect(lists[0]?.byteOffset).toBe(0);
      expect(lists[1]?.byteOffset).toBe(utf8A.byteLength + 1);
      expect(decode).not.toHaveBeenCalled();
      expect(encode).not.toHaveBeenCalled();
    } finally {
      decode.mockRestore();
      encode.mockRestore();
    }

    const listFor = (body: string, hashes: readonly string[] = [THUMBPRINT]) =>
      httpsFeedSources('https://feed.example', async () => new Response(body)).feed.lists(
        hashes,
        signal
      );
    // An empty answer for one hash is a malformed list, not a missing one.
    await expect(listFor('')).rejects.toThrow('feed lists answer is malformed');
    // Leading and consecutive newlines leave empty segments when the count matches.
    await expect(listFor('\nfoo', [THUMBPRINT, otherHash])).rejects.toThrow(
      'feed lists answer is malformed'
    );
    await expect(listFor('a\n\nb', [THUMBPRINT, otherHash, thirdHash])).rejects.toThrow(
      'feed lists answer is malformed'
    );
    // A trailing newline adds an excess segment, as do fewer or extra lines.
    await expect(listFor('foo\nbar\n', [THUMBPRINT, otherHash])).rejects.toThrow(
      'feed lists answered the wrong number of lists'
    );
    await expect(listFor('{}', [THUMBPRINT, otherHash])).rejects.toThrow(
      'feed lists answered the wrong number of lists'
    );
    // The line count check wins over per-line content errors.
    await expect(listFor('null\nextra')).rejects.toThrow(
      'feed lists answered the wrong number of lists'
    );
    // An exact 4-byte "null" segment is not_found; any other bytes are a list.
    await expect(listFor('null')).rejects.toThrow('feed list not_found');
    await expect(listFor('a\nnull', [THUMBPRINT, otherHash])).rejects.toThrow(
      'feed list not_found'
    );
    expect(Array.from((await listFor('nullx'))[0] ?? [])).toEqual([0x6e, 0x75, 0x6c, 0x6c, 0x78]);
  });

  it('cancels sibling HTTPS reads and stops queued reads when a fallback batch fails', async () => {
    const signal = new AbortController().signal;
    const hashes = Array.from({ length: 6 }, (_, index) => `${String(index)}${'A'.repeat(42)}`);
    const siblingSignals: AbortSignal[] = [];
    const requested: string[] = [];
    const { promise: allStarted, resolve: markAllStarted } = Promise.withResolvers<void>();
    const fetcher = async (url: string, init: { signal: AbortSignal }) => {
      requested.push(url);
      if (url.includes('/revocation/lists')) return new Response('null', { status: 404 });
      siblingSignals.push(init.signal);
      if (requested.length === 5) markAllStarted();
      if (url.endsWith(`/revocation/list/${hashes[0]}`)) {
        await allStarted;
        return new Response('', { status: 500 });
      }
      return await new Promise<never>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    };
    const pending = httpsFeedSources('https://feed.example', fetcher).feed.lists(hashes, signal);
    await expect(pending).rejects.toThrow('HTTP 500');
    await Promise.resolve();
    expect(requested).toHaveLength(5);
    expect(siblingSignals).toHaveLength(4);
    expect(siblingSignals.every(sibling => sibling.aborted)).toBe(true);
  });

  it('applies per-list and aggregate byte limits to a batched HTTPS answer', async () => {
    const signal = new AbortController().signal;
    const otherHash = 'B'.repeat(43);
    const thirdHash = 'C'.repeat(43);
    const nineMiB = 'a'.repeat(9 * 1024 * 1024);
    // Two 9 MiB lists total 18 MiB: each is under the per-list bound and the batch is within
    // the aggregate budget, though over the old single-list body cap.
    const large = httpsFeedSources(
      'https://feed.example',
      async () => new Response(`${nineMiB}\n${nineMiB}`)
    );
    const lists = await large.feed.lists([THUMBPRINT, otherHash], signal);
    expect(lists.map(list => list.byteLength)).toEqual([nineMiB.length, nineMiB.length]);
    // One list over the per-list bound is refused.
    const perList = httpsFeedSources(
      'https://feed.example',
      async () => new Response('x'.repeat(UTS_FEED_LIST_BODY_LIMIT + 1))
    );
    await expect(perList.feed.lists([THUMBPRINT], signal)).rejects.toThrow('list body limit');
    // Three 11 MiB lists exceed the aggregate budget while each is under the per-list bound.
    const elevenMiB = 'b'.repeat(11 * 1024 * 1024);
    const oversized = httpsFeedSources(
      'https://feed.example',
      async () => new Response(`${elevenMiB}\n${elevenMiB}\n${elevenMiB}`)
    );
    await expect(oversized.feed.lists([THUMBPRINT, otherHash, thirdHash], signal)).rejects.toThrow(
      'exceeds'
    );
  });

  it('refuses an oversized HTTPS feed body and cancels its stream', async () => {
    const streams: Array<{ cancelled: boolean; sent: number }> = [];
    const fetcher = async (url: string) => {
      const total = url.endsWith('/revocation/head') ? 64 * 1024 : 32 * 1024 * 1024;
      const stream = { cancelled: false, sent: 0 };
      streams.push(stream);
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (stream.sent >= total) return controller.close();
            stream.sent += 1024;
            controller.enqueue(new Uint8Array(1024).fill(0x61));
          },
          cancel() {
            stream.cancelled = true;
          },
        })
      );
    };
    const sources = httpsFeedSources('https://feed.example', fetcher);
    const signal = new AbortController().signal;
    await expect(sources.feed.head(signal)).rejects.toThrow('exceeds');
    await expect(sources.feed.list(THUMBPRINT, signal)).rejects.toThrow('exceeds');
    await expect(sources.bootstrap(signal)).rejects.toThrow('exceeds');
    expect(streams.map(stream => stream.cancelled)).toEqual([true, true, true]);
  });

  it('reads a bootstrap’s incomplete signers from its header, never its body', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(list));
    const body = {
      jwks: { keys: [] },
      key_ages: { newest: 0, oldest: 42 },
      head: 'a.b.c',
      list: encodeBase64Url(bytes),
    };
    const bootstrap = async (
      overrides: Record<string, unknown>,
      headers: Record<string, string> = {}
    ) =>
      await httpsFeedSources('https://feed.example', async () =>
        Response.json({ ...body, ...overrides }, { headers })
      ).bootstrap(new AbortController().signal);
    // The header names them sorted and unique; without it the answer names none.
    const named = await bootstrap({}, { [UTS_JWKS_INCOMPLETE_SIGNERS_HEADER]: '7,3' });
    expect(named.incompleteSigners).toEqual([3, 7]);
    expect(await bootstrap({})).not.toHaveProperty('incompleteSigners');
    // A body that also names them is not the strict shape every reader release parses.
    await expect(bootstrap({ incomplete_signers: [3] })).rejects.toThrow();
  });

  it.each([
    [429, '10', 10],
    [503, '120', 60],
    [503, '0', 1],
    [503, '10.5', undefined],
    [500, '10', undefined],
  ])(
    'propagates a bounded Retry-After from HTTP %s with header %s',
    async (status, header, seconds) => {
      const sources = httpsFeedSources(
        'https://feed.example',
        async () => new Response('unavailable', { status, headers: { 'Retry-After': header } })
      );
      const signal = new AbortController().signal;
      for (const read of [
        () => sources.feed.head(signal),
        () => sources.feed.list(THUMBPRINT, signal),
        () => sources.bootstrap(signal),
      ]) {
        if (seconds === undefined) {
          await expect(read()).rejects.not.toHaveProperty('retryAfterSeconds');
        } else {
          await expect(read()).rejects.toMatchObject({ retryAfterSeconds: seconds });
        }
      }
    }
  );

  it('ask for the head with the last ETag, answer a 304 with the held head, and keep the newest', async () => {
    const sent: Array<string | undefined> = [];
    const answers: Array<() => Response> = [
      () => new Response('head.one.x', { headers: { etag: 'W/"1-a"' } }),
      () => new Response(null, { status: 304, headers: { etag: 'W/"1-a"' } }),
      () => new Response('head.two.x', { headers: { etag: 'W/"2-a"' } }),
    ];
    const sources = httpsFeedSources('https://feed.example', async (_url, init) => {
      sent.push(init.headers['if-none-match']);
      const answer = answers.shift();
      if (answer === undefined) throw new Error('no answer');
      return answer();
    });
    const signal = new AbortController().signal;
    expect(await sources.feed.head(signal)).toBe('head.one.x');
    expect(await sources.feed.head(signal)).toBe('head.one.x');
    expect(await sources.feed.head(signal)).toBe('head.two.x');
    expect(sent).toEqual([undefined, 'W/"1-a"', 'W/"1-a"']);

    // A 304 to a request that sent no ETag is a failed fetch.
    const bare = httpsFeedSources(
      'https://feed.example',
      async () => new Response(null, { status: 304 })
    );
    await expect(bare.feed.head(signal)).rejects.toThrow('HTTP 304');

    // A late answer to an earlier request never replaces the head a later request read.
    const late = Promise.withResolvers<Response>();
    const order: Array<() => Promise<Response>> = [
      () => late.promise,
      async () => new Response('head.new.x', { headers: { etag: 'W/"9-b"' } }),
    ];
    const seen: Array<string | undefined> = [];
    const racing = httpsFeedSources('https://feed.example', async (_url, init) => {
      seen.push(init.headers['if-none-match']);
      const next = order.shift();
      if (next === undefined) return new Response(null, { status: 304 });
      return await next();
    });
    const first = racing.feed.head(signal);
    expect(await racing.feed.head(signal)).toBe('head.new.x');
    late.resolve(new Response('head.old.x', { headers: { etag: 'W/"8-b"' } }));
    expect(await first).toBe('head.old.x');
    expect(await racing.feed.head(signal)).toBe('head.new.x');
    expect(seen).toEqual([undefined, undefined, 'W/"9-b"']);
  });

  it('name the STS audience, scope and admitted workloads of the HTTPS feed', () => {
    expect(UTS_FEED_AUDIENCE).toBe('uts-feed');
    expect(UTS_FEED_READ_SCOPE).toBe('uts-feed:revocation.read');
    expect(UTS_FEED_WIDGET_SCOPE).toBe('uts-feed:widget-revocations.read');
    expect(UTS_FEED_HTTPS_WORKLOADS).toEqual({
      production: ['web', 'ai-gateway'],
      development: ['web', 'ai-gateway'],
    });
    expect(UTS_FEED_HEAD_AGE_HEADER).toBe('Kilo-Feed-Head-Age');
    expect(UTS_FEED_HEAD_MAX_SERVED_AGE_MS).toBe(20_000);
  });
});

describe('AuthorizationServerMetadataSchema', () => {
  it('requires the issuer, key set, and flow lists, and keeps members it does not model', () => {
    const document = {
      issuer: 'https://uts.kiloapps.io',
      jwks_uri: 'https://uts-feed.kiloapps.io/.well-known/jwks.json',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      token_endpoint: 'https://uts.kiloapps.io/token',
    };
    expect(AuthorizationServerMetadataSchema.parse(document)).toEqual(document);
    // RFC 8414 section 3.2: a zero-element array is never published.
    expect(
      AuthorizationServerMetadataSchema.safeParse({ ...document, response_types_supported: [] })
        .success
    ).toBe(false);
    expect(
      AuthorizationServerMetadataSchema.safeParse({ ...document, jwks_uri: undefined }).success
    ).toBe(false);
    expect(
      AuthorizationServerMetadataSchema.safeParse({ ...document, grant_types_supported: undefined })
        .success
    ).toBe(false);
  });
});

describe('OpenIdProviderMetadataSchema', () => {
  const document = {
    issuer: 'https://uts.kiloapps.io',
    jwks_uri: 'https://uts-feed.kiloapps.io/.well-known/jwks.json',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    authorization_endpoint: 'https://uts.kiloapps.io/authorize',
    token_endpoint: 'https://uts.kiloapps.io/token',
    userinfo_endpoint: 'https://uts.kiloapps.io/userinfo',
    scopes_supported: ['openid', 'email'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['EdDSA'],
    claims_supported: ['sub', 'iss', 'aud', 'exp', 'iat', 'email', 'email_verified'],
    request_parameter_supported: false,
    request_uri_parameter_supported: false,
    claims_parameter_supported: false,
    code_challenge_methods_supported: ['S256'],
  } as const;

  it('takes an OpenID Provider document and keeps members it does not model', () => {
    const withUnknown = { ...document, frontchannel_logout_supported: false };
    expect(OpenIdProviderMetadataSchema.parse(withUnknown)).toEqual(withUnknown);
  });

  it('requires every member OIDC Discovery requires, which RFC 8414 leaves optional', () => {
    for (const member of [
      'authorization_endpoint',
      'token_endpoint',
      'userinfo_endpoint',
      'subject_types_supported',
      'id_token_signing_alg_values_supported',
      'claims_supported',
      'request_parameter_supported',
      'request_uri_parameter_supported',
      'claims_parameter_supported',
    ] as const) {
      expect(
        OpenIdProviderMetadataSchema.safeParse({ ...document, [member]: undefined }).success,
        member
      ).toBe(false);
    }
    expect(
      OpenIdProviderMetadataSchema.safeParse({
        ...document,
        id_token_signing_alg_values_supported: [],
      }).success
    ).toBe(false);
  });

  it('takes the logout members when present and a document without them', () => {
    const withLogout = {
      ...document,
      end_session_endpoint: 'https://uts.kiloapps.io/logout',
      backchannel_logout_supported: true,
      backchannel_logout_session_supported: true,
    };
    const parsed = OpenIdProviderMetadataSchema.parse(withLogout);
    expect(parsed).toEqual(withLogout);
    expect(parsed.backchannel_logout_supported).toBe(true);
    expect(parsed.backchannel_logout_session_supported).toBe(true);
    const unsupported = OpenIdProviderMetadataSchema.parse({
      ...withLogout,
      backchannel_logout_supported: false,
      backchannel_logout_session_supported: false,
    });
    expect(unsupported.backchannel_logout_supported).toBe(false);
    expect(unsupported.backchannel_logout_session_supported).toBe(false);
    for (const member of [
      'backchannel_logout_supported',
      'backchannel_logout_session_supported',
    ] as const) {
      expect(
        OpenIdProviderMetadataSchema.safeParse({ ...withLogout, [member]: 'true' }).success,
        member
      ).toBe(false);
    }
    expect(OpenIdProviderMetadataSchema.safeParse(document).success).toBe(true);
    expect(
      OpenIdProviderMetadataSchema.safeParse({ ...document, end_session_endpoint: '/logout' })
        .success
    ).toBe(false);
  });

  it('takes prompt_values_supported when present and refuses an empty or malformed list', () => {
    const withPrompts = { ...document, prompt_values_supported: ['none', 'login', 'create'] };
    expect(OpenIdProviderMetadataSchema.parse(withPrompts)).toEqual(withPrompts);
    for (const prompts of [[], [''], 'create', [1]]) {
      expect(
        OpenIdProviderMetadataSchema.safeParse({ ...document, prompt_values_supported: prompts })
          .success,
        JSON.stringify(prompts)
      ).toBe(false);
    }
  });

  it('refuses a document that claims request objects or the claims parameter', () => {
    for (const member of [
      'request_parameter_supported',
      'request_uri_parameter_supported',
      'claims_parameter_supported',
    ] as const) {
      expect(OpenIdProviderMetadataSchema.safeParse({ ...document, [member]: true }).success).toBe(
        false
      );
    }
  });
});

describe('the OIDC scopes', () => {
  it('maps the OIDC wire words to one UTS scope and ignores every other word', () => {
    for (const [words, expected] of [
      [[], null],
      [['kilo-gateway:inference'], null],
      [['openid'], UTS_OPENID_SCOPE],
      [['openid', 'email'], UTS_OPENID_EMAIL_SCOPE],
      [['email', 'openid'], UTS_OPENID_EMAIL_SCOPE],
      [['kilo-gateway:inference', 'openid', 'email'], UTS_OPENID_EMAIL_SCOPE],
      [['email'], 'invalid'],
      [['email', 'kilo-gateway:inference'], 'invalid'],
      [['openid', 'openid'], 'invalid'],
      [['openid', 'email', 'email'], 'invalid'],
      [['profile'], null],
      [['openid', 'profile'], UTS_OPENID_SCOPE],
      [['OPENID'], null],
    ] as const) {
      expect(oidcScopeOfWire(words), words.join(' ')).toBe(expected);
    }
  });

  it('names a granted scope on the wire by the words a client can send back', () => {
    expect(wireScopeOf(UTS_OPENID_SCOPE)).toBe('openid');
    expect(wireScopeOf(UTS_OPENID_EMAIL_SCOPE)).toBe('openid email');
    expect(wireScopeOf('kilo-gateway:inference')).toBe('kilo-gateway:inference');
    for (const scope of [UTS_OPENID_SCOPE, UTS_OPENID_EMAIL_SCOPE]) {
      expect(oidcScopeOfWire(wireScopeOf(scope).split(' '))).toBe(scope);
    }
  });

  it('covers openid by a grant of openid email, never the reverse', () => {
    expect(grantCoversScope([UTS_OPENID_EMAIL_SCOPE], UTS_OPENID_SCOPE)).toBe(true);
    expect(grantCoversScope([UTS_OPENID_SCOPE], UTS_OPENID_EMAIL_SCOPE)).toBe(false);
    expect(grantCoversScope(['kilo-gateway:inference'], UTS_OPENID_SCOPE)).toBe(false);
    expect(grantCoversScope(['kilo-gateway:inference'], 'kilo-gateway:inference')).toBe(true);
  });

  it('releases the email claims only under the email scope', () => {
    expect(oidcClaimsOf(UTS_OPENID_SCOPE)).toEqual({ email: false });
    expect(oidcClaimsOf(UTS_OPENID_EMAIL_SCOPE)).toEqual({ email: true });
    expect(oidcClaimsOf(KILO_GATEWAY_PROFILE_READ_SCOPE)).toEqual({ email: false });
    expect(isOidcScope(UTS_OPENID_SCOPE)).toBe(true);
    expect(isOidcScope(UTS_OPENID_EMAIL_SCOPE)).toBe(true);
    expect(isOidcScope('openid')).toBe(false);
    expect(isOidcScope(KILO_GATEWAY_PROFILE_READ_SCOPE)).toBe(false);
  });

  it('registers both as consentable third-party UTS grant scopes that no PAT carries', () => {
    for (const [scope, consentText] of [
      [UTS_OPENID_SCOPE, 'Your Kilo account ID'],
      [UTS_OPENID_EMAIL_SCOPE, 'Your Kilo account ID and email address'],
    ] as const) {
      expect(utsScopeEntry(scope)).toMatchObject({
        audience: UTS_ACCOUNT_AUDIENCE,
        allowedClients: [THIRD_PARTY_CLIENTS],
        subjects: { kind: 'any_user' },
        thirdPartySafe: true,
        patEligible: false,
        requiresOrgClaim: false,
        delegable: false,
        issuance: 'grant',
        delegatesTo: [],
        consentText,
      });
    }
    // The pre-registered third-party clients stay on the two Gateway scopes.
    expect(UTS_PREREGISTERED_THIRD_PARTY_SCOPES).toEqual([
      KILO_GATEWAY_INFERENCE_SCOPE,
      KILO_GATEWAY_PROFILE_READ_SCOPE,
    ]);
  });

  it('carries an id_token beside the access tokens of a token response', () => {
    const response = {
      access_token: 'access',
      token_type: 'Bearer',
      expires_in: 600,
      scope: UTS_OPENID_EMAIL_SCOPE,
      issued_tokens: [
        {
          access_token: 'access',
          token_type: 'Bearer',
          expires_in: 600,
          audience: UTS_ACCOUNT_AUDIENCE,
          scope: UTS_OPENID_EMAIL_SCOPE,
        },
      ],
    } as const;
    expect(TokenResponseSchema.parse({ ...response, id_token: 'a.b.c' }).id_token).toBe('a.b.c');
    expect(TokenResponseSchema.parse(response).id_token).toBeUndefined();
    expect(TokenResponseSchema.safeParse({ ...response, id_token: '' }).success).toBe(false);
  });

  it('takes the OIDC prompt=none error codes', () => {
    for (const error of ['login_required', 'consent_required', 'interaction_required']) {
      expect(OAuthErrorSchema.safeParse({ error }).success).toBe(true);
    }
  });
});

describe('subject operation contracts', () => {
  const request = {
    operation_id: '00000000-0000-4000-8000-000000000001',
    subject: 'oauth/google:1',
    reason: 'access_block',
    actor: 'admin:staff-1',
    source_version: 0,
  };

  it('accept the three actor forms and refuse every other', () => {
    for (const actor of [
      'user:abc',
      'admin:oauth/google:1',
      'user:oauth/github|owner',
      'system:scim-sync.v2',
    ]) {
      expect(SubjectOperationRequestSchema.safeParse({ ...request, actor }).success).toBe(true);
    }
    for (const actor of [
      'user:',
      'user:a b',
      'system:Upper',
      `system:${'a'.repeat(65)}`,
      'staff:x',
    ]) {
      expect(SubjectOperationRequestSchema.safeParse({ ...request, actor }).success).toBe(false);
    }
  });

  it('take a source version from 0 to 2^53 - 1', () => {
    for (const [version, ok] of [
      [0, true],
      [Number.MAX_SAFE_INTEGER, true],
      [-1, false],
      [2 ** 53, false],
      [1.5, false],
    ] as const) {
      expect(
        SubjectOperationRequestSchema.safeParse({ ...request, source_version: version }).success
      ).toBe(ok);
    }
  });

  it('let each operation take only its own reasons', () => {
    expect(reasonAllowed('revoke', 'account_deleted')).toBe(true);
    expect(reasonAllowed('unblock', 'access_unblock')).toBe(true);
    expect(reasonAllowed('unblock', 'access_block')).toBe(false);
    expect(reasonAllowed('end-browser-sessions', 'apple_consent_revoked')).toBe(true);
    expect(reasonAllowed('end-browser-sessions', 'sign_out')).toBe(true);
    expect(reasonAllowed('end-browser-sessions', 'user_signout')).toBe(false);
    expect(reasonAllowed('end-device-sessions', 'sign_out')).toBe(false);
    expect(reasonAllowed('end-device-sessions', 'staff_signout')).toBe(false);
    expect(reasonAllowed('revoke-api-credentials', 'staff_api_reset')).toBe(true);
    expect(UTS_SUBJECT_OPERATIONS.unblock.scope).toBe(UTS_SUBJECT_OPERATIONS.revoke.scope);
  });

  it('give every end-browser-sessions reason a Web actor policy', () => {
    const samples: Record<EndBrowserSessionsReason, [string, string]> = {
      sign_out: ['user-1', 'user:user-1'],
      staff_signout: ['user-1', 'admin:staff-1'],
      workos_relink: ['user-1', 'admin:staff-1'],
      scim_mailbox_move: ['user-1', 'system:scim-mailbox-move'],
      apple_consent_revoked: ['user-1', 'system:apple-notification'],
    };
    for (const reason of UTS_SUBJECT_OPERATIONS['end-browser-sessions'].reasons) {
      const [subject, actor] = samples[reason];
      expect(webEndBrowserSessionsActorAllowed(reason, subject, actor)).toBe(true);
    }
    expect(webEndBrowserSessionsActorAllowed('sign_out', 'user-1', 'user:user-2')).toBe(false);
    expect(webEndBrowserSessionsActorAllowed('staff_signout', 'user-1', 'admin:')).toBe(false);
    expect(webEndBrowserSessionsActorAllowed('scim_mailbox_move', 'user-1', 'system:scim')).toBe(
      false
    );
  });

  it('refuse an import of a uts_ id, a repeated identity or a repeated passkey', () => {
    const identity = {
      provider: 'google',
      provider_subject: '1',
      verified_email: null,
      workos_connection_id: null,
      linked_at: '2025-01-01T00:00:00Z',
    };
    const base = {
      app_user_id: 'oauth/google:1',
      primary_email: 'user@example.com',
      status: 'active',
      verified_identities: [identity],
      sso_authority: null,
      passkeys: [],
      source_version: 1,
    };
    expect(AccountImportRequestSchema.safeParse(base).success).toBe(true);
    expect(
      AccountImportRequestSchema.safeParse({ ...base, app_user_id: `uts_${'a'.repeat(26)}` })
        .success
    ).toBe(false);
    expect(
      AccountImportRequestSchema.safeParse({ ...base, verified_identities: [identity, identity] })
        .success
    ).toBe(false);
    expect(
      AccountImportRequestSchema.safeParse({
        ...base,
        verified_identities: [{ ...identity, provider: 'workos' }],
      }).success
    ).toBe(false);
    expect(
      AccountImportRequestSchema.safeParse({ ...base, primary_email: 'User@example.com' }).success
    ).toBe(false);
  });

  it('allows a role-free SSO authority only on the mirror import contract', () => {
    const ids = {
      app_organization_id: '62113a34-104b-4cfd-b818-b89bcb695505',
      workos_organization_id: 'org_example',
      workos_connection_id: 'conn_example',
    };
    const request = {
      app_user_id: 'account-example',
      primary_email: 'user@example.com',
      status: 'active',
      verified_identities: [
        {
          provider: 'workos',
          provider_subject: 'example',
          verified_email: null,
          workos_connection_id: ids.workos_connection_id,
          linked_at: '2025-01-01T00:00:00Z',
        },
      ],
      sso_authority: ids,
      passkeys: [],
      source_version: 1,
    };
    const mirror = { ...request, mode: 'web_mirror', rp_id: 'example.com' };
    const legacy = { ...ids, role: 'owner' };

    expect(AccountImportRequestSchema.safeParse(request).success).toBe(false);
    expect(
      AccountImportRequestSchema.safeParse({ ...request, sso_authority: legacy }).success
    ).toBe(true);
    expect(WebMirrorImportRequestSchema.parse(mirror)).toEqual(mirror);
    expect(
      WebMirrorImportRequestSchema.safeParse({ ...mirror, sso_authority: legacy }).success
    ).toBe(true);
    expect(
      WebMirrorImportRequestSchema.safeParse({
        ...mirror,
        sso_authority: { ...ids, role: 'unknown' },
      }).success
    ).toBe(false);
  });

  it('keep passkey AAGUID metadata in any canonical hex form, RFC 9562 or not', () => {
    const passkey = {
      credential_id: 'a'.repeat(22),
      public_key: 'cHVibGljLWtleQ',
      sign_count: 3,
      transports: ['internal'],
      backup_eligible: true,
      backed_up: true,
      aaguid: '2e5f3c1a-9b8d-4e6f-8a7b-1c2d3e4f5a6b' as string | null,
      name: 'Passkey',
      user_handle: 'd'.repeat(22),
      created_at: '2025-01-01T00:00:00Z',
    };
    const request = {
      app_user_id: 'oauth/google:1',
      primary_email: 'user@example.com',
      status: 'active',
      verified_identities: [
        {
          provider: 'google',
          provider_subject: '1',
          verified_email: 'user@example.com',
          workos_connection_id: null,
          linked_at: '2025-01-01T00:00:00Z',
        },
      ],
      sso_authority: null,
      passkeys: [passkey],
      source_version: 1,
    };
    // Real AAGUIDs need not carry RFC 9562 version or variant nibbles: Google Password Manager,
    // Proton Pass and Samsung Pass are kept, in lowercase, as Postgres `uuid` stores them.
    for (const aaguid of [
      'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4',
      '50726f74-6f6e-5061-7373-50726f746f6e',
      '53414d53-554e-4700-0000-000000000000',
      '11111111-1111-1111-1111-111111111111',
    ]) {
      expect(aaguidOrNull(aaguid.toUpperCase())).toBe(aaguid);
      expect(
        AccountImportRequestSchema.safeParse({ ...request, passkeys: [{ ...passkey, aaguid }] })
          .success
      ).toBe(true);
      // Until every receiver takes them, Web's import sender still sends only RFC 9562 UUIDs.
      expect(rfc9562AaguidOrNull(aaguid)).toBeNull();
    }
    expect(aaguidOrNull(passkey.aaguid)).toBe(passkey.aaguid);
    expect(rfc9562AaguidOrNull(passkey.aaguid)).toBe(passkey.aaguid);
    expect(aaguidOrNull(null)).toBeNull();
    expect(AccountImportRequestSchema.safeParse(request).success).toBe(true);
    expect(
      AccountImportRequestSchema.safeParse({ ...request, passkeys: [{ ...passkey, aaguid: null }] })
        .success
    ).toBe(true);
    // A malformed string never travels: it is nulled while building the snapshot, and an import
    // body that still carries one is refused rather than stored.
    expect(aaguidOrNull('not-a-uuid')).toBeNull();
    expect(aaguidOrNull('ea9b8d664d011d213ce4b6b48cb575d4')).toBeNull();
    expect(
      AccountImportRequestSchema.safeParse({
        ...request,
        passkeys: [{ ...passkey, aaguid: 'not-a-uuid' }],
      }).success
    ).toBe(false);
  });

  it('accept punycode domains and refuse a label that starts or ends with a hyphen', () => {
    for (const domain of [
      'example.xn--p1ai',
      'xn--80ak6aa92e.com',
      'a-b.example.com',
      'a.bc',
      `${'a'.repeat(63)}.example.com`,
      `example.xn--${'a'.repeat(59)}`,
      '0.example.org',
    ]) {
      expect(SsoDomainSchema.safeParse(domain).success, domain).toBe(true);
    }
    for (const domain of [
      '-a.example.com',
      'a-.example.com',
      'example.-com',
      'example.com-',
      'example.xn--',
      'example.xn--p1ai-',
      `example.xn--${'a'.repeat(60)}`,
      'example.c0m',
      'example.b',
      'a..example.com',
      '.example.com',
    ]) {
      expect(SsoDomainSchema.safeParse(domain).success, domain).toBe(false);
    }
  });
});

describe('the membership-removed authority sync', () => {
  const request = {
    operation_id: '00000000-0000-4000-8000-000000000002',
    actor: 'user:owner-1',
    source_version: 3,
    subject: 'oauth/google:1',
    org_id: '11111111-1111-4111-8111-111111111111',
    change: 'removed',
    notify: ['oauth/google:2'],
  };

  it('is an authority kind whose body names one org, its change and who to notify', () => {
    expect(AuthorityKindSchema.safeParse('membership-removed').success).toBe(true);
    expect(MembershipRemovedRequestSchema.safeParse(request).success).toBe(true);
    expect(
      MembershipRemovedRequestSchema.safeParse({ ...request, change: 'demoted', notify: [] })
        .success
    ).toBe(true);
  });

  it('refuses an extra key, another change, a non-UUID org and more than 64 notified accounts', () => {
    expect(MembershipRemovedRequestSchema.safeParse({ ...request, role: 'admin' }).success).toBe(
      false
    );
    expect(MembershipRemovedRequestSchema.safeParse({ ...request, change: 'added' }).success).toBe(
      false
    );
    expect(MembershipRemovedRequestSchema.safeParse({ ...request, org_id: 'org-1' }).success).toBe(
      false
    );
    const notify = Array.from({ length: 65 }, (_, index) => `oauth/google:${index}`);
    expect(MembershipRemovedRequestSchema.safeParse({ ...request, notify }).success).toBe(false);
    expect(
      MembershipRemovedRequestSchema.safeParse({ ...request, notify: notify.slice(0, 64) }).success
    ).toBe(true);
  });

  it('can be a held effect', () => {
    const prepare = {
      intent_id: '22222222-2222-4222-8222-222222222222',
      subject: request.subject,
      predecessor_version: 2,
      mutation_digest: 'a'.repeat(64),
      effects: [{ kind: 'membership-removed', body: request }],
    };
    expect(AuthorityHoldPrepareSchema.safeParse(prepare).success).toBe(true);
    expect(
      AuthorityHoldPrepareSchema.safeParse({
        ...prepare,
        effects: [{ kind: 'membership-removed', body: { ...request, extra: 1 } }],
      }).success
    ).toBe(false);
  });
});

describe('the credential-reset authority sync', () => {
  const request = {
    operation_id: '00000000-0000-4000-8000-000000000003',
    actor: 'system:account-recovery',
    source_version: 9,
    subject: 'oauth/google:1',
    primary_email: 'user@example.com',
  };

  it('is an authority kind whose body names only the mailbox the reset keeps', () => {
    expect(AuthorityKindSchema.safeParse('credential-reset').success).toBe(true);
    expect(CredentialResetRequestSchema.safeParse(request).success).toBe(true);
  });

  it('refuses an extra key, a UTS-native subject and an address that is not lower-case', () => {
    for (const invalid of [
      { ...request, keep: ['workos'] },
      { ...request, subject: `uts_${'a'.repeat(26)}` },
      { ...request, primary_email: 'User@example.com' },
      { ...request, primary_email: undefined },
    ]) {
      expect(CredentialResetRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('can be a held effect', () => {
    const prepare = {
      intent_id: '22222222-2222-4222-8222-222222222223',
      subject: request.subject,
      predecessor_version: 8,
      mutation_digest: 'a'.repeat(64),
      effects: [{ kind: 'credential-reset', body: request }],
    };
    expect(AuthorityHoldPrepareSchema.safeParse(prepare).success).toBe(true);
    expect(
      AuthorityHoldPrepareSchema.safeParse({
        ...prepare,
        effects: [{ kind: 'credential-reset', body: { ...request, extra: 1 } }],
      }).success
    ).toBe(false);
  });
});

describe('the workos-relink authority sync', () => {
  const request = {
    operation_id: '00000000-0000-4000-8000-000000000004',
    actor: 'system:workos-relink',
    source_version: 9,
    subject: 'oauth/google:1',
    provider_subject: 'user_01HXYZ',
    verified_email: 'user@example.com',
    workos_connection_id: 'conn_01HXYZ',
    delete_passkeys: true,
  };

  it('is an authority kind whose body names the one WorkOS identity the relink keeps', () => {
    expect(AuthorityKindSchema.safeParse('workos-relink').success).toBe(true);
    expect(WorkosRelinkRequestSchema.safeParse(request).success).toBe(true);
    expect(
      WorkosRelinkRequestSchema.safeParse({ ...request, workos_connection_id: null }).success
    ).toBe(true);
  });

  it('refuses an extra key, a missing field, a UTS-native subject and an address that is not lower-case', () => {
    for (const invalid of [
      { ...request, keep: ['email'] },
      { ...request, subject: `uts_${'a'.repeat(26)}` },
      { ...request, verified_email: 'User@example.com' },
      { ...request, workos_connection_id: undefined },
      { ...request, delete_passkeys: undefined },
      { ...request, provider_subject: '' },
    ]) {
      expect(WorkosRelinkRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('can be a held effect', () => {
    const prepare = {
      intent_id: '22222222-2222-4222-8222-222222222224',
      subject: request.subject,
      predecessor_version: 8,
      mutation_digest: 'a'.repeat(64),
      effects: [{ kind: 'workos-relink', body: request }],
    };
    expect(AuthorityHoldPrepareSchema.safeParse(prepare).success).toBe(true);
    expect(
      AuthorityHoldPrepareSchema.safeParse({
        ...prepare,
        effects: [{ kind: 'workos-relink', body: { ...request, extra: 1 } }],
      }).success
    ).toBe(false);
  });
});

describe('the runtime delegation claim (dlg)', () => {
  const lease = {
    iss: 'http://localhost:8800',
    aud: 'kilo-gateway',
    scope: 'kilo-gateway:inference',
    sub: 'owner-1',
    client_id: 'kilo-extension',
    act: { sub: 'cloud-agent-next' },
    sid: '0f1e2d3c-4b5a-4968-8776-655443322110',
    jti: '9f1e2d3c-4b5a-4968-8776-655443322110',
    dlg: '1f1e2d3c-4b5a-4968-8776-655443322110',
    iat: 1_800_000_000,
    exp: 1_800_000_300,
    env: 'development',
  };

  it('admits a delegation id on a personal Cloud Agent gateway inference token', () => {
    expect(UtsAccessTokenClaimsSchema.safeParse(lease).success).toBe(true);
  });

  it('refuses a delegation id on any other token or that is not a UUID', () => {
    for (const overrides of [
      { act: { sub: 'kilo-mcp' } },
      { act: undefined },
      { aud: 'kilo-api', scope: 'kilo-api:cloud-agent.sessions.write' },
      { req: 'cloud-agent-next' },
      { dlg: 'lease-1' },
    ]) {
      expect(UtsAccessTokenClaimsSchema.safeParse({ ...lease, ...overrides }).success).toBe(false);
    }
  });
});

describe('the home-widget exchange', () => {
  const issued = {
    access_token: 'eyJ.widget.token',
    token_type: 'Bearer',
    expires_in: 600,
    audience: KILO_API_AUDIENCE,
    scope: KILO_API_HOME_WIDGET_SCOPE,
  } as const;
  const answer = {
    access_token: issued.access_token,
    issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
    token_type: 'Bearer',
    expires_in: 600,
    scope: KILO_API_HOME_WIDGET_SCOPE,
    issued_tokens: [issued],
    refresh_token: `kilo_rt_${'A'.repeat(65)}`,
    refresh_token_expires_in: 86_400,
  };

  it('registers the widget scope for the mobile app only, session-bound, any user', () => {
    expect(KILO_API_HOME_WIDGET_SCOPE).toBe('kilo-api:home-widget.use');
    expect(utsScopeEntry(KILO_API_HOME_WIDGET_SCOPE)).toMatchObject({
      audience: KILO_API_AUDIENCE,
      maxLifetimeSeconds: 600,
      allowedClients: ['kilo-mobile'],
      subjects: { kind: 'any_user' },
      patEligible: false,
      requiresSession: true,
      requiresOrgClaim: false,
      delegable: false,
      issuance: 'grant',
    });
    expect(UTS_REFRESH_TOKEN_TYPE_URN).toBe('urn:ietf:params:oauth:token-type:refresh_token');
    expect(UTS_HOME_WIDGET_GRANTS_PER_HOUR).toBe(10);
  });

  it('accepts one widget token with its widget grant refresh token', () => {
    expect(HomeWidgetGrantResponseSchema.parse(answer)).toEqual(answer);
  });

  it('refuses another scope, a second token, a missing refresh token or a mismatched first token', () => {
    const refused = [
      { ...answer, scope: 'kilo-api:profile.read' },
      { ...answer, issued_tokens: [issued, issued] },
      { ...answer, refresh_token: undefined },
      { ...answer, refresh_token: 'not-a-grant' },
      { ...answer, access_token: 'eyJ.other.token' },
      { ...answer, issued_token_type: UTS_REFRESH_TOKEN_TYPE_URN },
      { ...answer, expires_in: 601 },
    ];
    for (const body of refused) {
      expect(HomeWidgetGrantResponseSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('the bot-token mint request', () => {
  it('requires one account, one audience and one scope', () => {
    expect(
      BotTokenRequestSchema.parse({
        account: 'bot-internal-benchmark',
        audience: KILO_GATEWAY_AUDIENCE,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
      })
    ).toEqual({
      account: 'bot-internal-benchmark',
      audience: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
    });
    for (const body of [
      { account: 'bot-internal-benchmark', audience: KILO_API_AUDIENCE },
      { account: 'bot-internal-benchmark', scope: 'kilo-api:auto-routing.read' },
      { account: 'bot-internal-benchmark', audience: KILO_API_AUDIENCE, scope: '' },
      {
        account: 'bot-internal-benchmark',
        audience: KILO_API_AUDIENCE,
        scope: 'kilo-api:auto-routing.read',
        extra: true,
      },
    ]) {
      expect(BotTokenRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('the account check contract', () => {
  it('names the route and its scope exactly', () => {
    expect(UTS_ACCOUNT_CHECK_PATH).toBe('/internal/accounts/check');
    expect(UTS_ACCOUNT_CHECK_SCOPE).toBe('uts:accounts.read');
  });

  it('takes one app user id and nothing else', () => {
    expect(AccountCheckRequestSchema.parse({ app_user_id: 'oauth/google:1' })).toEqual({
      app_user_id: 'oauth/google:1',
    });
    for (const body of [
      {},
      { app_user_id: '' },
      { app_user_id: 'x'.repeat(256) },
      { app_user_id: 'oauth/google:1', extra: true },
      { app_user_id: 7 },
      { app_user_id: null },
    ]) {
      expect(AccountCheckRequestSchema.safeParse(body).success).toBe(false);
    }
  });

  it('answers exactly one boolean, never the id', () => {
    expect(AccountCheckAnswerSchema.parse({ exists: true })).toEqual({ exists: true });
    expect(AccountCheckAnswerSchema.parse({ exists: false })).toEqual({ exists: false });
    for (const body of [
      {},
      { exists: 'true' },
      { exists: 1 },
      { exists: true, app_user_id: 'x' },
    ]) {
      expect(AccountCheckAnswerSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('the grant liveness contract', () => {
  const SID = '0b0e7c1e-4a5c-4f43-9a51-5b3c8f6f0a11';
  const pair = { user_id: 'user-a', sid: SID };

  it('keeps the base request and answer strict without held', () => {
    expect(GrantsLiveRequestSchema.parse({ pairs: [pair] })).toEqual({ pairs: [pair] });
    expect(GrantsLiveAnswerSchema.parse({ live: [pair] })).toEqual({ live: [pair] });
    expect(GrantsLiveRequestSchema.safeParse({ pairs: [pair], held: true }).success).toBe(false);
    expect(GrantsLiveAnswerSchema.safeParse({ live: [], held: [] }).success).toBe(false);
  });

  it('parses held through the canonical extensions and still rejects unknown fields', () => {
    expect(GrantsLiveHeldRequestSchema.parse({ pairs: [pair], held: true })).toEqual({
      pairs: [pair],
      held: true,
    });
    expect(GrantsLiveHeldRequestSchema.parse({ pairs: [pair] })).toEqual({ pairs: [pair] });
    expect(GrantsLiveHeldAnswerSchema.parse({ live: [pair], held: [pair] })).toEqual({
      live: [pair],
      held: [pair],
    });
    // An earlier producer omits held; its answer remains valid.
    expect(GrantsLiveHeldAnswerSchema.parse({ live: [] })).toEqual({ live: [] });
    for (const body of [
      { pairs: [pair], held: 'yes' },
      { pairs: [pair], extra: true },
    ]) {
      expect(GrantsLiveHeldRequestSchema.safeParse(body).success).toBe(false);
    }
    for (const body of [
      { live: [], held: 'yes' },
      { live: [], held: [], extra: true },
      { live: [], held: Array(UTS_GRANTS_LIVE_MAX_PAIRS + 1).fill(pair) },
    ]) {
      expect(GrantsLiveHeldAnswerSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('the benchmark bot scopes', () => {
  it('lists the four canonical scopes in order', () => {
    expect(Object.values(BENCHMARK_BOT_SCOPES)).toEqual([
      KILO_GATEWAY_INFERENCE_SCOPE,
      KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
      KILO_API_BENCHMARK_CATALOG_SCOPE,
      KILO_API_AUTO_ROUTING_READ_SCOPE,
    ]);
  });
});

describe('the canonical bot identity contract', () => {
  const SERVICE_ACCOUNT_UUID = '0196e3a2-7b40-7c1a-9f11-4c28f091f2a1';

  it('derives service account ids and emails from the shared contract', () => {
    const userId = serviceAccountUserId(SERVICE_ACCOUNT_UUID);
    expect(userId).toBe(`${SERVICE_ACCOUNT_USER_ID_PREFIX}${SERVICE_ACCOUNT_UUID}`);
    expect(userId).toBe(`bot-sa-${SERVICE_ACCOUNT_UUID}`);
    expect(serviceAccountEmail(SERVICE_ACCOUNT_UUID)).toBe(
      `sa-${SERVICE_ACCOUNT_UUID}@${SERVICE_ACCOUNT_EMAIL_DOMAIN}`
    );
    expect(SERVICE_ACCOUNT_EMAIL_DOMAIN).toBe(BOT_EMAIL_DOMAIN);
    expect(BOT_EMAIL_DOMAIN).toBe('kilocode.internal');
  });

  it('enforces the canonical lowercase UUID service account id everywhere', () => {
    const valid = `bot-sa-${SERVICE_ACCOUNT_UUID}`;
    expect(SERVICE_ACCOUNT_USER_ID_PATTERN.source).toBe(
      '^bot-sa-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    );
    expect(isServiceAccountUserId(valid)).toBe(true);
    expect(ServiceAccountUserIdSchema.parse(valid)).toBe(valid);
    for (const malformed of [
      'bot-sa-not-a-uuid',
      'bot-sa-11111111-1111-4111-8111-11111111111',
      'bot-sa-11111111-1111-4111-8111-1111111111111',
      `bot-sa-${SERVICE_ACCOUNT_UUID.toUpperCase()}`,
      `bot-internal-${SERVICE_ACCOUNT_UUID}`,
      'oauth/google-12345',
    ]) {
      expect(isServiceAccountUserId(malformed)).toBe(false);
      expect(ServiceAccountUserIdSchema.safeParse(malformed).success).toBe(false);
    }
  });

  it('tolerates legacy stored bot user ids on read boundaries but keeps them bounded', () => {
    expect(StoredServiceAccountUserIdSchema.parse('bot-user-1')).toBe('bot-user-1');
    const canonical = `bot-sa-${SERVICE_ACCOUNT_UUID}`;
    expect(StoredServiceAccountUserIdSchema.parse(canonical)).toBe(canonical);
    expect(StoredServiceAccountUserIdSchema.parse('x'.repeat(128))).toHaveLength(128);
    expect(StoredServiceAccountUserIdSchema.safeParse('').success).toBe(false);
    expect(StoredServiceAccountUserIdSchema.safeParse('x'.repeat(129)).success).toBe(false);
    expect(ServiceAccountUserIdSchema.safeParse('bot-user-1').success).toBe(false);
  });

  it('derives internal bot ids, emails and patterns from one identity contract', () => {
    expect(INTERNAL_BOT_USER_ID_PREFIX).toBe('bot-internal-');
    expect(INTERNAL_BOT_PAYER_ORGANIZATION_ID).toBe(KILO_CI_BOT_PAYER_ORGANIZATION_ID);
    expect(DEFAULT_BENCHMARK_ORG_ID).toBe(INTERNAL_BOT_PAYER_ORGANIZATION_ID);
    expect(DEFAULT_BENCHMARK_USER_ID).toBe(internalBotUserId(DEFAULT_BENCHMARK_BOT_SLUG));
    expect(UTS_CI_TOKEN_MAX_LIFETIME_SECONDS).toBe(UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS);
    expect(BENCHMARK_BOT).toEqual({
      workload: 'auto-routing-benchmark',
      userId: DEFAULT_BENCHMARK_USER_ID,
      organizationId: DEFAULT_BENCHMARK_ORG_ID,
      maxLifetimeSeconds: 600,
    });
    expect(BENCHMARK_BOT_GRANT).toEqual({
      workload: BENCHMARK_BOT.workload,
      organizationId: BENCHMARK_BOT.organizationId,
      subjects: [BENCHMARK_BOT.userId],
      maxLifetimeSeconds: 600,
    });
    expect(BOUNCER_WATCH_BOT.maxLifetimeSeconds).toBe(600);
    expect(BOUNCER_WATCH_BOT_GRANT).toEqual({
      workload: BOUNCER_WATCH_BOT.workload,
      organizationId: BOUNCER_WATCH_BOT.organizationId,
      subjects: [BOUNCER_WATCH_BOT.userId],
      maxLifetimeSeconds: BOUNCER_WATCH_BOT.maxLifetimeSeconds,
    });
    expect(INTERNAL_BOT_SLUG_PATTERN.source).toBe('^[a-z0-9][a-z0-9-]{0,40}$');
    expect(INTERNAL_BOT_USER_ID_PATTERN.source).toBe('^bot-internal-[a-z0-9][a-z0-9-]{0,40}$');
    expect(UTS_BOT_ACCOUNT_PATTERN.source).toBe(
      '^(?:bot-internal-[a-z0-9][a-z0-9-]{0,40}|bot-(?:webhook|ci)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
    );
    expect(internalBotUserId('deploy-bot')).toBe('bot-internal-deploy-bot');
    expect(internalBotUserEmail('deploy-bot')).toBe('deploy-bot-internal-bot@kilocode.internal');
    expect(INTERNAL_BOT_SLUG_PATTERN.test('deploy-bot')).toBe(true);
    expect(INTERNAL_BOT_SLUG_PATTERN.test('-bad')).toBe(false);
    const userId = internalBotUserId('deploy-bot');
    expect(INTERNAL_BOT_USER_ID_PATTERN.test(userId)).toBe(true);
    expect(InternalBotUserIdSchema.parse(userId)).toBe(userId);
    expect(InternalBotUserIdSchema.safeParse('bot-internal-').success).toBe(false);
    expect(InternalBotUserIdSchema.safeParse('bot-internal--bad').success).toBe(false);
  });

  it('derives every product bot id, email and display name from the shared registry', () => {
    expect(PRODUCT_BOT_TYPES).toEqual([
      'code-review',
      'security-scan',
      'slack-bot',
      'discord-bot',
      'webhook-bot',
    ]);
    const expected = {
      'code-review': ['bot-code-review', 'code-review-bot', 'Code Review Bot'],
      'security-scan': ['bot-security-scan', 'security-scan-bot', 'Security Scan Bot'],
      'slack-bot': ['bot-slack', 'slack-bot', 'Slack Bot'],
      'discord-bot': ['bot-discord', 'discord-bot', 'Discord Bot'],
      'webhook-bot': ['bot-webhook', 'webhook-bot', 'Webhook Bot'],
    } as const;
    for (const botType of PRODUCT_BOT_TYPES) {
      const [idPrefix, emailSuffix, displayName] = expected[botType];
      expect(PRODUCT_BOTS[botType]).toEqual({ idPrefix, emailSuffix, displayName });
      expect(productBotUserId('org-1', botType)).toBe(`${idPrefix}-org-1`);
      expect(productBotUserEmail('org-1', botType)).toBe(
        `${emailSuffix}-org-1@${BOT_EMAIL_DOMAIN}`
      );
      expect(productBotDisplayName(botType)).toBe(displayName);
    }
    expect(WEBHOOK_BOT_ID_PREFIX).toBe(`${PRODUCT_BOTS['webhook-bot'].idPrefix}`);
    expect(WEBHOOK_BOT_EMAIL_SUFFIX).toBe(`${PRODUCT_BOTS['webhook-bot'].emailSuffix}`);
    expect(webhookBotUserId('org-1')).toBe('bot-webhook-org-1');
    expect(CI_BOT_ID_PREFIX).toBe('bot-ci');
  });

  it('accepts internal, webhook and CI bot accounts through the canonical pattern', () => {
    for (const account of [
      internalBotUserId('deploy-bot'),
      `bot-webhook-${SERVICE_ACCOUNT_UUID}`,
      `bot-ci-${SERVICE_ACCOUNT_UUID}`,
    ]) {
      expect(UTS_BOT_ACCOUNT_PATTERN.test(account)).toBe(true);
      expect(
        BotTokenRequestSchema.safeParse({
          account,
          audience: KILO_GATEWAY_AUDIENCE,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
        }).success
      ).toBe(true);
    }
    for (const account of [
      'bot-internal-',
      'bot-webhook-not-a-uuid',
      `bot-sa-${SERVICE_ACCOUNT_UUID}`,
    ]) {
      expect(UTS_BOT_ACCOUNT_PATTERN.test(account)).toBe(false);
      expect(
        BotTokenRequestSchema.safeParse({
          account,
          audience: KILO_GATEWAY_AUDIENCE,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
        }).success
      ).toBe(false);
    }
  });
});

describe('the Gateway CI bot workloads', () => {
  const workloads = Object.keys(GATEWAY_CI_BOTS) as Array<keyof typeof GATEWAY_CI_BOTS>;

  it('register one exact internal bot per job under the fixed Kilo payer', () => {
    expect(KILO_CI_BOT_PAYER_ORGANIZATION_ID).toBe('9d278969-5453-4ae3-a51f-a8d2274a7b56');
    expect(workloads).toEqual([
      'ci-kilocode-docs-sync',
      'ci-kilocode-v2-port-tracker',
      'ci-kilocode-landing-review-bot',
      'ci-kilocode-publish-version',
      'ci-kilo-bench-eval',
      'ci-kilo-bench-deepswe',
      'ci-kilo-bench-frontier',
      'ci-kilo-bench-smoke',
      'ci-handbook-weekly-digest',
      'ci-handbook-kilo-review',
      'ci-bouncer-review',
    ]);
    const bench = [
      'ci-kilo-bench-eval',
      'ci-kilo-bench-deepswe',
      'ci-kilo-bench-frontier',
      'ci-kilo-bench-smoke',
    ];
    for (const workload of workloads) {
      const bot = GATEWAY_CI_BOTS[workload];
      expect(isGatewayCiBotWorkload(workload)).toBe(true);
      expect(bot.accountId).toBe(`bot-internal-${bot.slug}`);
      expect(bot.accountId.length).toBeLessThanOrEqual(40);
      expect(bot.email).toBe(`${bot.slug}-internal-bot@kilocode.internal`);
      expect(gatewayCiBotAccountId(workload)).toBe(bot.accountId);
      expect(isGatewayCiBotAccountId(bot.accountId)).toBe(true);
      expect(gatewayCiBotMaxLifetimeSeconds(workload)).toBe(bench.includes(workload) ? 3600 : 600);
      expect(InternalBotAccountInputSchema.safeParse({ bot: bot.slug }).success).toBe(true);
    }
    expect(GATEWAY_CI_BOTS['ci-kilocode-landing-review-bot']).toMatchObject({
      slug: 'ci-kilocode-landing-review',
      accountId: 'bot-internal-ci-kilocode-landing-review',
    });
    expect(isGatewayCiBotWorkload('ci-kilo-bench-unknown')).toBe(false);
    expect(gatewayCiBotAccountId('ci-kilo-bench-unknown')).toBeUndefined();
    expect(gatewayCiBotMaxLifetimeSeconds('ci-kilo-bench-unknown')).toBe(0);
    expect(isGatewayCiBotAccountId('bot-internal-ci-kilo-bench-unknown')).toBe(false);
    expect(InternalBotAccountInputSchema.safeParse({ bot: 'bouncer-watch' }).success).toBe(true);
    expect(InternalBotAccountInputSchema.safeParse({ bot: 'benchmark' }).success).toBe(true);
    expect(InternalBotAccountInputSchema.safeParse({ bot: 'ci' }).success).toBe(false);
  });
});

describe('the KWF internal bot account contract', () => {
  it.each(['kwf-scanner', 'kwf-fixer', 'kwf-publisher'])(
    'accepts %s as a provisionable KWF bot',
    bot => {
      expect(InternalBotAccountInputSchema.parse({ bot })).toEqual({ bot });
    }
  );

  it('refuses to provision an inference bot for the KWF fixer launcher', () => {
    expect(InternalBotAccountInputSchema.safeParse({ bot: 'kwf-fixer-launcher' }).success).toBe(
      false
    );
  });
});

describe('the first-party clients', () => {
  it('register kilo-pi as a desktop device-grant client without attestation', () => {
    expect(firstPartyClient(KILO_PI_CLIENT_ID)).toEqual({
      kind: 'public_native',
      clientId: 'kilo-pi',
      name: 'Kilo Pi',
      clientClass: 'desktop',
      redirect: { kind: 'loopback', path: '/callback' },
      deviceGrant: true,
      attestation: 'none',
    });
  });
});

describe('the native email start', () => {
  it('keeps its attestation challenge in a domain of its own', () => {
    expect(UTS_EMAIL_START_ATTESTATION_CHALLENGE_LABEL).toBe(
      'kilo-uts-email-start-attestation-v1:'
    );
    const challenge = 'A'.repeat(43);
    expect(emailStartAttestationChallengeInput(challenge)).toBe(
      `${UTS_EMAIL_START_ATTESTATION_CHALLENGE_LABEL}${challenge}`
    );
    // A proof over a code can never be this proof: the hashed inputs differ by their label alone.
    expect(emailStartAttestationChallengeInput(challenge)).not.toBe(
      `kilo-uts-attestation-v1:${challenge}`
    );
  });

  it('issues an email challenge beside the platform and passkey ones', () => {
    expect(UTS_NATIVE_CHALLENGE_METHODS).toContain('email');
    expect(UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS).toBe(300);
    const parsed = UtsNativeChallengeResponseSchema.parse({
      method: 'email',
      challenge_id: 'B'.repeat(43),
      challenge: 'C'.repeat(43),
      expires_in: UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS,
    });
    expect(parsed.method).toBe('email');
  });

  it('derives the native challenge lifetimes from the shared sign-in contracts', () => {
    expect(UTS_SIGN_IN_FLOW_LIFETIME_SECONDS).toBe(600);
    expect(UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS).toBe(UTS_SIGN_IN_FLOW_LIFETIME_SECONDS);
    expect(UTS_NATIVE_PASSKEY_CHALLENGE_LIFETIME_SECONDS).toBe(
      UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS
    );
    expect(UTS_NATIVE_PASSKEY_CHALLENGE_LIFETIME_SECONDS).toBe(300);
    expect(UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS).toBe(300);
    expect(UTS_NATIVE_CODE_LIFETIME_SECONDS).toBe(60);
  });

  it('requires the challenge pair, and one key id only for App Attest', () => {
    const start = {
      client_id: 'kilo-mobile',
      email: 'user@example.com',
      challenge_id: 'B'.repeat(43),
      challenge: 'C'.repeat(43),
    };
    expect(UtsNativeEmailStartRequestSchema.safeParse(start).success).toBe(true);
    expect(
      UtsNativeEmailStartRequestSchema.safeParse({
        ...start,
        attestation: { type: 'play_integrity', proof: 'token' },
      }).success
    ).toBe(true);
    expect(
      UtsNativeEmailStartRequestSchema.safeParse({
        ...start,
        attestation: { type: 'play_integrity', proof: 'token', key_id: 'key' },
      }).success
    ).toBe(false);
    expect(
      UtsNativeEmailStartRequestSchema.safeParse({
        ...start,
        attestation: { type: 'app_attest_assertion', proof: 'assertion' },
      }).success
    ).toBe(false);
    expect(
      UtsNativeEmailStartRequestSchema.safeParse({
        ...start,
        attestation: { type: 'app_attest_assertion', proof: 'assertion', key_id: 'key' },
      }).success
    ).toBe(true);
    const { challenge_id: _challengeId, ...withoutChallenge } = start;
    expect(UtsNativeEmailStartRequestSchema.safeParse(withoutChallenge).success).toBe(false);
  });

  it('names attestation_required as a native refusal the app can act on', () => {
    expect(UTS_NATIVE_SIGNIN_ERRORS).toContain('attestation_required');
  });
});

describe('the staff scope step-up policy', () => {
  it('derives the staff step-up window from the canonical STS approver window', () => {
    expect(UTS_BROWSER_STAFF_STEP_UP_MAX_AGE_SECONDS).toBe(CanonicalApproverStepUpMaxAgeSeconds);
    expect(UTS_BROWSER_REAUTH_MAX_AGE_SECONDS).toBe(600);
  });

  it('derives the staff step-up window from the sts service-names module, not a local literal', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts/service-names', async importOriginal => {
      const actual = await importOriginal<typeof StsServiceNames>();
      return { ...actual, APPROVER_STEP_UP_MAX_AGE_SECONDS: 4321 };
    });
    try {
      const browserSessions = await import('./browser-sessions');
      expect(browserSessions.UTS_BROWSER_STAFF_STEP_UP_MAX_AGE_SECONDS).toBe(4321);
      expect(browserSessions.UTS_BROWSER_REAUTH_MAX_AGE_SECONDS).toBe(600);
    } finally {
      vi.doUnmock('@kilocode/sts-contracts/service-names');
      vi.resetModules();
    }
  });
  it('leaves the recovery clear to the Web target-bound step-up and keeps the UTS mint step-up on the key removal', () => {
    // The Web repair binds its own target-bound passkey step-up to the account before it mints
    // this token, so UTS must not demand a second ceremony from an SSO browser session.
    expect(utsScopeEntry(UTS_RECOVERY_CLEAR_SCOPE)).toMatchObject({
      audience: 'uts',
      allowedClients: ['kilo-web'],
      stepUp: false,
      privileged: true,
      requiresSession: true,
      subjects: { kind: 'staff', list: UTS_KEYS_STAFF_LIST },
    });
    expect(utsScopeEntry(UTS_KEYS_REVOKE_KID_SCOPE)).toMatchObject({
      stepUp: true,
      privileged: true,
      requiresSession: true,
    });
  });

  it('allows any stepped-up web browser session to mint internal read-proxy management tokens', () => {
    expect(utsScopeEntry('internal-read-proxy:staff.manage')).toMatchObject({
      allowedClients: ['kilo-web'],
      requiresSession: true,
      accountOnly: true,
      stepUp: true,
      privileged: true,
      subjects: { kind: 'any_user' },
    });
  });

  it('requires a passkey step-up and keeps secret-CRUD scopes account-only', () => {
    expect(utsScopeEntry(STS_SECRET_CRUD.scope)).toMatchObject({
      audience: 'sts',
      allowedClients: ['kilo-web'],
      requiresSession: true,
      maxLifetimeSeconds: 300,
      accountOnly: true,
      stepUp: true,
      privileged: true,
      subjects: { kind: 'any_user' },
    });
    expect(utsScopeEntry(STS_SECRET_CRUD_APPROVE.scope)).toMatchObject({
      audience: 'sts',
      allowedClients: ['kilo-web'],
      requiresSession: true,
      maxLifetimeSeconds: 300,
      accountOnly: true,
      stepUp: true,
      privileged: true,
      subjects: { kind: 'any_user' },
    });
  });
});

describe('client vs server UTS access-token claim schemas', () => {
  const baseClaims = {
    iss: 'https://uts.kiloapps.io',
    exp: 2_000_000_600,
    iat: 2_000_000_000,
    aud: 'kilo-api',
    sub: 'user_123',
    client_id: 'kilo-mobile',
    jti: '00000000-0000-4000-8000-000000000001',
    scope: 'kilo-api:profile.read',
    sid: '00000000-0000-4000-8000-000000000002',
    env: 'production',
    sso_org: 'org_01K1V7KF5MXBPGS665QA5JRXSX',
  };

  describe('RPC result disposal', () => {
    /** A result whose `Symbol.dispose` getter throws, as a hostile Proxy's would. */
    function throwingDisposeResult(): unknown {
      return new Proxy(
        {},
        {
          get() {
            throw new Error('dispose getter blew up');
          },
        }
      );
    }

    it.each(['synchronous', 'asynchronous'])(
      'copies RPC data before disposing the original result (%s)',
      async mode => {
        const disposeSymbol: unknown = Reflect.get(Symbol, 'dispose');
        expect(typeof disposeSymbol).toBe('symbol');
        if (typeof disposeSymbol !== 'symbol') return;
        let disposed = false;
        const dispose = vi.fn(() => {
          disposed = true;
        });
        const result = {
          get value() {
            if (disposed) throw new Error('RPC result was already disposed');
            return 'answer';
          },
        };
        Object.defineProperty(result, disposeSymbol, { value: dispose });

        const pending =
          mode === 'synchronous' ? plainRpcCopy(result) : plainRpcResult(Promise.resolve(result));
        expect(dispose).toHaveBeenCalledTimes(mode === 'synchronous' ? 1 : 0);
        const copy = await pending;
        expect(copy).toEqual({ value: 'answer' });
        expect(Object.getOwnPropertySymbols(copy)).not.toContain(disposeSymbol);
        expect(dispose).toHaveBeenCalledOnce();
      }
    );

    it('never throws from disposeRpcResult when the dispose getter throws', () => {
      expect(() => disposeRpcResult(throwingDisposeResult())).not.toThrow();
      expect(() => disposeRpcResult(null)).not.toThrow();
      expect(() => disposeRpcResult(undefined)).not.toThrow();
      expect(() => disposeRpcResult('primitive')).not.toThrow();
    });

    it('never masks a withRpcResult callback outcome when the dispose getter throws', () => {
      expect(withRpcResult(throwingDisposeResult(), () => 'value')).toBe('value');
      const failure = new Error('callback failed');
      expect(() =>
        withRpcResult(throwingDisposeResult(), () => {
          throw failure;
        })
      ).toThrow(failure);
    });
  });

  it('requires a recovery_clear decision binding on the recovery-clear scope with its exact target fields', () => {
    const recovery = {
      ...baseClaims,
      aud: 'uts',
      client_id: 'kilo-web',
      scope: 'uts:recovery.clear',
    };
    const binding = { action: 'recovery_clear', subject: 'user-1', operation_id: 'op-1' };
    for (const schema of [UtsAccessTokenClaimsSchema, UtsClientAccessTokenClaimsSchema]) {
      expect(schema.safeParse(recovery).success).toBe(false);
      expect(schema.safeParse({ ...recovery, decision_binding: binding }).success).toBe(true);
      for (const decision_binding of [
        { ...binding, subject: '' },
        { ...binding, operation_id: '' },
        { action: 'recovery_clear', subject: 'user-1' },
        { ...binding, request_id: '00000000-0000-4000-8000-000000000009' },
        {
          action: 'secret_crud_approve',
          request_id: '00000000-0000-4000-8000-000000000009',
          nonce: 'n'.repeat(32),
        },
      ]) {
        expect(schema.safeParse({ ...recovery, decision_binding }).success).toBe(false);
      }
      expect(schema.safeParse({ ...baseClaims, decision_binding: binding }).success).toBe(false);
    }
  });

  it('validates the recovery_clear browser-mint target schema strictly', () => {
    expect(UTS_BROWSER_RECOVERY_CLEAR_PARAM).toBe('recovery_clear');
    const valid = {
      subject: 'oauth/quarantined-1',
      operation_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
    };
    expect(BrowserRecoveryClearTargetSchema.safeParse(valid)).toEqual({
      success: true,
      data: valid,
    });
    for (const invalid of [
      { ...valid, subject: '' },
      { ...valid, subject: '   ' },
      { ...valid, subject: ' oauth/quarantined-1 ' },
      { ...valid, subject: 'a'.repeat(256) },
      { ...valid, operation_id: '' },
      { ...valid, operation_id: 'not-a-uuid' },
      { subject: valid.subject },
      { operation_id: valid.operation_id },
      { ...valid, action: 'recovery_clear' },
    ]) {
      expect(BrowserRecoveryClearTargetSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('accepts a read_proxy_mint decision binding only on the internal-read-proxy staff scope', () => {
    expect(INTERNAL_READ_PROXY_MINT_ACTION).toBe('read_proxy_mint');
    const staffManage = {
      ...baseClaims,
      aud: 'internal-read-proxy',
      client_id: 'kilo-web',
      scope: 'internal-read-proxy:staff.manage',
    };
    const binding = {
      action: INTERNAL_READ_PROXY_MINT_ACTION,
      service: 'db',
      ttl_days: 7,
      params_hash: 'a'.repeat(64),
    };
    expect(UtsAccessTokenClaimsSchema.safeParse(staffManage).success).toBe(true);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({ ...staffManage, decision_binding: binding }).success
    ).toBe(true);
    for (const decision_binding of [
      { ...binding, service: 'unknown-service' },
      { ...binding, ttl_days: 14 },
      { ...binding, params_hash: 'A'.repeat(64) },
      { ...binding, params_hash: 'a'.repeat(63) },
      { action: 'read_proxy_mint', service: 'db', ttl_days: 7 },
      { ...binding, extra: true },
      { action: 'recovery_clear', subject: 'user-1', operation_id: 'op-1' },
      {
        action: 'secret_crud_approve',
        request_id: '00000000-0000-4000-8000-000000000009',
        nonce: 'n'.repeat(32),
      },
    ]) {
      expect(
        UtsAccessTokenClaimsSchema.safeParse({ ...staffManage, decision_binding }).success
      ).toBe(false);
    }
    expect(
      UtsAccessTokenClaimsSchema.safeParse({ ...baseClaims, decision_binding: binding }).success
    ).toBe(false);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({
        ...baseClaims,
        aud: 'sts',
        client_id: 'kilo-web',
        scope: 'sts:secret-crud.approve',
        decision_binding: binding,
      }).success
    ).toBe(false);
  });

  it('validates the read_proxy_mint browser-mint target schema strictly', () => {
    expect(UTS_BROWSER_READ_PROXY_MINT_PARAM).toBe('read_proxy_mint');
    const valid = {
      service: 'r2',
      ttl_days: 1,
      params_hash: '0123456789abcdef'.repeat(4),
    };
    expect(BrowserReadProxyMintTargetSchema.safeParse(valid)).toEqual({
      success: true,
      data: valid,
    });
    for (const invalid of [
      { ...valid, service: 'not-a-service' },
      { ...valid, ttl_days: 14 },
      { ...valid, params_hash: 'not-a-hash' },
      { ...valid, params_hash: '0123456789ABCDEF'.repeat(4) },
      { service: valid.service, ttl_days: valid.ttl_days },
      { ...valid, action: 'read_proxy_mint' },
    ]) {
      expect(BrowserReadProxyMintTargetSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('keeps the secret-CRUD decision binding exactly on the approve scope', () => {
    const approve = {
      ...baseClaims,
      aud: 'sts',
      client_id: 'kilo-web',
      scope: 'sts:secret-crud.approve',
    };
    const secretBinding = {
      action: 'secret_crud_approve',
      request_id: '00000000-0000-4000-8000-000000000009',
      nonce: 'n'.repeat(32),
    };
    expect(
      UtsAccessTokenClaimsSchema.safeParse({ ...approve, decision_binding: secretBinding }).success
    ).toBe(true);
    expect(UtsAccessTokenClaimsSchema.safeParse(approve).success).toBe(false);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({
        ...approve,
        decision_binding: { action: 'recovery_clear', subject: 'user-1', operation_id: 'op-1' },
      }).success
    ).toBe(false);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({ ...baseClaims, decision_binding: secretBinding })
        .success
    ).toBe(false);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({
        ...approve,
        decision_binding: {
          action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
          request_id: '00000000-0000-4000-8000-000000000009',
          value_sha256: 'a'.repeat(64),
        },
      }).success
    ).toBe(false);
  });

  it('derives the secret-CRUD decision binding branches from sts-contracts', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof StsContracts>();
      return {
        ...actual,
        SecretCrudDecisionBindingSchema: z.discriminatedUnion('action', [
          z.strictObject({
            action: z.enum(['secret_crud_approve', 'secret_crud_reject']),
            request_id: z.string().min(1),
            nonce: z.string().min(1),
          }),
          z.strictObject({
            action: z.literal('secret_crud_execute_write'),
            request_id: z.string().min(1),
            value_sha256: z.string().min(1),
          }),
        ]),
      };
    });
    try {
      const { UtsAccessTokenClaimsSchema: tokenSchema } = await import('./token');
      const approve = {
        ...baseClaims,
        aud: 'sts',
        client_id: 'kilo-web',
        scope: 'sts:secret-crud.approve',
        decision_binding: {
          action: 'secret_crud_approve',
          request_id: 'relaxed-request-id',
          nonce: 'n',
        },
      };
      expect(tokenSchema.safeParse(approve).success).toBe(true);
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });

  it('validates the secret_crud_write browser-mint target schema and confines its binding to sts:secret-crud', () => {
    expect(UTS_BROWSER_SECRET_CRUD_WRITE_PARAM).toBe('secret_crud_write');
    const valid = {
      request_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
      value_sha256: '0123456789abcdef'.repeat(4),
    };
    expect(BrowserSecretCrudWriteTargetSchema.safeParse(valid)).toEqual({
      success: true,
      data: valid,
    });
    for (const invalid of [
      { ...valid, request_id: 'not-a-uuid' },
      { ...valid, value_sha256: '' },
      { ...valid, value_sha256: 'a'.repeat(63) },
      { ...valid, value_sha256: 'a'.repeat(65) },
      { ...valid, value_sha256: 'A'.repeat(64) },
      { ...valid, value_sha256: 'g'.repeat(64) },
      { request_id: valid.request_id },
      { value_sha256: valid.value_sha256 },
      { ...valid, action: SECRET_CRUD_EXECUTE_WRITE_ACTION },
    ]) {
      expect(BrowserSecretCrudWriteTargetSchema.safeParse(invalid).success).toBe(false);
    }

    const secretCrud = {
      ...baseClaims,
      aud: 'sts',
      client_id: 'kilo-web',
      scope: STS_SECRET_CRUD_SCOPE,
    };
    const writeBinding = { action: SECRET_CRUD_EXECUTE_WRITE_ACTION, ...valid };
    for (const schema of [UtsAccessTokenClaimsSchema, UtsClientAccessTokenClaimsSchema]) {
      expect(schema.safeParse(secretCrud).success).toBe(true);
      expect(schema.safeParse({ ...secretCrud, decision_binding: writeBinding }).success).toBe(
        true
      );
      for (const decision_binding of [
        { ...writeBinding, value_sha256: 'A'.repeat(64) },
        { ...writeBinding, value_sha256: 'a'.repeat(63) },
        { ...writeBinding, request_id: 'not-a-uuid' },
        { ...writeBinding, extra: true },
        {
          action: 'secret_crud_approve',
          request_id: valid.request_id,
          nonce: 'n'.repeat(32),
        },
        { action: 'recovery_clear', subject: 'user-1', operation_id: 'op-1' },
      ]) {
        expect(schema.safeParse({ ...secretCrud, decision_binding }).success).toBe(false);
      }
      expect(schema.safeParse({ ...baseClaims, decision_binding: writeBinding }).success).toBe(
        false
      );
    }
  });

  it('requires a revoke_kid decision binding on the revoke-kid scope with its exact target kid', () => {
    const revoke = {
      ...baseClaims,
      aud: 'uts',
      client_id: 'kilo-web',
      scope: UTS_KEYS_REVOKE_KID_SCOPE,
    };
    const kid = `uts-token-07-${'A'.repeat(43)}`;
    const binding = { action: 'revoke_kid', kid };
    for (const schema of [UtsAccessTokenClaimsSchema, UtsClientAccessTokenClaimsSchema]) {
      expect(schema.safeParse(revoke).success).toBe(false);
      expect(schema.safeParse({ ...revoke, decision_binding: binding }).success).toBe(true);
      for (const decision_binding of [
        { action: 'revoke_kid', kid: '' },
        { action: 'revoke_kid', kid: 'not-a-kid' },
        { action: 'revoke_kid' },
        { ...binding, subject: 'user-1' },
        { action: 'recovery_clear', subject: 'user-1', operation_id: 'op-1' },
        {
          action: 'secret_crud_approve',
          request_id: '00000000-0000-4000-8000-000000000009',
          nonce: 'n'.repeat(32),
        },
      ]) {
        expect(schema.safeParse({ ...revoke, decision_binding }).success).toBe(false);
      }
      expect(schema.safeParse({ ...baseClaims, decision_binding: binding }).success).toBe(false);
    }
    expect(
      UtsAccessTokenClaimsSchema.safeParse({
        ...baseClaims,
        aud: 'uts',
        client_id: 'kilo-web',
        scope: 'uts:recovery.clear',
        decision_binding: binding,
      }).success
    ).toBe(false);
  });

  it('accepts sso_org in both schemas, accepts unknown future claims only on the client schema, and keeps all cross-field refinements', () => {
    expect(UtsAccessTokenClaimsSchema.safeParse(baseClaims).success).toBe(true);
    expect(UtsClientAccessTokenClaimsSchema.safeParse(baseClaims).success).toBe(true);

    const withFutureClaim = { ...baseClaims, future_claim: 'v2' };
    expect(UtsAccessTokenClaimsSchema.safeParse(withFutureClaim).success).toBe(false);
    expect(UtsClientAccessTokenClaimsSchema.safeParse(withFutureClaim).success).toBe(true);

    const invalidWorkflowRoot = {
      ...withFutureClaim,
      workflow_root: '00000000-0000-4000-8000-000000000003',
    };
    expect(UtsClientAccessTokenClaimsSchema.safeParse(invalidWorkflowRoot).success).toBe(false);
  });

  it('keeps the strict actor chain while STS keeps its loose actor parsing', () => {
    const delegated = {
      ...baseClaims,
      act: { sub: 'service:a', client_id: 'kilo-cli', act: { sub: 'service:b' } },
    };
    for (const schema of [UtsAccessTokenClaimsSchema, UtsClientAccessTokenClaimsSchema]) {
      expect(schema.safeParse(delegated).success).toBe(true);
      expect(
        schema.safeParse({
          ...delegated,
          act: { sub: 'service:a', client_id: 'kilo-cli', extra: 1 },
        }).success
      ).toBe(false);
      expect(
        schema.safeParse({
          ...delegated,
          act: { sub: 'service:a', act: { sub: 'service:b', extra: 1 } },
        }).success
      ).toBe(false);
    }
    expect(CanonicalActorSchema.safeParse({ sub: 'service:a', extra: 1 }).success).toBe(true);
    expect(CanonicalStrictActorSchema.safeParse({ sub: 'service:a', extra: 1 }).success).toBe(
      false
    );
  });

  it('requires positive integer numeric dates while STS allows zero', () => {
    for (const schema of [UtsAccessTokenClaimsSchema, UtsClientAccessTokenClaimsSchema]) {
      expect(schema.safeParse({ ...baseClaims, iat: 0 }).success).toBe(false);
      expect(schema.safeParse({ ...baseClaims, exp: 0 }).success).toBe(false);
      expect(schema.safeParse({ ...baseClaims, grant_exp: 0 }).success).toBe(false);
      expect(schema.safeParse({ ...baseClaims, auth_time: 0 }).success).toBe(false);
      expect(schema.safeParse({ ...baseClaims, iat: 2_000_000_000.5 }).success).toBe(false);
      expect(schema.safeParse({ ...baseClaims, iat: -1 }).success).toBe(false);
    }
    expect(CanonicalNumericDateSchema.safeParse(0).success).toBe(true);
    expect(CanonicalNumericDateSchema.safeParse(-1).success).toBe(false);
  });

  it('tolerates both legacy single-scope PAT records and expanded multi-scope + ssoOrg PAT records', () => {
    const legacy = {
      patId: '00000000-0000-4000-8000-000000000010',
      subject: 'user-1',
      audience: 'cloud-agent-next',
      scope: 'cloud-agent-next:sandboxes.v1.use',
      org: '00000000-0000-4000-8000-000000000020',
      expiresAt: 1_900_000_000,
    };
    const parsedLegacy = UtsPatRecordSchema.parse(legacy);
    expect(utsPatRecordScopes(parsedLegacy)).toEqual(['cloud-agent-next:sandboxes.v1.use']);
    expect(parsedLegacy.ssoOrg).toBeUndefined();

    const expanded = {
      ...legacy,
      scopes: ['cloud-agent-next:sandboxes.v1.use', 'cloud-agent-next:sandboxes.v1.config'],
      ssoOrg: 'org_workos_123',
    };
    const parsedExpanded = UtsPatRecordSchema.parse(expanded);
    expect(utsPatRecordScopes(parsedExpanded)).toEqual([
      'cloud-agent-next:sandboxes.v1.use',
      'cloud-agent-next:sandboxes.v1.config',
    ]);
    const readonlyScopes = utsPatRecordScopes({
      scope: 'cloud-agent-next:sandboxes.v1.use',
      scopes: ['cloud-agent-next:sandboxes.v1.use'] as const,
    });
    expect(readonlyScopes).toEqual(['cloud-agent-next:sandboxes.v1.use']);
    expect(parsedExpanded.ssoOrg).toBe('org_workos_123');
    expect(
      UtsPatLookupResultSchema.safeParse({ status: 'found', record: parsedExpanded }).success
    ).toBe(true);
    expect(UtsPatRecordSchema.safeParse({ ...legacy, scopes: [] }).success).toBe(false);
    expect(UtsPatRecordSchema.safeParse({ ...legacy, unknownField: true }).success).toBe(false);

    const summary = {
      id: '00000000-0000-4000-8000-000000000010',
      name: 'ci-token',
      audience: 'kilo-gateway',
      scope: 'kilo-gateway:inference',
      scopes: ['kilo-gateway:inference', 'cloud-agent-next:sandboxes.v1.use'],
      org: '00000000-0000-4000-8000-000000000020',
      sso_org: 'org_workos_123',
      last_four: 'abcd',
      created_at: '2026-12-14T00:00:00Z',
      expires_at: '2027-03-14T00:00:00Z',
      last_used_at: null,
    };
    expect(PatSummarySchema.safeParse(summary).success).toBe(true);
    expect(PatSummarySchema.safeParse({ ...summary, sso_org: null }).success).toBe(true);
    const { sso_org: _omitted, ...legacySummary } = summary;
    expect(PatSummarySchema.safeParse(legacySummary).success).toBe(true);
  });
});

describe('the canonical PAT lookup record', () => {
  it('aliases the sts-contracts schema by reference', () => {
    expect(UtsPatRecordSchema).toBe(PatRecordSchema);
  });

  it('validates lookup results with the canonical strict record shape', () => {
    const record = {
      patId: '22222222-2222-4222-8222-222222222222',
      subject: 'user-1',
      audience: 'kilo-gateway',
      scope: 'kilo-gateway:inference',
      org: '11111111-1111-4111-8111-111111111111',
      expiresAt: 1_800_000_000,
    };
    expect(UtsPatLookupResultSchema.safeParse({ status: 'found', record }).success).toBe(true);
    expect(
      UtsPatLookupResultSchema.safeParse({
        status: 'found',
        record: { ...record, audience: '1gateway' },
      }).success
    ).toBe(false);
  });
});

describe('the canonical org bot-key lookup record', () => {
  it('aliases the sts-contracts schema by reference', () => {
    expect(UtsBotKeyRecordSchema).toBe(BotKeyRecordSchema);
  });

  it('reuses the sts-contracts audience and scope patterns', () => {
    expect(UTS_SERVICE_NAME_PATTERN_FROM_TOKEN).toBe(UTS_SERVICE_NAME_PATTERN);
    expect(UTS_SCOPE_PATTERN_FROM_TOKEN).toBe(UTS_SCOPE_PATTERN);
  });

  it('validates lookup results with the canonical record shape', () => {
    const record = {
      botKeyId: '22222222-2222-4222-8222-222222222222',
      org: '11111111-1111-4111-8111-111111111111',
      audience: 'kilo-gateway',
      scope: 'kilo-gateway:inference',
      validUntil: 1_800_000_000,
    };
    expect(UtsBotKeyLookupResultSchema.safeParse({ status: 'found', record }).success).toBe(true);
    expect(
      UtsBotKeyLookupResultSchema.safeParse({
        status: 'found',
        record: { ...record, audience: 'Invalid Audience' },
      }).success
    ).toBe(false);
  });
});

describe('the canonical UTS verification contract', () => {
  it('derives the UTS access-token type and environment schema from sts-contracts', () => {
    expect(UTS_ACCESS_TOKEN_TYPE).toBe(CanonicalAccessTokenType);
    expect(UtsEnvironmentSchema).toBe(CanonicalStsEnvironmentSchema);
    for (const environment of ['production', 'development'] as const) {
      expect(UtsEnvironmentSchema.safeParse(environment).success).toBe(true);
    }
    expect(UtsEnvironmentSchema.safeParse('staging').success).toBe(false);
  });

  it('derives the UTS access-token type from the canonical STS contract, not a local literal', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof StsContracts>();
      return { ...actual, ACCESS_TOKEN_TYPE: 'mock-at+jwt' };
    });
    try {
      const tokenModule = await import('./token');
      expect(tokenModule.UTS_ACCESS_TOKEN_TYPE).toBe('mock-at+jwt');
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });

  it('re-exports the sts-contracts constants by identity', () => {
    expect(UTS_SIGNER_COUNT).toBe(CanonicalUtsSignerCount);
    expect(UTS_TOKEN_KID_PREFIX).toBe(CanonicalUtsTokenKidPrefix);
    expect(UTS_FEED_KID_PREFIX).toBe(CanonicalUtsFeedKidPrefix);
    expect(UTS_JWKS_OLDEST_AGE_HEADER).toBe(CanonicalUtsJwksOldestAgeHeader);
    expect(UTS_JWKS_OLDEST_READ_AT_HEADER).toBe(CanonicalUtsJwksOldestReadAtHeader);
    expect(UTS_JWKS_INCOMPLETE_SIGNERS_HEADER).toBe(CanonicalUtsJwksIncompleteSignersHeader);
    expect(FEED_HEAD_TYPE).toBe(CanonicalFeedHeadType);
    expect(FEED_SHARD_COUNT).toBe(CanonicalFeedShardCount);
    expect(FEED_INLINE_LIST_MAX_BYTES).toBe(CanonicalFeedInlineListMaxBytes);
    expect(signerOfTokenKid).toBe(canonicalSignerOfTokenKid);
    expect(UTS_DPOP_ALGORITHMS).toBe(CanonicalDpopAlgorithms);
  });

  it('parses incomplete-signers headers and refuses malformed values', () => {
    expect(
      incompleteSignersHeader(new Headers({ [UTS_JWKS_INCOMPLETE_SIGNERS_HEADER]: '7, 3, 7' }))
    ).toEqual([3, 7]);
    expect(incompleteSignersHeader(new Headers())).toBeNull();
    expect(() =>
      incompleteSignersHeader(new Headers({ [UTS_JWKS_INCOMPLETE_SIGNERS_HEADER]: '16' }))
    ).toThrow('malformed incomplete-signers header');
  });
});

describe('OpenAI Web BYOK connect UTS callback relay contract', () => {
  it('distinguishes tagged Web connect states from 43-char UTS states and derives UTS callback URIs', () => {
    const utsState = 'A'.repeat(43);
    const webState = `${UTS_OPENAI_WEB_CONNECT_STATE_PREFIX}${utsState}`;
    expect(isUtsOpenAiWebConnectState(webState)).toBe(true);
    expect(isUtsOpenAiWebConnectState(utsState)).toBe(false);
    expect(
      isUtsOpenAiWebConnectState(`${UTS_OPENAI_WEB_CONNECT_STATE_PREFIX}${'A'.repeat(42)}`)
    ).toBe(false);
    expect(
      isUtsOpenAiWebConnectState(`${UTS_OPENAI_WEB_CONNECT_STATE_PREFIX}${'A'.repeat(123)}`)
    ).toBe(false);
    expect(
      isUtsOpenAiWebConnectState(`${UTS_OPENAI_WEB_CONNECT_STATE_PREFIX}${'A'.repeat(42)}!`)
    ).toBe(false);
    expect(isUtsOpenAiWebConnectState(null)).toBe(false);

    expect(UTS_OPENAI_WEB_CONNECT_CALLBACK_PATH).toBe('/auth/openai/callback');
    expect(UTS_OPENAI_WEB_CONNECT_CALLBACK_PARAMS).toEqual([
      'code',
      'state',
      'iss',
      'error',
      'error_description',
    ]);
    expect(utsOpenAiWebConnectRedirectUri('production')).toBe(
      'https://uts.kiloapps.io/signin/oauth/openai/callback'
    );
    expect(utsOpenAiWebConnectRedirectUri('development')).toBe(
      'http://localhost:8800/signin/oauth/openai/callback'
    );
  });
});

describe('ticket scope mapping grants', () => {
  it('lets each listed client mint a ticket only under a registered scope it may hold', () => {
    for (const mapping of Object.values(UTS_TICKET_SCOPE_MAPPING)) {
      if (mapping.grant === undefined) continue;
      const entry = utsScopeEntry(mapping.grant.scope);
      expect(entry, mapping.grant.scope).not.toBeNull();
      for (const client of mapping.grant.clients) {
        expect(entry?.allowedClients, `${client} may hold ${mapping.grant.scope}`).toContain(
          client
        );
      }
    }
  });

  it('lets the mobile app mint a terminal ticket under the session write scope it creates the terminal with', () => {
    expect(ticketMappingOfAudience('cloud-agent-terminal')).toEqual({
      purpose: 'terminal',
      audience: 'cloud-agent-terminal',
      service: 'cloud-agent-next',
      grant: { clients: ['kilo-mobile'], scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite },
    });
    expect(ticketMappingOfAudience('cloud-agent-preview')?.grant).toBeUndefined();
  });

  it('derives Cloud Agent entry-ticket audiences from the canonical scope mapping and scopes', () => {
    expect(CLOUD_AGENT_STREAM_TICKET_AUDIENCE).toBe(
      UTS_TICKET_SCOPE_MAPPING['cloud-agent-next:stream']?.audience
    );
    expect(CLOUD_AGENT_TERMINAL_TICKET_AUDIENCE).toBe(
      UTS_TICKET_SCOPE_MAPPING['cloud-agent-next:terminal']?.audience
    );
    expect(cloudAgentEntryTicketScopeAndAudience('stream')).toEqual({
      scope: 'cloud-agent-next:stream',
      audience: CLOUD_AGENT_STREAM_TICKET_AUDIENCE,
    });
    expect(cloudAgentEntryTicketScopeAndAudience('terminal')).toEqual({
      scope: 'cloud-agent-next:terminal',
      audience: CLOUD_AGENT_TERMINAL_TICKET_AUDIENCE,
    });
  });
});

describe('legacy interactive credential classification', () => {
  it('treats exactly the non-interactive token sources as non-interactive', () => {
    expect([...NON_INTERACTIVE_LEGACY_TOKEN_SOURCES].sort()).toEqual(
      [
        'cloud-agent',
        'webhook-trigger',
        'code-review',
        'security-agent',
        'kilo-bot',
        'mcp-catalog',
        'internal-bot',
        'discord-bot',
      ].sort()
    );
    for (const tokenSource of NON_INTERACTIVE_LEGACY_TOKEN_SOURCES) {
      expect(isInteractiveLegacyCredential({ tokenSource })).toBe(false);
    }
    expect(isInteractiveLegacyCredential({ tokenSource: 'kilo-chat' })).toBe(true);
  });

  it('applies classification precedence in order', () => {
    expect(
      isInteractiveLegacyCredential({
        deletionAudience: true,
        botId: 'bot',
        tokenSource: 'kilo-chat',
      })
    ).toBe(false);
    expect(isInteractiveLegacyCredential({ botId: 'bot', tokenPurpose: 'human-api' })).toBe(false);
    expect(
      isInteractiveLegacyCredential({ cloudAgentAuthority: {}, tokenPurpose: 'human-api' })
    ).toBe(false);
    expect(isInteractiveLegacyCredential({ internalApiUse: true, tokenPurpose: 'human-api' })).toBe(
      false
    );
    expect(isInteractiveLegacyCredential({ tokenPurpose: 'human-api' })).toBe(true);
    expect(isInteractiveLegacyCredential({ tokenPurpose: 'device-access' })).toBe(true);
    expect(isInteractiveLegacyCredential({ tokenPurpose: 'delegated-workload' })).toBe(false);
    expect(
      isInteractiveLegacyCredential({
        tokenPurpose: 'human-api',
        runtimeAdmissionSource: 'automation',
      })
    ).toBe(true);
    expect(
      isInteractiveLegacyCredential({
        runtimeAdmissionSource: 'automation',
        tokenSource: 'kilo-chat',
      })
    ).toBe(false);
    expect(
      isInteractiveLegacyCredential({
        runtimeAdmissionSource: 'user',
        tokenSource: 'cloud-agent',
      })
    ).toBe(true);
    expect(isInteractiveLegacyCredential({ tokenSource: 'webhook-trigger' })).toBe(false);
    expect(isInteractiveLegacyCredential({})).toBe(true);
  });
});

describe('loopback dynamic client registration contract', () => {
  it('distinguishes UUIDv4 dynamic client IDs from preregistered and external URLs', () => {
    expect(UTS_REGISTRATION_PATH).toBe('/register');
    const valid = `${UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX}12345678-1234-4123-8123-123456789abc`;
    expect(isDynamicThirdPartyClientId(valid)).toBe(true);
    expect(isPreregisteredThirdPartyClientId(valid)).toBe(false);

    for (const invalid of [
      ...UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS,
      `${UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX}12345678-1234-4123-8123-123456789ABC`,
      `${UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX}12345678-1234-1123-8123-123456789abc`,
      `${UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX}not-a-uuid`,
      `${valid}/extra`,
      `${valid}?x=1`,
      'https://client.example.com/oauth/dcr/12345678-1234-4123-8123-123456789abc',
    ]) {
      expect(isDynamicThirdPartyClientId(invalid)).toBe(false);
    }

    const parsed = AuthorizationServerMetadataSchema.parse({
      issuer: 'https://uts.kiloapps.io',
      jwks_uri: 'https://uts-feed.kiloapps.io/.well-known/jwks.json',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      registration_endpoint: 'https://uts.kiloapps.io/register',
    });
    expect(parsed.registration_endpoint).toBe('https://uts.kiloapps.io/register');
  });
});

describe('personal runtime control admission contract', () => {
  const valid = {
    clientId: KILO_WEB_CLIENT_ID,
    org: null,
    actor: null,
    hasOrganizationHeader: false,
    expectedCloudSession: 'session-1',
    claims: {
      req: undefined,
      bot_user: undefined,
      cloud_session: 'session-1',
      exp: 1_700_000_000 + PERSONAL_RUNTIME_CONTROL_LIFETIME_SECONDS,
      iat: 1_700_000_000,
      amr: ['passkey'],
    },
  };

  it('admits a valid personal runtime control token', () => {
    expect(isPersonalRuntimeControlAdmitted(valid)).toBe(true);
    expect(isPersonalRuntimeControlAdmitted({ ...valid, expectedCloudSession: undefined })).toBe(
      true
    );
  });

  it('refuses tokens violating any admission rule', () => {
    expect(isPersonalRuntimeControlAdmitted({ ...valid, clientId: 'kilo-cli' })).toBe(false);
    expect(isPersonalRuntimeControlAdmitted({ ...valid, org: 'org-1' })).toBe(false);
    expect(isPersonalRuntimeControlAdmitted({ ...valid, actor: { sub: 'workload' } })).toBe(false);
    expect(isPersonalRuntimeControlAdmitted({ ...valid, hasOrganizationHeader: true })).toBe(false);
    expect(
      isPersonalRuntimeControlAdmitted({
        ...valid,
        claims: { ...valid.claims, cloud_session: undefined },
      })
    ).toBe(false);
    expect(
      isPersonalRuntimeControlAdmitted({
        ...valid,
        claims: { ...valid.claims, cloud_session: '' },
      })
    ).toBe(false);
    expect(
      isPersonalRuntimeControlAdmitted({
        ...valid,
        claims: { ...valid.claims, cloud_session: 'session-2' },
      })
    ).toBe(false);
    expect(
      isPersonalRuntimeControlAdmitted({ ...valid, claims: { ...valid.claims, req: 'r' } })
    ).toBe(false);
    expect(
      isPersonalRuntimeControlAdmitted({ ...valid, claims: { ...valid.claims, bot_user: true } })
    ).toBe(false);
    expect(
      isPersonalRuntimeControlAdmitted({
        ...valid,
        claims: {
          ...valid.claims,
          exp: valid.claims.iat + PERSONAL_RUNTIME_CONTROL_LIFETIME_SECONDS + 1,
        },
      })
    ).toBe(false);
    expect(
      isPersonalRuntimeControlAdmitted({
        ...valid,
        claims: { ...valid.claims, exp: valid.claims.iat },
      })
    ).toBe(false);
    expect(
      isPersonalRuntimeControlAdmitted({
        ...valid,
        claims: { ...valid.claims, amr: ['legacy_session'] },
      })
    ).toBe(false);
  });
});
