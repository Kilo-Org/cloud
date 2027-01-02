import {
  AUTO_ROUTING_UTS_SCOPES,
  BFF_ATTRIBUTION_RESOURCE_SCOPES,
  BFF_ORG_RESOURCE_SCOPES,
  BFF_PERSONAL_RESOURCE_SCOPES,
  BITBUCKET_CODE_REVIEW_SCOPES,
  BROWSER_SESSION_COALESCABLE_SCOPES,
  BROWSER_SESSION_MINT_SCOPES,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_API_WATCH_CATALOG_SCOPE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_GATEWAY_PROFILE_READ_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  OrgRoleSchema,
  PAGES_DEV_TOOLS_USE_SCOPE,
  PAGES_TOOLS_USE_SCOPE,
  SANDBOX_V1_SCOPES,
  KILO_WEB_CALLBACK_PATH,
  UTS_ACCOUNT_AUDIENCE,
  UTS_BOT_KEYS_MANAGE_SCOPE,
  UTS_BROWSER_SESSION_READ_SCOPE,
  UTS_CREDENTIAL_SCOPES,
  UTS_ENDPOINTS,
  UTS_FIRST_PARTY_CLIENTS,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_KEYS_STAFF_LIST,
  STS_SECRET_CRUD_APPROVE_SCOPE,
  UTS_OPENID_EMAIL_SCOPE,
  UTS_OPENID_SCOPE,
  UTS_ORG_ROLES,
  UTS_PATS_MANAGE_SCOPE,
  UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS,
  UTS_RECOVERY_CLEAR_SCOPE,
  UTS_SCOPE_REGISTRY,
  UTS_SECURITY_READ_SCOPE,
  type UtsFirstPartyClient,
  type UtsScopeEntry,
  audienceOfResource,
  firstPartyClient,
  protectedResourceMetadataFor,
  utsScopeEntry,
  workflowScopeEligible,
} from '@kilocode/uts-contracts';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { FIRST_PARTY_CLIENTS, identifyClient } from '../../src/oauth/clients';
import { audiencesOfResources, targetMismatch } from '../../src/oauth/params';
import {
  DEVELOPMENT_FIXTURE_SCOPES,
  developmentScopes,
} from '../../src/scopes/development-fixtures';
import {
  accountOnlyRefusal,
  clientScopeRefusal,
  credentialScopeCheck,
  needsPerSessionMint,
  orgScopeRefusal,
} from '../../src/scopes/policy';
import { importClosure } from './import-graph';
import { firstPartyClientProblems, scopeRegistryProblems } from './scope-registry';
import { ORGANIZATION_ROLES } from '@kilocode/app-shared/organizations';
import { staffStepUpPurposeForScope } from '../../src/signin/passkey/step-up-purpose';

/** The scope registry as code (design 5.3), checked against its rules. */

const base: UtsScopeEntry = {
  audience: 'gateway',
  maxLifetimeSeconds: 600,
  allowedClients: ['kilo-cli'],
  subjects: { kind: 'any_user' },
  thirdPartySafe: false,
  stepUp: false,
  patEligible: true,
  privileged: false,
  requiresSession: false,
  requiresOrgClaim: false,
  delegable: false,
  issuance: 'grant',
  delegatesTo: [],
  consentText: null,
};
/** The registry metadata a browser-session-minting scope carries. */
const browserSessionMetadata = (scope: string) => ({
  ...(BROWSER_SESSION_MINT_SCOPES.has(scope) ? { browserSessionMint: true } : {}),
  ...(BROWSER_SESSION_COALESCABLE_SCOPES.has(scope) ? { browserSessionCoalescable: true } : {}),
});
/** One entry for `scope`, its audience taken from the scope unless `overrides` names another. */
const check = (scope: string, overrides: Partial<UtsScopeEntry>) =>
  scopeRegistryProblems({
    [scope]: { ...base, audience: scope.split(':')[0], ...overrides },
  });

describe('the UTS scope registry', () => {
  it('follows every rule', () => {
    expect(scopeRegistryProblems(UTS_SCOPE_REGISTRY)).toEqual([]);
  });

  it('rejects incoherent browser-session mint metadata', () => {
    expect(
      check('gateway:coalescable', {
        allowedClients: ['kilo-web'],
        browserSessionCoalescable: true,
      })
    ).toEqual([
      'gateway:coalescable: is browser-session coalescable but not browser-session mintable',
    ]);
    expect(
      check('gateway:not-grant', {
        allowedClients: ['kilo-web'],
        issuance: 'token_exchange',
        delegable: true,
        browserSessionMint: true,
      })
    ).toContain(
      'gateway:not-grant: is browser-session mintable but not a grant scope allowed for kilo-web'
    );
    expect(check('gateway:no-web', { browserSessionMint: true })).toEqual([
      'gateway:no-web: is browser-session mintable but not a grant scope allowed for kilo-web',
    ]);
  });

  it('uses the same organization roles as the authority contract', () => {
    expect(UTS_ORG_ROLES).toBe(ORGANIZATION_ROLES);
    expect(OrgRoleSchema.options).toEqual([...ORGANIZATION_ROLES]);
  });

  it('requires a staff passkey step-up for secret CRUD and refuses unattended or org-bound grants', () => {
    const entry = utsScopeEntry('sts:secret-crud');
    expect(entry).toMatchObject({
      audience: 'sts',
      allowedClients: ['kilo-web'],
      requiresSession: true,
      accountOnly: true,
      stepUp: true,
      privileged: true,
      subjects: { kind: 'any_user' },
    });
    expect(entry !== null && workflowScopeEligible('sts:secret-crud', entry)).toBe(false);
    expect(needsPerSessionMint(['sts:secret-crud'], utsScopeEntry)).toBe(true);
    expect(accountOnlyRefusal(['sts:secret-crud'], 'org_1', utsScopeEntry)).toBe('sts:secret-crud');
    expect(accountOnlyRefusal(['sts:secret-crud.approve'], 'org_1', utsScopeEntry)).toBe(
      'sts:secret-crud.approve'
    );
  });

  it('maps every handle-gated step-up scope to an exact staff step-up purpose', () => {
    const stepUpScopes = Object.entries(UTS_SCOPE_REGISTRY)
      .filter(([, entry]) => entry.stepUp)
      .map(([scope]) => scope);
    expect(stepUpScopes).toEqual(
      expect.arrayContaining([
        'sts:secret-crud',
        STS_SECRET_CRUD_APPROVE_SCOPE,
        'internal-read-proxy:staff.manage',
        UTS_KEYS_REVOKE_KID_SCOPE,
      ])
    );
    for (const scope of stepUpScopes) {
      if (scope === STS_SECRET_CRUD_APPROVE_SCOPE) {
        expect(staffStepUpPurposeForScope(scope)).toBeNull();
      } else {
        expect(staffStepUpPurposeForScope(scope)).not.toBeNull();
      }
    }
    const purposes = stepUpScopes
      .filter(scope => scope !== STS_SECRET_CRUD_APPROVE_SCOPE)
      .map(scope => staffStepUpPurposeForScope(scope));
    expect(new Set(purposes).size).toBe(purposes.length);
  });

  it('keeps the UTS step-up on the key removal and leaves the recovery clear to the Web action', () => {
    expect(utsScopeEntry(UTS_KEYS_REVOKE_KID_SCOPE)).toMatchObject({
      stepUp: true,
      privileged: true,
      requiresSession: true,
    });
    // The Web repair binds its own target-bound passkey step-up to the account before it mints
    // this scope, so the UTS mint and the route do not ask for a second ceremony.
    expect(utsScopeEntry(UTS_RECOVERY_CLEAR_SCOPE)).toMatchObject({
      stepUp: false,
      privileged: true,
      requiresSession: true,
      subjects: { kind: 'staff', list: UTS_KEYS_STAFF_LIST },
    });
    expect(utsScopeEntry('internal-read-proxy:staff.manage')).toMatchObject({
      audience: 'internal-read-proxy',
      allowedClients: ['kilo-web'],
      maxLifetimeSeconds: 300,
      stepUp: true,
      privileged: true,
      requiresSession: true,
      accountOnly: true,
      patEligible: false,
      thirdPartySafe: false,
      delegable: false,
      subjects: { kind: 'any_user' },
    });
  });

  it('lists the session-bound account API scopes', () => {
    expect(utsScopeEntry(UTS_PATS_MANAGE_SCOPE)).toMatchObject({
      audience: UTS_ACCOUNT_AUDIENCE,
      allowedClients: ['kilo-cli', 'kilo-web'],
      patEligible: false,
      thirdPartySafe: false,
      requiresSession: true,
      requiresOrgClaim: false,
    });
    expect(utsScopeEntry(UTS_BOT_KEYS_MANAGE_SCOPE)).toMatchObject({
      audience: UTS_ACCOUNT_AUDIENCE,
      allowedClients: ['kilo-web'],
      patEligible: false,
      thirdPartySafe: false,
      requiresSession: true,
      requiresOrgClaim: true,
    });
  });

  it('allows only inference, the sandbox capabilities and Exa search on a personal access token', () => {
    expect(
      Object.entries(UTS_SCOPE_REGISTRY)
        .filter(([, entry]) => entry.patEligible)
        .map(([scope]) => scope)
    ).toEqual([
      'kilo-api:exa.search',
      ...Object.values(SANDBOX_V1_SCOPES),
      KILO_GATEWAY_INFERENCE_SCOPE,
    ]);
  });

  it('keeps the sandbox capabilities off org bot keys', () => {
    for (const scope of Object.values(SANDBOX_V1_SCOPES)) {
      expect(utsScopeEntry(scope)).toMatchObject({
        audience: 'cloud-agent-next',
        patEligible: true,
        botKeyEligible: false,
        requiresSession: false,
        requiresOrgClaim: false,
        delegable: false,
        issuance: 'grant',
        delegatesTo: [],
        subjects: { kind: 'any_user' },
      });
      expect(credentialScopeCheck(scope, null, 'pat')).toEqual({ status: 'allowed' });
      expect(credentialScopeCheck(scope, null, 'bot_key')).toEqual({
        status: 'not_bot_key_eligible',
      });
    }
  });

  it('lets the CLI and the web BFF mint personal access tokens, and no other client', () => {
    for (const client of [
      { kind: 'first_party', clientId: 'kilo-cli' },
      { kind: 'confidential_web', clientId: 'kilo-web' },
    ] as const) {
      expect(clientScopeRefusal([UTS_PATS_MANAGE_SCOPE], client, utsScopeEntry)).toBeNull();
    }
    for (const client of [
      { kind: 'first_party', clientId: 'kilo-mobile' },
      { kind: 'third_party', clientId: 'https://client.example.com/oauth/client.json' },
    ] as const) {
      expect(clientScopeRefusal([UTS_PATS_MANAGE_SCOPE], client, utsScopeEntry)).toBe(
        UTS_PATS_MANAGE_SCOPE
      );
    }
  });

  it('lets only the web BFF mint organization bot keys', () => {
    expect(
      clientScopeRefusal(
        [UTS_BOT_KEYS_MANAGE_SCOPE],
        { kind: 'confidential_web', clientId: 'kilo-web' },
        utsScopeEntry
      )
    ).toBeNull();
    for (const client of [
      { kind: 'first_party', clientId: 'kilo-cli' },
      { kind: 'first_party', clientId: 'kilo-mobile' },
      { kind: 'third_party', clientId: 'https://client.example.com/oauth/client.json' },
    ] as const) {
      expect(clientScopeRefusal([UTS_BOT_KEYS_MANAGE_SCOPE], client, utsScopeEntry)).toBe(
        UTS_BOT_KEYS_MANAGE_SCOPE
      );
    }
  });

  it('lists the Kilo API profile scope for CLI, mobile, browser extension and Pi access tokens only', () => {
    const entry = utsScopeEntry(KILO_API_PROFILE_READ_SCOPE);
    expect(entry).toEqual({
      audience: 'kilo-api',
      maxLifetimeSeconds: 600,
      allowedClients: ['kilo-cli', 'kilo-mobile', 'kilo-extension', 'kilo-pi'],
      subjects: { kind: 'any_user' },
      thirdPartySafe: false,
      stepUp: false,
      patEligible: false,
      privileged: false,
      requiresSession: false,
      requiresOrgClaim: false,
      delegable: false,
      issuance: 'grant',
      delegatesTo: [],
      consentText: null,
      sandboxDestination: true,
    });
    expect(scopeRegistryProblems({ [KILO_API_PROFILE_READ_SCOPE]: entry ?? base })).toEqual([]);
    expect(credentialScopeCheck(KILO_API_PROFILE_READ_SCOPE, null)).toEqual({
      status: 'not_pat_eligible',
    });
  });

  it('admits the browser extension to the profile, organization, gateway, preference, search, Cloud Agent and latency scopes', () => {
    expect(
      Object.entries(UTS_SCOPE_REGISTRY)
        .filter(([, entry]) => entry.allowedClients.includes('kilo-extension'))
        .map(([scope]) => scope)
    ).toEqual([
      KILO_API_PROFILE_READ_SCOPE,
      'kilo-api:models.read',
      'kilo-api:model-preferences.read',
      'kilo-api:organizations.read',
      'kilo-api:model-preferences.write',
      'kilo-api:exa.search',
      'kilo-api:cloud-agent.sessions.read',
      'kilo-api:cloud-agent.session-history.hydrate',
      'kilo-api:cloud-agent.org-session-history.hydrate',
      'kilo-api:cloud-agent.sessions.write',
      'kilo-api:cloud-agent.repositories.read',
      'latency-ingest:telemetry.write',
      KILO_GATEWAY_INFERENCE_SCOPE,
      KILO_GATEWAY_PROFILE_READ_SCOPE,
    ]);
    const extension = { kind: 'first_party', clientId: 'kilo-extension' } as const;
    expect(clientScopeRefusal([KILO_GATEWAY_INFERENCE_SCOPE], extension, utsScopeEntry)).toBeNull();
    expect(clientScopeRefusal(['kilo-api:sessions.write'], extension, utsScopeEntry)).toBe(
      'kilo-api:sessions.write'
    );
  });

  it.each(['kilo-cli', 'kilo-mobile', 'kilo-extension'])(
    'keeps direct inference grant issuance for %s',
    clientId => {
      expect(
        clientScopeRefusal(
          [KILO_GATEWAY_INFERENCE_SCOPE],
          { kind: 'first_party', clientId },
          utsScopeEntry
        )
      ).toBeNull();
    }
  );

  it.each([
    ['kilo-api:models.read', ['kilo-extension', 'kilo-mobile']],
    ['kilo-api:model-preferences.write', ['kilo-extension', 'kilo-mobile']],
    ['kilo-api:cloud-agent.sessions.read', ['kilo-extension', 'kilo-mobile', 'kilo-cli']],
    ['kilo-api:cloud-agent.org-session-history.hydrate', ['kilo-mobile', 'kilo-extension']],
    ['kilo-api:cloud-agent.sessions.write', ['kilo-extension', 'kilo-mobile']],
  ] as const)(
    'lists %s for %j with a session, 10 minutes, and no PAT carries it',
    (scope, clients) => {
      expect(utsScopeEntry(scope)).toEqual({
        audience: 'kilo-api',
        maxLifetimeSeconds: 600,
        allowedClients: clients,
        subjects: { kind: 'any_user' },
        thirdPartySafe: false,
        stepUp: false,
        patEligible: false,
        privileged: false,
        requiresSession: true,
        requiresOrgClaim: false,
        delegable: false,
        issuance: 'grant',
        delegatesTo:
          scope === 'kilo-api:cloud-agent.sessions.write' ? [KILO_GATEWAY_INFERENCE_SCOPE] : [],
        consentText: null,
      });
      expect(credentialScopeCheck(scope, null)).toEqual({ status: 'not_pat_eligible' });
    }
  );

  it('admits a PAT to kilo-api:exa.search without a session, and no org bot key', () => {
    expect(utsScopeEntry('kilo-api:exa.search')).toEqual({
      audience: 'kilo-api',
      maxLifetimeSeconds: 600,
      allowedClients: ['kilo-extension', 'kilo-mobile'],
      subjects: { kind: 'any_user' },
      thirdPartySafe: false,
      stepUp: false,
      patEligible: true,
      botKeyEligible: false,
      privileged: false,
      requiresSession: false,
      requiresOrgClaim: false,
      delegable: false,
      issuance: 'grant',
      delegatesTo: [],
      consentText: null,
      accountOnly: true,
    });
    expect(credentialScopeCheck('kilo-api:exa.search', null)).toEqual({ status: 'allowed' });
    expect(credentialScopeCheck('kilo-api:exa.search', 'org-1')).toEqual({
      status: 'org_forbidden',
    });
    expect(credentialScopeCheck('kilo-api:exa.search', null, 'bot_key')).toEqual({
      status: 'not_bot_key_eligible',
    });
  });

  it.each([
    KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
    KILO_API_BENCHMARK_CATALOG_SCOPE,
    KILO_API_WATCH_CATALOG_SCOPE,
    KILO_API_UTS_SCOPES.usageAnalyticsSelfRead,
    KILO_API_UTS_SCOPES.codeReviewsDispatch,
  ])('reserves %s for the organization-bound bot mint', scope => {
    expect(utsScopeEntry(scope)).toMatchObject({
      issuance: 'bot_mint',
      allowedClients: [],
      requiresOrgClaim: true,
      maxLifetimeSeconds: 600,
      requiresSession: false,
      patEligible: false,
      delegable: false,
      subjects: { kind: 'org_member', roles: ['owner', 'member'] },
    });
    expect(
      clientScopeRefusal([scope], { kind: 'first_party', clientId: 'kilo-cli' }, utsScopeEntry)
    ).toBe(scope);
    expect(credentialScopeCheck(scope, null)).toEqual({ status: 'not_pat_eligible' });
  });

  it('allows first-party inference, PATs and CIMD consent for the AI gateway scopes', () => {
    expect(
      Object.entries(UTS_SCOPE_REGISTRY)
        .filter(([, entry]) => entry.audience === 'kilo-gateway' && entry.issuance === 'grant')
        .map(([scope]) => scope)
    ).toEqual([KILO_GATEWAY_INFERENCE_SCOPE, KILO_GATEWAY_PROFILE_READ_SCOPE]);
    expect(
      clientScopeRefusal(
        [KILO_GATEWAY_PROFILE_READ_SCOPE],
        { kind: 'third_party', clientId: 'https://client.example.com/oauth/client.json' },
        utsScopeEntry
      )
    ).toBeNull();
    expect(
      orgScopeRefusal([KILO_GATEWAY_PROFILE_READ_SCOPE], null, null, utsScopeEntry)
    ).toBeNull();
    expect(credentialScopeCheck(KILO_GATEWAY_PROFILE_READ_SCOPE, null)).toEqual({
      status: 'not_pat_eligible',
    });
    for (const clientId of ['kilo-cli', 'kilo-mobile', 'kilo-extension', 'kilo-pi', 'kilo-web']) {
      expect(
        clientScopeRefusal(
          [KILO_GATEWAY_INFERENCE_SCOPE],
          { kind: 'first_party', clientId },
          utsScopeEntry
        )
      ).toBeNull();
    }
    expect(
      clientScopeRefusal(
        [KILO_GATEWAY_INFERENCE_SCOPE],
        { kind: 'third_party', clientId: 'https://client.example.com/oauth/client.json' },
        utsScopeEntry
      )
    ).toBeNull();
    // No organization is needed or added: a personal grant and an org-bound one both mint it, and
    // a PAT or an org bot key may carry it.
    expect(orgScopeRefusal([KILO_GATEWAY_INFERENCE_SCOPE], null, null, utsScopeEntry)).toBeNull();
    expect(credentialScopeCheck(KILO_GATEWAY_INFERENCE_SCOPE, null)).toEqual({ status: 'allowed' });
    expect(credentialScopeCheck(KILO_GATEWAY_INFERENCE_SCOPE, 'org-1')).toEqual({
      status: 'allowed',
    });
  });

  it('lets the web BFF mint every scope the resource-token routes advertise', () => {
    const bff = { kind: 'confidential_web', clientId: 'kilo-web' } as const;
    for (const scope of [
      ...BFF_ORG_RESOURCE_SCOPES,
      ...BFF_ATTRIBUTION_RESOURCE_SCOPES,
      ...BFF_PERSONAL_RESOURCE_SCOPES,
    ]) {
      expect(clientScopeRefusal([scope], bff, utsScopeEntry)).toBeNull();
    }
  });

  it('knows no scope it does not list, including object property names', () => {
    for (const scope of ['gateway:unknown.read', 'toString', '__proto__', 'constructor']) {
      expect(utsScopeEntry(scope)).toBeNull();
    }
  });

  it.each([UTS_SECURITY_READ_SCOPE, UTS_BROWSER_SESSION_READ_SCOPE])(
    'lists %s for the web app only, with a session, 10 minutes, and no PAT carries it',
    scope => {
      expect(utsScopeEntry(scope)).toEqual({
        audience: UTS_ACCOUNT_AUDIENCE,
        maxLifetimeSeconds: 600,
        allowedClients: ['kilo-web'],
        subjects: { kind: 'any_user' },
        thirdPartySafe: false,
        stepUp: false,
        patEligible: false,
        privileged: false,
        requiresSession: true,
        requiresOrgClaim: false,
        delegable: false,
        issuance: 'grant',
        delegatesTo: [],
        consentText: null,
      });
      expect(credentialScopeCheck(scope, null)).toEqual({ status: 'not_pat_eligible' });
      expect(UTS_CREDENTIAL_SCOPES).not.toContain(scope);
    }
  );

  it('names the browser-session bootstrap scope exactly', () => {
    expect(UTS_BROWSER_SESSION_READ_SCOPE).toBe('uts:browser-session.read');
  });

  it.each([
    ['auto-routing:custom-router.decide', ['kilo-cli'], true, 600, false],
    ['auto-routing:custom-router.eval-plan', ['kilo-cli'], true, 600, false],
    ['auto-routing:custom-router.eval-case', ['kilo-cli'], true, 600, false],
    ['auto-routing:custom-router.eval-result', ['kilo-cli'], true, 600, false],
    ['session-ingest:sessions.read', ['kilo-cli', 'kilo-web'], true, 600, false],
    ['session-ingest:sessions.write', ['kilo-cli', 'kilo-web'], true, 600, false],
    ['session-ingest:live.connect', ['kilo-cli', 'kilo-web'], true, 600, false],
    ['session-ingest:live.register', ['kilo-cli'], true, 600, false],
    ['session-ingest:live.command', ['kilo-web'], true, 600, false],
    ['session-ingest:sessions.share', ['kilo-web', 'kilo-cli'], true, 600, false],
    ['session-ingest:sessions.diff', ['kilo-mobile'], true, 600, false],
    ['session-ingest:sessions.rename-notify', ['kilo-web'], true, 600, false],

    ['session-ingest:sessions.delete-personal', ['kilo-web', 'kilo-cli'], true, 600, false],
    ['cloud-agent-next:sessions.read', ['kilo-web', 'kilo-cli'], true, 600, false],

    [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE, ['kilo-mobile'], true, 600, false],
    ['cloud-agent-next:environment-build.read', ['kilo-web'], true, 600, false],
    ['cloud-agent-next:sessions.write', ['kilo-web', 'kilo-cli'], true, 600, false],
    ['cloud-agent-next:sessions.terminal', ['kilo-web'], true, 600, false],
    ['cloud-agent-next:sessions.preview', ['kilo-web'], true, 600, false],
    ['cloud-agent-next:sessions.delete', ['kilo-web', 'kilo-cli'], true, 600, false],
    ['cloud-agent-next:pending-interactions.read', ['kilo-web'], true, 600, false],
    ['cloud-agent-next:message-result.read', ['kilo-web'], true, 600, false],
    ['cloud-agent-next:session-history.hydrate', ['kilo-web'], true, 600, false],
    ['cloud-agent-next:preview-options.read', ['kilo-web'], true, 600, false],
    ['cloud-agent-next:worktrees.delete-sole-session', ['kilo-web'], true, 600, false],
    ['cloud-agent-next:hosted-workspace-sessions.delete-personal', ['kilo-web'], true, 600, false],
    ['user-data-export:exports.dispatch', ['kilo-web'], true, 300, false],
    ['user-data-export:exports.download', ['kilo-web'], true, 300, false],
    ['git-token-service:github-user-authorizations.disconnect', ['kilo-web'], true, 300, false],
    ['git-token-service:github-user-authorizations.read', ['kilo-web'], true, 300, false],
    ['git-token-service:bitbucket.repositories.read', ['kilo-web'], true, 600, true],
    [
      'latency-ingest:telemetry.write',
      ['kilo-mobile', 'kilo-cli', 'kilo-extension', 'kilo-web'],
      true,
      600,
      false,
    ],
  ] as const)(
    'lists %s for %j, session %s, %i seconds, org claim %s, and no PAT carries it',
    (scope, clients, requiresSession, lifetime, orgClaim) => {
      expect(utsScopeEntry(scope)).toEqual({
        audience: scope.split(':')[0],
        maxLifetimeSeconds: lifetime,
        allowedClients: clients,
        subjects: orgClaim ? { kind: 'org_member', roles: 'any' } : { kind: 'any_user' },
        thirdPartySafe: false,
        stepUp: false,
        patEligible: false,
        privileged: false,
        requiresSession,
        requiresOrgClaim: orgClaim,
        ...(scope === 'session-ingest:sessions.diff' ? { forbidsOrgClaim: true } : {}),
        ...(scope === 'session-ingest:live.connect' ||
        scope === 'git-token-service:github-user-authorizations.read'
          ? { accountOnly: true }
          : {}),
        delegable: false,
        issuance: 'grant',
        delegatesTo: [],
        consentText: null,
        ...browserSessionMetadata(scope),
      });
      expect(credentialScopeCheck(scope, null)).toEqual({ status: 'not_pat_eligible' });
    }
  );

  it('refuses organization-bound authorization for the native diff', () => {
    const scope = 'session-ingest:sessions.diff';
    const org = '4a091774-1b6e-49c9-9e13-899dffac2452';
    expect(orgScopeRefusal([scope], org, undefined, utsScopeEntry)).toBe(scope);
    expect(orgScopeRefusal([scope], org, 'owner', utsScopeEntry)).toBe(scope);
    expect(orgScopeRefusal([scope], null, null, utsScopeEntry)).toBeNull();
  });

  it.each(Object.values(BITBUCKET_CODE_REVIEW_SCOPES))(
    'lists %s for the Code Reviewer workflow grant only: org managers, 5 minutes, no session',
    scope => {
      const entry = utsScopeEntry(scope);
      expect(entry).toEqual({
        audience: 'git-token-service',
        maxLifetimeSeconds: 300,
        allowedClients: ['kilo-web'],
        subjects: { kind: 'org_member', roles: ['owner', 'admin', 'billing_manager'] },
        thirdPartySafe: false,
        stepUp: false,
        patEligible: false,
        privileged: false,
        requiresSession: false,
        requiresOrgClaim: true,
        delegable: false,
        issuance: 'grant',
        delegatesTo: [],
        consentText: null,
      });
      expect(entry !== null && workflowScopeEligible(scope, entry)).toBe(true);
      expect(credentialScopeCheck(scope, null)).toEqual({ status: 'not_pat_eligible' });
      expect(orgScopeRefusal([scope], null, null, utsScopeEntry)).toBe(scope);
    }
  );

  it.each([
    ['ai-attribution:identity.read', ['kilo-cli', 'kilo-web'], ['owner', 'member']],
    ['ai-attribution:attributions.write', ['kilo-cli', 'kilo-web'], ['owner', 'member']],
    ['session-sync:grants.exchange', ['kilo-cli', 'kilo-mobile'], null],
    ['session-sync-live:connect', ['kilo-cli', 'kilo-mobile'], null],
    ['notifications:badges.read', ['kilo-mobile'], null],
    ['notifications:badges.write', ['kilo-mobile'], null],
    ['event-service:events.subscribe', ['kilo-web', 'kilo-mobile', 'kilo-cli'], null],
    ['kilo-chat:chat.use', ['kilo-web'], null],
    ['kilo-api:home-widget.use', ['kilo-mobile'], null],
    ['cloud-agent-next:allocation-offers.read', ['kilo-web'], 'any'],
    ['cloud-agent-next:org-message-result.read', ['kilo-web'], 'any'],
    ['cloud-agent-next:org-session-history.hydrate', ['kilo-web'], 'any'],
  ] as const)(
    'lists %s for %j with a session for 10 minutes, org roles %j, no PAT and no delegation',
    (scope, clients, roles) => {
      expect(utsScopeEntry(scope)).toEqual({
        audience: scope.split(':')[0],
        maxLifetimeSeconds: 600,
        allowedClients: clients,
        subjects: roles === null ? { kind: 'any_user' } : { kind: 'org_member', roles },
        thirdPartySafe: false,
        stepUp: false,
        patEligible: false,
        privileged: false,
        requiresSession: true,
        requiresOrgClaim: roles !== null,
        delegable: false,
        issuance: 'grant',
        delegatesTo: [],
        consentText: null,
        ...(scope === 'ai-attribution:identity.read' ? { sandboxDestination: true } : {}),
        ...browserSessionMetadata(scope),
      });
    }
  );

  it.each([
    ['kilo-api:notifications.read', false, false],
    ['kilo-api:organizations.read', false, false],
    ['kilo-api:auto-routing.read', false, false],
    ['kilo-api:organizations.write', true, false],
    ['kilo-api:permission-policy.read', true, true],
    ['kilo-api:auto-routing.write', true, false],
    ['kilo-api:sessions.write', true, false],
    ['kilo-api:shell-security.analyze', true, false],
    ['kilo-api:feedback.write', true, false],
    ['kilo-api:credits.redeem', true, false],
  ] as const)(
    'lists %s with session %s, org members %s, 10 minutes, and no PAT carries it',
    (scope, requiresSession, orgMembers) => {
      expect(utsScopeEntry(scope)).toEqual({
        audience: 'kilo-api',
        maxLifetimeSeconds: 600,
        allowedClients:
          scope === 'kilo-api:organizations.read'
            ? ['kilo-cli', 'kilo-mobile', 'kilo-extension', 'kilo-web']
            : scope === 'kilo-api:organizations.write' ||
                scope === 'kilo-api:auto-routing.read' ||
                scope === 'kilo-api:auto-routing.write'
              ? ['kilo-cli', 'kilo-web', 'kilo-mobile']
              : scope === 'kilo-api:permission-policy.read'
                ? ['kilo-cli']
                : ['kilo-cli', 'kilo-web'],
        subjects: orgMembers ? { kind: 'org_member', roles: 'any' } : { kind: 'any_user' },
        thirdPartySafe: false,
        stepUp: false,
        patEligible: false,
        privileged: false,
        requiresSession,
        requiresOrgClaim: orgMembers,
        delegable: false,
        issuance: 'grant',
        delegatesTo: [],
        consentText: null,
        ...browserSessionMetadata(scope),
      });
      expect(credentialScopeCheck(scope, null)).toEqual({ status: 'not_pat_eligible' });
    }
  );

  it('admits mobile to kilo-api auto-routing but keeps the Worker scopes CLI-only', () => {
    for (const scope of ['kilo-api:auto-routing.read', 'kilo-api:auto-routing.write'] as const) {
      expect(utsScopeEntry(scope)?.allowedClients).toContain('kilo-mobile');
    }
    for (const scope of Object.values(AUTO_ROUTING_UTS_SCOPES)) {
      expect(utsScopeEntry(scope)?.allowedClients).toEqual(['kilo-cli']);
    }
  });

  it('issues delivery management only to a live mobile grant', () => {
    const scope = 'kilo-api:delivery.manage';
    expect(utsScopeEntry(scope)).toMatchObject({
      allowedClients: ['kilo-mobile'],
      requiresSession: true,
      accountOnly: true,
      delegable: false,
    });
    expect(credentialScopeCheck(scope, null)).toEqual({ status: 'not_pat_eligible' });
    expect(accountOnlyRefusal([scope], 'org-synthetic', utsScopeEntry)).toBe(scope);
    expect(accountOnlyRefusal([scope], null, utsScopeEntry)).toBeNull();
  });

  it('issues organization creation only to a live account-level mobile grant', () => {
    const scope = 'kilo-api:organizations.create';
    expect(utsScopeEntry(scope)).toMatchObject({
      allowedClients: ['kilo-mobile'],
      requiresSession: true,
      requiresOrgClaim: false,
      accountOnly: true,
      delegable: false,
    });
    expect(credentialScopeCheck(scope, null)).toEqual({ status: 'not_pat_eligible' });
    expect(accountOnlyRefusal([scope], 'org-synthetic', utsScopeEntry)).toBe(scope);
    expect(accountOnlyRefusal([scope], null, utsScopeEntry)).toBeNull();
    expect(orgScopeRefusal([scope], null, null, utsScopeEntry)).toBeNull();
  });

  it('lists the Kilo MCP catalog scope for third-party clients and the CLI, delegating only the Kilo API MCP read', () => {
    expect(utsScopeEntry(KILO_MCP_CATALOG_READ_SCOPE)).toEqual({
      audience: 'kilo-mcp',
      maxLifetimeSeconds: 600,
      allowedClients: ['third_party', 'kilo-cli'],
      subjects: { kind: 'any_user' },
      thirdPartySafe: true,
      stepUp: false,
      patEligible: false,
      privileged: false,
      requiresSession: false,
      requiresOrgClaim: false,
      delegable: false,
      issuance: 'grant',
      delegatesTo: ['kilo-api:mcp.read'],
      consentText:
        "Read your Kilo tool catalog and Kilo's global preferred models and model provider names through Kilo MCP",
    });
    expect(
      Object.entries(UTS_SCOPE_REGISTRY)
        .filter(([, entry]) => entry.delegatesTo.length > 0)
        .map(([scope, entry]) => [scope, entry.delegatesTo])
    ).toEqual([
      ['kilo-api:cloud-agent.sessions.write', ['kilo-gateway:inference']],
      [KILO_MCP_CATALOG_READ_SCOPE, [KILO_API_MCP_READ_SCOPE]],
      [KILO_MCP_CATALOG_INVOKE_SCOPE, [KILO_API_MCP_CALL_SCOPE]],
      [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE, [KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE]],
    ]);
    expect(utsScopeEntry(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)).toMatchObject({
      allowedClients: ['third_party'],
      requiresOrgClaim: true,
      patEligible: false,
      issuance: 'grant',
    });
    expect(utsScopeEntry(KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE)).toMatchObject({
      allowedClients: ['third_party'],
      maxLifetimeSeconds: 300,
      requiresOrgClaim: true,
      patEligible: false,
      issuance: 'token_exchange',
    });
    expect(credentialScopeCheck(KILO_MCP_CATALOG_READ_SCOPE, null)).toEqual({
      status: 'not_pat_eligible',
    });
  });

  it('requires third-party consent for the only grant that can obtain a call token', () => {
    const app = {
      kind: 'third_party',
      clientId: 'https://client.example.com/oauth/client.json',
    } as const;
    expect(clientScopeRefusal([KILO_MCP_CATALOG_INVOKE_SCOPE], app, utsScopeEntry)).toBeNull();
    expect(utsScopeEntry(KILO_MCP_CATALOG_INVOKE_SCOPE)?.consentText).toBe(
      'Let this app use the full Kilo API through Kilo MCP to read data and take actions. ' +
        'Admin and debug actions are excluded.'
    );
    expect(clientScopeRefusal([KILO_API_MCP_CALL_SCOPE], app, utsScopeEntry)).toBe(
      KILO_API_MCP_CALL_SCOPE
    );
    // The mobile app's own Kilo tools server is the one first-party client
    // that holds the invoke scope under its first-party grant; every other
    // first-party client is refused it.
    for (const { clientId } of UTS_FIRST_PARTY_CLIENTS) {
      expect(
        clientScopeRefusal(
          [KILO_MCP_CATALOG_INVOKE_SCOPE],
          { kind: 'first_party', clientId },
          utsScopeEntry
        )
      ).toBe(clientId === 'kilo-mobile' ? null : KILO_MCP_CATALOG_INVOKE_SCOPE);
    }
    expect(credentialScopeCheck(KILO_MCP_CATALOG_INVOKE_SCOPE, null)).toEqual({
      status: 'not_pat_eligible',
    });
  });

  it('lists the Kilo API MCP read as a 5-minute exchange scope that no grant mints', () => {
    expect(utsScopeEntry(KILO_API_MCP_READ_SCOPE)).toEqual({
      audience: 'kilo-api',
      maxLifetimeSeconds: 300,
      allowedClients: ['third_party', 'kilo-cli'],
      subjects: { kind: 'any_user' },
      thirdPartySafe: true,
      stepUp: false,
      patEligible: false,
      privileged: false,
      requiresSession: false,
      requiresOrgClaim: false,
      delegable: true,
      issuance: 'token_exchange',
      delegatesTo: [],
      consentText: null,
    });
    // `/authorize`, the token endpoint and the device grant all refuse it.
    for (const client of [
      { kind: 'first_party', clientId: 'kilo-cli' },
      { kind: 'third_party', clientId: 'https://client.example.com/oauth/client.json' },
    ] as const) {
      expect(clientScopeRefusal([KILO_API_MCP_READ_SCOPE], client, utsScopeEntry)).toBe(
        KILO_API_MCP_READ_SCOPE
      );
    }
    expect(
      clientScopeRefusal(
        [KILO_MCP_CATALOG_READ_SCOPE],
        { kind: 'third_party', clientId: 'https://client.example.com/oauth/client.json' },
        utsScopeEntry
      )
    ).toBeNull();
  });

  it('lists the pages and pages-dev tool scopes for the web app only, 5 minutes, with a session', () => {
    for (const [scope, audience] of [
      [PAGES_TOOLS_USE_SCOPE, 'pages'],
      [PAGES_DEV_TOOLS_USE_SCOPE, 'pages-dev'],
    ] as const) {
      expect(utsScopeEntry(scope)).toEqual({
        audience,
        maxLifetimeSeconds: 300,
        allowedClients: ['kilo-web'],
        subjects: { kind: 'any_user' },
        thirdPartySafe: false,
        stepUp: false,
        patEligible: false,
        privileged: false,
        requiresSession: true,
        requiresOrgClaim: false,
        delegable: false,
        issuance: 'grant',
        delegatesTo: [],
        consentText: null,
      });
    }
  });

  it('gives a consent line exactly to the scopes a third-party client can ask for', () => {
    const consentable = Object.entries(UTS_SCOPE_REGISTRY)
      .filter(([, entry]) => entry.consentText !== null)
      .map(([scope]) => scope);
    expect(consentable).toEqual([
      UTS_OPENID_SCOPE,
      UTS_OPENID_EMAIL_SCOPE,
      KILO_GATEWAY_INFERENCE_SCOPE,
      KILO_GATEWAY_PROFILE_READ_SCOPE,
      KILO_MCP_CATALOG_READ_SCOPE,
      KILO_MCP_CATALOG_INVOKE_SCOPE,
      KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    ]);
  });

  it('lets only CIMD third-party clients consent to the OIDC scopes, with or without an organization', () => {
    const app = {
      kind: 'third_party',
      clientId: 'https://client.example.com/oauth/client.json',
    } as const;
    for (const scope of [UTS_OPENID_SCOPE, UTS_OPENID_EMAIL_SCOPE]) {
      expect(utsScopeEntry(scope)).toMatchObject({
        audience: UTS_ACCOUNT_AUDIENCE,
        maxLifetimeSeconds: 600,
        allowedClients: ['third_party'],
        requiresSession: false,
        requiresOrgClaim: false,
        issuance: 'grant',
      });
      expect(clientScopeRefusal([scope, KILO_GATEWAY_INFERENCE_SCOPE], app, utsScopeEntry)).toBe(
        null
      );
      for (const { clientId } of UTS_FIRST_PARTY_CLIENTS) {
        expect(clientScopeRefusal([scope], { kind: 'first_party', clientId }, utsScopeEntry)).toBe(
          scope
        );
      }
      for (const clientId of UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS) {
        expect(clientScopeRefusal([scope], { kind: 'third_party', clientId }, utsScopeEntry)).toBe(
          scope
        );
      }
      // An organization-bound grant may name it; the scope itself adds no organization claim.
      expect(orgScopeRefusal([scope], null, null, utsScopeEntry)).toBeNull();
      expect(orgScopeRefusal([scope], crypto.randomUUID(), 'member', utsScopeEntry)).toBeNull();
      expect(accountOnlyRefusal([scope], 'org-synthetic', utsScopeEntry)).toBeNull();
      expect(credentialScopeCheck(scope, null)).toEqual({ status: 'not_pat_eligible' });
    }
  });

  it('refuses at the authorization and token endpoints every org-claim scope without an organization', () => {
    const orgScopes = Object.entries(UTS_SCOPE_REGISTRY)
      .filter(([, entry]) => entry.requiresOrgClaim)
      .map(([scope]) => scope);
    expect(orgScopes).toContain('ai-attribution:identity.read');
    for (const scope of orgScopes) {
      expect(
        orgScopeRefusal(['session-sync:grants.exchange', scope], null, null, utsScopeEntry)
      ).toBe(scope);
      expect(orgScopeRefusal([scope], crypto.randomUUID(), 'owner', utsScopeEntry)).toBeNull();
    }
    expect(orgScopeRefusal(['session-sync:grants.exchange'], null, null, utsScopeEntry)).toBe(null);
    // An unregistered scope is refused, never let through.
    expect(orgScopeRefusal(['gateway:unknown.read'], null, null, utsScopeEntry)).toBe(
      'gateway:unknown.read'
    );
  });

  it('refuses a scope limited to listed roles to every other role and to a missing role', () => {
    const org = crypto.randomUUID();
    const scope = 'ai-attribution:attributions.write';
    const refusal = (role: (typeof UTS_ORG_ROLES)[number] | null) =>
      orgScopeRefusal([scope], org, role, utsScopeEntry);
    expect(refusal('owner')).toBeNull();
    expect(refusal('member')).toBeNull();
    expect(refusal('admin')).toBe(scope);
    expect(refusal('billing_manager')).toBe(scope);
    expect(refusal(null)).toBe(scope);
    // A scope open to every role of the organization passes any role.
    for (const role of UTS_ORG_ROLES) {
      expect(
        orgScopeRefusal(['git-token-service:bitbucket.repositories.read'], org, role, utsScopeEntry)
      ).toBeNull();
    }
  });

  it.each(UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS)(
    '%s is a third-party client that can mint only the two Gateway scopes',
    clientId => {
      expect(identifyClient(clientId)).toEqual({ kind: 'third_party', clientId });
      expect(firstPartyClient(clientId)).toBeNull();
      const client = { kind: 'third_party', clientId } as const;
      for (const scope of Object.keys(UTS_SCOPE_REGISTRY)) {
        const gatewayScope =
          scope === KILO_GATEWAY_INFERENCE_SCOPE || scope === KILO_GATEWAY_PROFILE_READ_SCOPE;
        expect(clientScopeRefusal([scope], client, utsScopeEntry)).toBe(
          gatewayScope ? null : scope
        );
      }
      expect(clientScopeRefusal([KILO_GATEWAY_INFERENCE_SCOPE], client, () => null)).toBe(
        KILO_GATEWAY_INFERENCE_SCOPE
      );
    }
  );

  it('lets each client mint through a grant exactly the scopes that list it, and no exchange scope', () => {
    for (const [scope, entry] of Object.entries(UTS_SCOPE_REGISTRY)) {
      for (const client of UTS_FIRST_PARTY_CLIENTS) {
        const refused = clientScopeRefusal(
          [scope],
          { kind: 'first_party', clientId: client.clientId },
          utsScopeEntry
        );
        expect(refused).toBe(
          entry.allowedClients.includes(client.clientId) && entry.issuance === 'grant'
            ? null
            : scope
        );
      }
      expect(
        clientScopeRefusal(
          [scope],
          { kind: 'third_party', clientId: 'https://client.example.com/metadata.json' },
          utsScopeEntry
        )
      ).toBe(entry.thirdPartySafe && entry.issuance === 'grant' ? null : scope);
    }
    expect(
      clientScopeRefusal(
        ['gateway:unknown.read'],
        { kind: 'first_party', clientId: 'kilo-cli' },
        utsScopeEntry
      )
    ).toBe('gateway:unknown.read');
  });
});

describe('Wave 1 resource and grant closure', () => {
  const workerGrantScopes = {
    'cloud-agent-next': [
      'cloud-agent-next:allocation-offers.read',
      'cloud-agent-next:environment-build.read',
      'cloud-agent-next:hosted-workspace-sessions.delete-personal',
      'cloud-agent-next:message-result.read',
      'cloud-agent-next:org-message-result.read',
      'cloud-agent-next:org-session-history.hydrate',
      'cloud-agent-next:pending-interactions.read',
      'cloud-agent-next:permissions.answer',
      'cloud-agent-next:preview-options.read',
      'cloud-agent-next:questions.answer',
      'cloud-agent-next:questions.reject',
      'cloud-agent-next:queue.cancel',
      'cloud-agent-next:sandboxes.v1.config',
      'cloud-agent-next:sandboxes.v1.read',
      'cloud-agent-next:sandboxes.v1.use',
      'cloud-agent-next:session-history.hydrate',
      'cloud-agent-next:sessions.delete',
      'cloud-agent-next:sessions.interrupt',
      'cloud-agent-next:sessions.preview',
      'cloud-agent-next:sessions.read',
      'cloud-agent-next:sessions.terminal',
      'cloud-agent-next:sessions.write',
      'cloud-agent-next:workspaces.parent.register',
      'cloud-agent-next:worktrees.chat.create',
      'cloud-agent-next:worktrees.delete-sole-session',
    ],
    'event-service': ['event-service:events.subscribe'],
    'kilo-chat': ['kilo-chat:chat.use'],
    'session-ingest': [
      'session-ingest:active-sessions.read',
      'session-ingest:instances.read',
      'session-ingest:live.command',
      'session-ingest:live.connect',
      'session-ingest:live.register',
      'session-ingest:sessions.delete-personal',
      'session-ingest:sessions.diff',
      'session-ingest:sessions.read',
      'session-ingest:sessions.rename-notify',
      'session-ingest:sessions.share',
      'session-ingest:sessions.write',
    ],
    'session-sync': ['session-sync:grants.exchange'],
    'session-sync-live': ['session-sync-live:connect'],
  } as const;

  function grantScopesForAudience(
    registry: Readonly<Record<string, UtsScopeEntry>>,
    audience: string
  ) {
    return Object.entries(registry)
      .filter(([, entry]) => entry.audience === audience && entry.issuance === 'grant')
      .map(([scope]) => scope)
      .sort();
  }

  it.each(Object.entries(workerGrantScopes))(
    'pins every grant scope for %s',
    (audience, scopes) => {
      expect(grantScopesForAudience(UTS_SCOPE_REGISTRY, audience)).toEqual(scopes);
    }
  );

  it('detects a policy-valid grant outside the pinned Worker inventory', () => {
    const allowed = 'session-sync:grants.exchange';
    const unexpected = 'session-sync:grants.inspect';
    const registry = { ...UTS_SCOPE_REGISTRY, [unexpected]: UTS_SCOPE_REGISTRY[allowed] };
    expect(scopeRegistryProblems(registry)).toEqual([]);
    expect(grantScopesForAudience(registry, 'session-sync')).not.toEqual(
      workerGrantScopes['session-sync']
    );
  });

  it.each([
    ['kilo-api', KILO_API_PROFILE_READ_SCOPE, 'kilo-cli', 'https://app.kilo.ai', 3000],
    [
      'kilo-gateway',
      KILO_GATEWAY_INFERENCE_SCOPE,
      'kilo-mobile',
      'https://ai-gateway.kilo.ai',
      3010,
    ],
    [
      'event-service',
      'event-service:events.subscribe',
      'kilo-cli',
      'https://events.kiloapps.io',
      8809,
    ],
    ['kilo-chat', 'kilo-chat:chat.use', 'kilo-web', 'https://chat.kiloapps.io', 8808],
    [
      'session-sync',
      'session-sync:grants.exchange',
      'kilo-mobile',
      'https://session-sync.kiloapps.io',
      8817,
    ],
    [
      'cloud-agent-next',
      'cloud-agent-next:sessions.read',
      'kilo-web',
      'https://cloud-agent-next.kilosessions.ai',
      8794,
    ],
    [
      'session-ingest',
      'session-ingest:sessions.read',
      'kilo-cli',
      'https://ingest.kilosessions.ai',
      8821,
    ],
    [
      'session-ingest',
      'session-ingest:sessions.write',
      'kilo-cli',
      'https://ingest.kilosessions.ai',
      8821,
    ],
    [
      'session-ingest',
      'session-ingest:sessions.share',
      'kilo-web',
      'https://ingest.kilosessions.ai',
      8821,
    ],
    [
      'session-ingest',
      'session-ingest:sessions.diff',
      'kilo-mobile',
      'https://ingest.kilosessions.ai',
      8821,
    ],
    [
      'session-ingest',
      'session-ingest:live.connect',
      'kilo-web',
      'https://ingest.kilosessions.ai',
      8821,
    ],
    [
      'session-ingest',
      'session-ingest:live.register',
      'kilo-cli',
      'https://ingest.kilosessions.ai',
      8821,
    ],
  ] as const)(
    'uses the exact %s resource for %s and %s',
    (audience, scope, clientId, production, port) => {
      const client = {
        kind: clientId === 'kilo-web' ? 'confidential_web' : 'first_party',
        clientId,
      } as const;
      expect(clientScopeRefusal([scope], client, utsScopeEntry)).toBeNull();
      expect(utsScopeEntry(scope)).toMatchObject({
        audience,
        maxLifetimeSeconds: 600,
        delegable: false,
      });

      const development = `http://localhost:${port}`;
      for (const [environment, resource, foreignResource] of [
        ['production', production, development],
        ['development', development, production],
      ] as const) {
        const metadata = protectedResourceMetadataFor(environment, audience, 'Kilo');
        expect(metadata?.resource).toBe(resource);
        expect(metadata?.authorization_servers).toEqual([UTS_ENDPOINTS[environment].issuer]);
        expect(metadata?.scopes_supported).toContain(scope);
        expect(audiencesOfResources([resource], environment)).toEqual([audience]);
        expect(audienceOfResource(foreignResource, environment)).toBeNull();
        expect(audienceOfResource(`${resource}/`, environment)).toBeNull();
        expect(targetMismatch([scope], [audience])).toBe(false);
        expect(targetMismatch([scope], [UTS_ACCOUNT_AUDIENCE])).toBe(true);
      }
    }
  );

  it.each([
    'cloud-agent-next:sessions.prepare',
    'session-ingest:sessions.delete',
    'uts:accounts.import',
    'uts:accounts.read',
    'uts:authority.sync',
  ])('does not register %s as a user grant or long-lived credential', scope => {
    expect(utsScopeEntry(scope)).toBeNull();
    expect(credentialScopeCheck(scope, null)).toEqual({ status: 'unknown_scope' });
    for (const { clientId, kind } of UTS_FIRST_PARTY_CLIENTS) {
      expect(
        clientScopeRefusal(
          [scope],
          { clientId, kind: kind === 'confidential_web' ? kind : 'first_party' },
          utsScopeEntry
        )
      ).toBe(scope);
    }
  });
});

describe('first-party clients', () => {
  it('follow every rule', () => {
    expect(firstPartyClientProblems(UTS_FIRST_PARTY_CLIENTS)).toEqual([]);
  });

  it('mirror every public native client between the Worker and the contracts', () => {
    const worker = [...FIRST_PARTY_CLIENTS.values()];
    const contracts = UTS_FIRST_PARTY_CLIENTS.filter(client => client.kind === 'public_native');
    expect(worker.map(client => client.clientId).sort()).toEqual(
      contracts.map(client => client.clientId).sort()
    );
    for (const client of contracts) {
      expect(worker.find(entry => entry.clientId === client.clientId)).toMatchObject({
        clientClass: client.clientClass,
        redirect: client.redirect,
        deviceGrant: client.deviceGrant,
        attestation: client.attestation,
      });
    }
  });

  it('register kilo-pi for profile read and gateway inference only', () => {
    expect(identifyClient('kilo-pi')).toMatchObject({
      kind: 'first_party',
      client: { clientClass: 'desktop', deviceGrant: true, attestation: 'none' },
    });
    for (const scope of [KILO_API_PROFILE_READ_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE]) {
      expect(utsScopeEntry(scope)?.allowedClients).toContain('kilo-pi');
    }
  });

  it('register the web app as a confidential client with its exact BFF callbacks', () => {
    expect(firstPartyClient('kilo-web')).toEqual({
      kind: 'confidential_web',
      clientId: 'kilo-web',
      name: 'Kilo web app',
      tokenEndpointAuthMethod: 'private_key_jwt',
      redirectUris: {
        production: [`https://app.kilo.ai${KILO_WEB_CALLBACK_PATH}`],
        development: [`http://localhost:3000${KILO_WEB_CALLBACK_PATH}`],
      },
    });
    expect(KILO_WEB_CALLBACK_PATH).toBe('/api/auth/uts/callback');
    expect(firstPartyClient('kilo-cli')).toMatchObject({ kind: 'public_native' });
  });

  it('register the mobile app with its private-use redirect and the attestation it needs', () => {
    expect(firstPartyClient('kilo-mobile')).toEqual({
      kind: 'public_native',
      clientId: 'kilo-mobile',
      name: 'Kilo mobile app',
      clientClass: 'mobile',
      redirect: { kind: 'private_use_scheme', uri: 'com.kilocode.kiloapp:/oauth/callback' },
      deviceGrant: false,
      attestation: 'required',
    });
  });

  it('keep the confidential client off the OAuth endpoints until they check its private-key JWT', () => {
    expect(identifyClient('kilo-web')).toEqual({ kind: 'unknown' });
    expect(identifyClient('kilo-cli')).toMatchObject({ kind: 'first_party' });
  });

  /** A confidential web client whose redirect URIs are the valid ones below, with `uris` replaced. */
  const web = (
    uris: Partial<Record<'production' | 'development', readonly string[]>> = {}
  ): UtsFirstPartyClient => ({
    kind: 'confidential_web',
    clientId: 'kilo-web',
    name: 'Kilo web app',
    tokenEndpointAuthMethod: 'private_key_jwt',
    redirectUris: {
      production: ['https://app.kilo.ai/cb'],
      development: ['http://localhost:3000/cb'],
      ...uris,
    },
  });

  it.each([
    ['plain HTTP in production', { production: ['http://app.kilo.ai/cb'] }],
    ['a loopback origin in production', { production: ['http://localhost:3000/cb'] }],
    ['no path', { production: ['https://app.kilo.ai'] }],
    ['a query', { production: ['https://app.kilo.ai/cb?x=1'] }],
    ['a fragment', { production: ['https://app.kilo.ai/cb#x'] }],
    ['no URI at all', { production: [] }],
  ] as const)('refuse a confidential client redirect with %s', (_name, uris) => {
    expect(firstPartyClientProblems([web()])).toEqual([]);
    expect(firstPartyClientProblems([web(uris)])).toHaveLength(1);
  });

  const native = (overrides: Partial<Extract<UtsFirstPartyClient, { kind: 'public_native' }>>) =>
    ({
      kind: 'public_native',
      clientId: 'kilo-mobile',
      name: 'Kilo mobile app',
      clientClass: 'mobile',
      redirect: { kind: 'private_use_scheme', uri: 'com.kilocode.kiloapp:/oauth/callback' },
      deviceGrant: false,
      attestation: 'required',
      ...overrides,
    }) satisfies UtsFirstPartyClient;

  it.each([
    ['a mobile client on a loopback path', { redirect: { kind: 'loopback', path: '/callback' } }],
    [
      'a scheme that is not a reverse domain',
      { redirect: { kind: 'private_use_scheme', uri: 'kiloapp:/oauth/callback' } },
    ],
    [
      'a private-use URI with two slashes',
      { redirect: { kind: 'private_use_scheme', uri: 'com.kilocode.kiloapp://oauth/callback' } },
    ],
    ['a mobile client without attestation', { attestation: 'none' }],
    [
      'a desktop client on a private-use URI',
      { clientClass: 'desktop', attestation: 'none', clientId: 'kilo-cli' },
    ],
    [
      'a non-extension public client with an HTTPS redirect',
      {
        clientClass: 'desktop',
        attestation: 'none',
        clientId: 'kilo-cli',
        redirect: { kind: 'https' },
      },
    ],
  ] as const)('refuse %s', (_name, overrides) => {
    expect(firstPartyClientProblems([native({})])).toEqual([]);
    expect(firstPartyClientProblems([native(overrides)])).toHaveLength(1);
  });

  it('refuse a client id registered twice', () => {
    expect(firstPartyClientProblems([web(), web()])).toContain('a client id is registered twice');
  });
});

describe('the registry check', () => {
  it.each([
    ['a malformed scope', 'Gateway', {}, 'is not <audience>:<permission>'],
    ['another audience', 'gateway:models.read', { audience: 'mcp' }, 'names another audience'],
    [
      'a lifetime over 10 minutes',
      'gateway:models.read',
      { maxLifetimeSeconds: 601 },
      'max lifetime',
    ],
    ['no client', 'gateway:models.read', { allowedClients: [] }, 'allows no client'],
    [
      'a client twice',
      'gateway:models.read',
      { allowedClients: ['kilo-cli', 'kilo-cli'] },
      'twice',
    ],
    ['an unknown client', 'gateway:models.read', { allowedClients: ['web'] }, 'allows web'],
    [
      'a third-party flag without third_party',
      'gateway:models.read',
      { thirdPartySafe: true, consentText: 'Read your models' },
      'disagree',
    ],
    [
      'a privileged PAT scope',
      'admin:users.read',
      { privileged: true, stepUp: true, maxLifetimeSeconds: 300 },
      'PAT-eligible but privileged',
    ],
    [
      'a staff scope for third parties',
      'sts:dev.read',
      {
        subjects: { kind: 'staff', list: 'sts-person-policy' },
        allowedClients: ['third_party'],
        thirdPartySafe: true,
        patEligible: false,
        consentText: 'Read development data',
      },
      'third-party-safe but',
    ],
    ['a PAT that makes PATs', UTS_PATS_MANAGE_SCOPE, { audience: 'uts' }, 'changes credentials'],
    [
      'a privileged scope without a step-up',
      'admin:users.read',
      { privileged: true, patEligible: false, maxLifetimeSeconds: 300 },
      'without a step-up',
    ],
    [
      'a staff scope outside a live browser session without a step-up',
      'admin:users.read',
      {
        subjects: { kind: 'staff', list: 'kilo-platform-admins' },
        privileged: true,
        patEligible: false,
        maxLifetimeSeconds: 300,
      },
      'without a step-up',
    ],
    [
      'a staff scope under another name behind a live session without a step-up',
      'admin:users.read',
      {
        allowedClients: ['kilo-web'],
        subjects: { kind: 'staff', list: 'kilo-platform-admins' },
        privileged: true,
        patEligible: false,
        requiresSession: true,
        maxLifetimeSeconds: 300,
      },
      'without a step-up',
    ],
    [
      'the credential-recovery clear minted for a non-Web client without a step-up',
      UTS_RECOVERY_CLEAR_SCOPE,
      {
        allowedClients: ['kilo-cli'],
        subjects: { kind: 'staff', list: 'kilo-platform-admins' },
        privileged: true,
        patEligible: false,
        requiresSession: true,
        maxLifetimeSeconds: 300,
      },
      'without a step-up',
    ],
    [
      'a privileged scope over 5 minutes',
      'admin:users.read',
      { privileged: true, stepUp: true, patEligible: false },
      'max lifetime must be 1 to 300',
    ],
    [
      'a session-bound PAT scope',
      'gateway:models.read',
      { requiresSession: true },
      'needs a session but is PAT-eligible',
    ],
    [
      'an org claim without organization-member subjects',
      'gateway:models.read',
      { requiresOrgClaim: true },
      'org claim need and organization-member subjects disagree',
    ],
    [
      'organization-member subjects without the org claim',
      'gateway:models.read',
      { subjects: { kind: 'org_member', roles: 'any' } },
      'org claim need and organization-member subjects disagree',
    ],
    [
      'no organization role',
      'gateway:models.read',
      { subjects: { kind: 'org_member', roles: [] }, requiresOrgClaim: true, patEligible: false },
      'organization roles',
    ],
    [
      'an organization role twice',
      'gateway:models.read',
      {
        subjects: { kind: 'org_member', roles: ['owner', 'owner'] },
        requiresOrgClaim: true,
        patEligible: false,
      },
      'organization roles',
    ],
    [
      'a PAT that carries a role-limited scope',
      'gateway:models.read',
      { subjects: { kind: 'org_member', roles: ['owner'] }, requiresOrgClaim: true },
      'limited to listed roles but',
    ],
    [
      'a role-limited scope for third parties',
      'mcp:tools.read',
      {
        subjects: { kind: 'org_member', roles: ['member'] },
        requiresOrgClaim: true,
        patEligible: false,
        allowedClients: ['third_party'],
        thirdPartySafe: true,
        consentText: 'Read your tools',
      },
      'limited to listed roles but',
    ],
    [
      'a delegable credential scope',
      UTS_PATS_MANAGE_SCOPE,
      { audience: 'uts', patEligible: false, delegable: true },
      'is delegable but',
    ],
    [
      'a delegable privileged scope',
      'admin:users.read',
      {
        privileged: true,
        stepUp: true,
        patEligible: false,
        maxLifetimeSeconds: 300,
        delegable: true,
      },
      'is delegable but',
    ],
    [
      'a scope that delegates to an unregistered scope',
      'kilo-mcp:catalog.read',
      { patEligible: false, delegatesTo: ['kilo-api:unknown.read'] },
      'which is not a registered exchange scope',
    ],
    [
      'a third-party scope without a consent line',
      'mcp:tools.read',
      { patEligible: false, allowedClients: ['third_party'], thirdPartySafe: true },
      'has a consent line exactly when',
    ],
    [
      'a first-party scope with a consent line',
      'gateway:models.read',
      { consentText: 'Read your models' },
      'has a consent line exactly when',
    ],
    [
      'a consent line with markup',
      'mcp:tools.read',
      {
        patEligible: false,
        allowedClients: ['third_party'],
        thirdPartySafe: true,
        consentText: 'Read <b>tools</b>',
      },
      'consent line must be one line of plain text',
    ],
    ['an unregistered client', 'gateway:models.read', { allowedClients: ['kilo-tv'] }, 'kilo-tv'],
  ] as const)('fails %s', (_name, scope, overrides, message) => {
    expect(check(scope, overrides)).toEqual([expect.stringContaining(message)]);
  });

  it('admits the credential-recovery clear behind its live Web session without a mint step-up', () => {
    expect(
      check(UTS_RECOVERY_CLEAR_SCOPE, {
        allowedClients: ['kilo-web'],
        subjects: { kind: 'staff', list: UTS_KEYS_STAFF_LIST },
        privileged: true,
        patEligible: false,
        requiresSession: true,
        maxLifetimeSeconds: 300,
      })
    ).toEqual([]);
  });

  it('fails an exchange scope that is not delegable, or that no scope or two scopes delegate to', () => {
    const exchange = {
      ...base,
      audience: 'kilo-api',
      patEligible: false,
      delegable: true,
      issuance: 'token_exchange',
    } as const;
    const source = {
      ...base,
      audience: 'kilo-mcp',
      patEligible: false,
      delegatesTo: ['kilo-api:mcp.read'],
    };
    expect(
      scopeRegistryProblems({ 'kilo-mcp:catalog.read': source, 'kilo-api:mcp.read': exchange })
    ).toEqual([]);
    expect(
      scopeRegistryProblems({
        'kilo-mcp:catalog.read': source,
        'kilo-api:mcp.read': { ...exchange, delegable: false },
      })
    ).toEqual([expect.stringContaining('is minted by the exchange but')]);
    expect(scopeRegistryProblems({ 'kilo-api:mcp.read': exchange })).toEqual([
      expect.stringContaining('exchange target of other than exactly one scope'),
    ]);
    expect(
      scopeRegistryProblems({
        'kilo-mcp:catalog.read': source,
        'kilo-mcp:tools.read': source,
        'kilo-api:mcp.read': exchange,
      })
    ).toEqual([expect.stringContaining('exchange target of other than exactly one scope')]);
    expect(
      scopeRegistryProblems({
        'kilo-mcp:catalog.read': { ...source, delegable: true },
        'kilo-api:mcp.read': exchange,
      })
    ).toEqual([expect.stringContaining('delegates but is itself delegable')]);
  });
});

describe('the development fixture scopes', () => {
  const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
  const source = (path: string) => join(sourceRoot, path);
  const FIXTURES = source('scopes/development-fixtures.ts');

  it('are named fixture:*, follow the registry rules, and the registry holds none', () => {
    const names = Object.keys(DEVELOPMENT_FIXTURE_SCOPES);
    expect(names.length).toBeGreaterThan(0);
    for (const scope of names) expect(scope).toMatch(/^fixture:[a-z][a-z0-9.-]*$/);
    expect(scopeRegistryProblems(DEVELOPMENT_FIXTURE_SCOPES)).toEqual([]);
    expect(Object.keys(UTS_SCOPE_REGISTRY).filter(scope => scope.startsWith('fixture:'))).toEqual(
      []
    );
    expect(utsScopeEntry('fixture:read')).toBeNull();
    expect(developmentScopes('fixture:read')).toEqual(DEVELOPMENT_FIXTURE_SCOPES['fixture:read']);
    expect(developmentScopes(KILO_API_PROFILE_READ_SCOPE)).toEqual(
      utsScopeEntry(KILO_API_PROFILE_READ_SCOPE)
    );
  });

  it('are reached only from the development entry, never from the deployed entry', () => {
    const deployed = importClosure(source('index.ts'));
    expect(deployed.has(source('http.ts'))).toBe(true);
    expect(deployed.has(source('oauth/routes.ts'))).toBe(true);
    expect(deployed.has(FIXTURES)).toBe(false);
    expect(deployed.has(source('dev.ts'))).toBe(false);
    for (const file of deployed) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/fixture:|development-fixtures/);
    }
    expect(importClosure(source('dev-index.ts')).has(FIXTURES)).toBe(true);
  });
});
