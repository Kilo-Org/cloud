import 'server-only';

import { createHmac } from 'node:crypto';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import {
  github_app_installations,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { timingSafeEqual } from '@kilocode/encryption';
import {
  FactoryWorkflowManageRequestSchema,
  UTS_FACTORY_WORKFLOW_INACTIVE_HEADER,
  UTS_FACTORY_WORKFLOW_MANAGE_SCOPE,
  UTS_FACTORY_WORKFLOW_RECOVER_PATH,
  UTS_FACTORY_WORKFLOW_REVOKE_PATH,
  WorkflowGrantResponseSchema,
} from '@kilocode/uts-contracts';
import { db, primaryDatabaseHost } from '@kilocode/web-shared/lib/drizzle';
import { isLoopbackHostname } from '@kilocode/web-shared/lib/loopback-host';
import {
  admitsSsoPolicy,
  browserSsoProof,
  resolveEffectiveOrganizationSsoPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  getUserFromSessionForCredentialIssuance,
  type GetAuthResponse,
} from '@kilocode/web-shared/lib/user/server';
import {
  decodeBrowserSessionCookie,
  existingBrowserSessionSetup,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { activeCanonicalGitHubInstallation } from '@/lib/integrations/db/predicates';
import { liveFactoryRepositories } from '@kilocode/worker-utils/factory-dev-inventory';
import {
  type Approval,
  type ApprovalBinding,
  type ApprovalRepository,
  canonicalUuid,
  deploymentId,
  pinApprovalRepository,
  sameRepository,
} from './approval-state';

export type FactoryApprovalSetup = {
  browser: BrowserSessionSetup;
  deployment: string;
  organizationId: string;
  secret: string;
};

function loopbackHttpService(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return (
      isLoopbackHostname(url.hostname) &&
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export function factoryApprovalSetup(): FactoryApprovalSetup | null {
  if (process.env.NODE_ENV !== 'development' || process.env.VERCEL) return null;
  try {
    if (!isLoopbackHostname(primaryDatabaseHost())) return null;
  } catch {
    return null;
  }
  const deployment = deploymentId.safeParse(process.env.FACTORY_WORKFLOW_DEV_DEPLOYMENT);
  const organizationId = canonicalUuid.safeParse(process.env.FACTORY_WORKFLOW_DEV_ORGANIZATION_ID);
  const secret = process.env.FACTORY_WORKFLOW_DEV_HANDOFF_SECRET;
  if (
    !deployment.success ||
    !organizationId.success ||
    !secret ||
    secret === process.env.FACTORY_IDENTITY_DEV_SECRET ||
    !/^[\w-]{43}$/.test(secret)
  ) {
    return null;
  }
  const decoded = Buffer.from(secret, 'base64url');
  if (decoded.length !== 32 || decoded.toString('base64url') !== secret) return null;
  const browser = existingBrowserSessionSetup();
  if (
    browser?.environment !== 'development' ||
    !loopbackHttpService(browser.appOrigin) ||
    !loopbackHttpService(browser.issuer) ||
    !loopbackHttpService(process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL)
  ) {
    return null;
  }
  return { browser, deployment: deployment.data, organizationId: organizationId.data, secret };
}

export function authenticatedFactoryRequest(setup: FactoryApprovalSetup, headers: Headers) {
  const presented = headers.get('authorization');
  return (
    !headers.has('cookie') &&
    !headers.has('origin') &&
    presented !== null &&
    timingSafeEqual(`Bearer ${setup.secret}`, presented)
  );
}

export async function currentRepository(
  binding: ApprovalBinding,
  previous?: ApprovalRepository | null
) {
  const liveInventory = !!process.env.FACTORY_IDENTITY_DEV_SECRET;
  if (previous?.liveInventory && !liveInventory)
    throw new Error('Inventory verification unavailable');
  const [member] = await db
    .select({
      payer: organizations.name,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organization_memberships.organization_id, organizations.id))
    .innerJoin(kilocode_users, eq(organization_memberships.kilo_user_id, kilocode_users.id))
    .where(
      and(
        eq(organizations.id, binding.organizationId),
        eq(kilocode_users.id, binding.userId),
        inArray(organization_memberships.role, ['owner', 'admin', 'member']),
        isNull(organizations.deleted_at)
      )
    );
  if (!member || isBlockedAccount(member)) return null;

  const installations = await db
    .select({
      associationId: platform_integrations.id,
      installationId: github_app_installations.id,
      externalId: github_app_installations.installation_id,
      account: github_app_installations.account_login,
      access: github_app_installations.repository_access,
      repositories: github_app_installations.repositories,
    })
    .from(platform_integrations)
    .innerJoin(
      github_app_installations,
      eq(platform_integrations.github_installation_id, github_app_installations.id)
    )
    .where(
      and(
        eq(platform_integrations.owned_by_organization_id, binding.organizationId),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.auth_invalid_at),
        isNull(platform_integrations.owned_by_user_id),
        eq(github_app_installations.account_type, 'Organization'),
        organizationWorkflowGitHubConnectionSql(),
        activeCanonicalGitHubInstallation(),
        inArray(github_app_installations.repository_access, ['all', 'selected'])
      )
    );

  const matches: ApprovalRepository[] = [];
  for (const {
    associationId,
    installationId,
    repositories,
    externalId,
    account,
    access,
  } of installations) {
    let available: { id: string | number; full_name: string }[] = repositories ?? [];
    if (liveInventory) {
      const origin = process.env.FACTORY_GITHUB_DEV_ORIGIN;
      if (!origin) throw new Error('Factory inventory not configured');
      available =
        (await liveFactoryRepositories(origin, {
          id: externalId,
          login: account,
          access,
          repositories,
        })) ?? [];
    }
    for (const repo of available) {
      if (
        repo.full_name.toLowerCase() === binding.factory.repository &&
        /^[1-9][0-9]*$/.test(String(repo.id))
      ) {
        matches.push({
          associationId,
          installationId,
          repositoryId: String(repo.id),
          liveInventory: liveInventory ? true : undefined,
        });
      }
    }
  }
  const [repository] = matches;
  return matches.length === 1 && repository ? { repository, payer: member.payer } : null;
}

export type FactoryBrowser = Extract<GetAuthResponse, { authFailedResponse: null }> & {
  webSessionId: string;
};

export function isApprovalBrowser(
  auth: GetAuthResponse,
  approval: Approval
): auth is FactoryBrowser {
  return (
    auth.user?.id === approval.binding.userId &&
    auth.browserSessionFamily === 'uts' &&
    auth.webSessionId !== undefined
  );
}

export async function currentApprovalSso(organizationId: string) {
  const policy = await resolveEffectiveOrganizationSsoPolicy(organizationId);
  switch (policy.status) {
    case 'misconfigured':
      return null;
    case 'not_required':
      return { policy, pin: 'not_required' };
    case 'required':
      return {
        policy,
        pin: JSON.stringify([
          policy.source,
          policy.sourceOrganizationId,
          policy.workosOrganizationId ?? null,
          [...policy.domains].sort(),
        ]),
      };
  }
}

export async function approvalEligibility(auth: FactoryBrowser, key: string, approval: Approval) {
  const sso = await currentApprovalSso(approval.binding.organizationId);
  if (
    !sso ||
    !admitsSsoPolicy(
      sso.policy,
      browserSsoProof({
        kiloSourceOrganizationId: auth.ssoSourceOrganizationId,
        workosOrganizationId: auth.browserSessionSsoOrganization,
      })
    )
  ) {
    return { status: 'sso_required' } as const;
  }
  const current = await currentRepository(approval.binding, approval.repository);
  if (!current || !sameRepository(approval.repository, current.repository))
    return { status: 'ineligible' } as const;
  const verified = await pinApprovalRepository(key, approval, current.repository);
  if (!verified) throw new Error('Approval changed during inventory verification');
  return {
    status: 'eligible',
    payer: current.payer,
    approval: verified,
    ssoPolicyPin: sso.pin,
  } as const;
}

export function approvalBrowserAuth(headers: Headers) {
  return getUserFromSessionForCredentialIssuance({ requestHeaders: headers });
}

export function approvalCsrf(
  setup: FactoryApprovalSetup,
  approval: Approval,
  auth: FactoryBrowser
) {
  return createHmac('sha256', Buffer.from(setup.secret, 'base64url'))
    .update(
      JSON.stringify([
        'factory-workflow-approval-v1',
        setup.browser.appOrigin,
        approval,
        auth.webSessionId,
      ])
    )
    .digest('base64url');
}

export async function browserGrantHandle(
  setup: FactoryApprovalSetup,
  auth: FactoryBrowser,
  cookie: string | null
) {
  const selected = await readBrowserAuthority(cookie, setup.browser.appOrigin.startsWith('https:'));
  if (selected.kind === 'unavailable') throw new Error('Browser authority unavailable');
  if (
    selected.kind !== 'current' ||
    selected.authority.family !== 'uts' ||
    selected.authority.user_id !== auth.user.id
  )
    return null;
  const credential = decodeBrowserSessionCookie(selected.credential);
  if (
    !credential ||
    auth.utsBrowserSession?.handle !== credential.handle ||
    auth.webSessionPepper === undefined ||
    !isBrowserSessionBindingCurrent(credential.binding, auth.webSessionPepper)
  )
    return null;
  return credential.handle;
}

async function manageFactoryGrant(setup: FactoryApprovalSetup, approval: Approval, path: string) {
  const token = await stsCallerToken('development', {
    audience: 'uts',
    scope: UTS_FACTORY_WORKFLOW_MANAGE_SCOPE,
  });
  return fetch(`${setup.browser.issuer}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(
      FactoryWorkflowManageRequestSchema.parse({
        idempotency_key: approval.idempotencyKey,
        user_id: approval.binding.userId,
        org: approval.binding.organizationId,
        factory: approval.binding.factory,
      })
    ),
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  });
}

export async function recoverFactoryGrant(
  setup: FactoryApprovalSetup,
  approval: Approval,
  options?: { requireExplicitRefusal: true }
) {
  const response = await manageFactoryGrant(setup, approval, UTS_FACTORY_WORKFLOW_RECOVER_PATH);
  if (response.status === 200)
    return WorkflowGrantResponseSchema.parse(await response.json()).grant_id;
  void response.body?.cancel().catch(() => undefined);
  if (
    response.status === 404 &&
    (!options?.requireExplicitRefusal ||
      response.headers.get(UTS_FACTORY_WORKFLOW_INACTIVE_HEADER) === 'true')
  )
    return null;
  throw new Error('Factory workflow grant recovery unavailable');
}

export async function revokeFactoryGrant(setup: FactoryApprovalSetup, approval: Approval) {
  const response = await manageFactoryGrant(setup, approval, UTS_FACTORY_WORKFLOW_REVOKE_PATH);
  void response.body?.cancel().catch(() => undefined);
  if (response.status === 204) return true;
  if (response.status === 404) return false;
  throw new Error('Factory workflow grant revocation unavailable');
}
