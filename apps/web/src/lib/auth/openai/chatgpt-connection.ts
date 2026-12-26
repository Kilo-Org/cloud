import 'server-only';

import assert from 'node:assert';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { z } from 'zod';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  OPENAI_ISSUER,
  isOpenAiTokenSharingGrant,
} from '@kilocode/web-shared/lib/auth/openai/config';
import { OPENAI_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import {
  hosted_domain_specials,
  type AuthErrorType,
} from '@kilocode/web-shared/lib/auth/constants';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  ORGANIZATION_MANAGE_ROLES,
  ORGANIZATION_PARENT_ACCESS_ROLES,
} from '@kilocode/app-shared/organizations';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { effectiveMembershipRole } from '@kilocode/web-shared/routers/organizations/utils';
import {
  markOpenAiChatGptNotEligible,
  OpenAiChatGptAuthorizationError,
  openAiChatGptPersonalOwner,
  openAiChatGptSharedServicesOwner,
  saveOpenAiChatGptConnection,
  type OpenAiChatGptOwner,
  type OpenAiChatGptSealingKey,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import {
  OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE,
  probeOpenAiChatGptEligibility,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { runAfterResponse } from '@/lib/after-response';
import type { CreateOrUpdateUserArgs } from '@/lib/user';
import { openAiChatGptByokPath, openAiChatGptConnectErrorUrl } from './connect';

const warnInSentry = sentryLogger('user.server', 'warning');

const openAiProfileSchema = z.object({
  sub: z.string().trim().min(1),
  email: z.string().email(),
  name: z.string().nullish(),
  picture: z.string().nullish(),
});

export type OpenAiTokenGrant = {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  scope?: string;
  token_type?: string;
  providerAccountId?: string;
};

export type OpenAiVerifiedProfile = {
  sub?: unknown;
  email?: unknown;
  name?: unknown;
  picture?: unknown;
  email_verified?: unknown;
};

/**
 * Maps the verified OpenAI ID-token claims to a normalized profile. `sub` is the
 * stable external identity: it is the only claim used to bind the account, so
 * a missing or empty subject is rejected rather than coerced.
 */
export type ParsedOpenAiProfile = {
  id: string;
  email: string;
  name: string;
  image: string | null;
};

export function parseOpenAiProfile(profile: unknown): ParsedOpenAiProfile {
  const parsedProfile = openAiProfileSchema.parse(profile);
  return {
    id: parsedProfile.sub,
    email: parsedProfile.email,
    name: parsedProfile.name?.trim() || parsedProfile.email.split('@')[0],
    image: parsedProfile.picture ?? null,
  };
}

export type OpenAiChatGptConnectScope = 'shared_services' | undefined;

/**
 * The organization roles an organization-scoped ChatGPT connect requires.
 * Shared-services connects are organization settings that only owners and
 * admins may change; a member-scoped connect needs only membership.
 */
export function openAiChatGptConnectRequiredRoles(
  scope: OpenAiChatGptConnectScope
): readonly OrganizationRole[] | undefined {
  return scope === 'shared_services' ? ORGANIZATION_MANAGE_ROLES : undefined;
}

/**
 * The server-derived owner for a ChatGPT connect. Callers supply only the
 * signed linking session's organization and scope, never provider claims.
 */
export function openAiChatGptConnectOwner(params: {
  kiloUserId: string;
  organizationId?: string | null;
  chatGptScope?: OpenAiChatGptConnectScope;
}): OpenAiChatGptOwner {
  if (params.organizationId && params.chatGptScope === 'shared_services') {
    return openAiChatGptSharedServicesOwner(params.organizationId);
  }
  if (params.organizationId) {
    return { kiloUserId: params.kiloUserId, organizationId: params.organizationId };
  }
  return openAiChatGptPersonalOwner(params.kiloUserId);
}

export function buildOpenAiAccountInfo(parsed: ParsedOpenAiProfile): CreateOrUpdateUserArgs {
  assert(parsed.email, 'User email is required for OpenAI auth');
  if (typeof parsed.id !== 'string' || parsed.id.trim() === '') {
    throw new Error('OpenAI auth profile is missing the subject');
  }

  return {
    google_user_email: parsed.email,
    google_user_name: parsed.name || parsed.email.split('@')[0],
    google_user_image_url: parsed.image || '',
    hosted_domain: hosted_domain_specials.openai,
    provider: 'openai',
    // Issuer-qualified subject: a `sub` from any other issuer or client can
    // never collide with an OpenAI account.
    provider_account_id: `${OPENAI_ISSUER}#${parsed.id}`,
    display_name: null,
  };
}

/**
 * Re-verifies the connector's live effective membership inside the credential
 * write transaction. Locking the organization and the connector's membership
 * rows `FOR SHARE` serializes against a concurrent demotion or removal: that
 * transaction's row update waits for the write to commit, or commits first
 * and this recheck reads the revoked role. Inherited parent-organization
 * roles count exactly as the link-start helper reads them; the Kilo
 * platform-admin flag never stands in for the role, because the connection
 * is an organization credential.
 *
 * Lock order matches account erasure — the user row first, then the
 * membership rows — so this transaction and an erasure cannot deadlock.
 * The target and parent organizations lock between the two, in sorted id
 * order, so concurrent connects against the same pair take them in one order.
 */
export async function assertOpenAiOrganizationConnectAuthorized(
  tx: DrizzleTransaction,
  userId: string,
  organizationId: string,
  requiredRoles: readonly OrganizationRole[] | undefined,
  providerAccountId?: string,
  options: { userAlreadyLocked?: boolean } = {}
): Promise<boolean> {
  if (!options.userAlreadyLocked) {
    const [user] = await tx
      .select({
        id: kilocode_users.id,
        blocked_reason: kilocode_users.blocked_reason,
        blocked_at: kilocode_users.blocked_at,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId))
      .for('share')
      .limit(1);
    if (!user || isBlockedAccount(user)) return false;
  }

  const orgRows = await tx
    .select({
      id: organizations.id,
      deletedAt: organizations.deleted_at,
      parentId: organizations.parent_organization_id,
    })
    .from(organizations)
    .where(
      or(
        eq(organizations.id, organizationId),
        sql`${organizations.id} = (select parent_organization_id from organizations where id = ${organizationId})`
      )
    )
    .orderBy(organizations.id)
    .for('share');
  const targetRow = orgRows.find(row => row.id === organizationId);
  if (!targetRow || targetRow.deletedAt !== null) return false;
  const parentId = targetRow.parentId;
  const parentRow = parentId ? orgRows.find(row => row.id === parentId) : undefined;
  // The target's parent was changed between building the query snapshot and
  // locking the rows, so the parent row we locked is no longer the live parent.
  if (parentId && !parentRow) return false;
  const liveParentId = parentRow && parentRow.deletedAt === null ? parentId : null;
  const membershipOrganizationIds = liveParentId
    ? [organizationId, liveParentId]
    : [organizationId];

  const membershipRows = await tx
    .select({
      id: organization_memberships.id,
      organizationId: organization_memberships.organization_id,
      role: organization_memberships.role,
    })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.kilo_user_id, userId),
        inArray(organization_memberships.organization_id, membershipOrganizationIds)
      )
    )
    .orderBy(organization_memberships.id)
    .for('share');

  if (providerAccountId) {
    const [foreignOwner] = await tx
      .select({ kiloUserId: user_auth_provider.kilo_user_id })
      .from(user_auth_provider)
      .where(
        and(
          eq(user_auth_provider.provider, 'openai'),
          eq(user_auth_provider.provider_account_id, providerAccountId)
        )
      )
      .limit(1);
    if (foreignOwner && foreignOwner.kiloUserId !== userId) return false;
  }

  const effectiveRows = membershipRows.filter(
    row =>
      row.organizationId === organizationId ||
      (liveParentId !== null &&
        row.organizationId === liveParentId &&
        (ORGANIZATION_PARENT_ACCESS_ROLES as readonly string[]).includes(row.role))
  );
  if (effectiveMembershipRole(effectiveRows, requiredRoles) === null) return false;
  return true;
}

/**
 * Stores a delegated grant only. An identity-only or refused grant must not
 * overwrite a working connection.
 */
export async function saveOpenAiChatGptConnectionInCallback(
  userId: string,
  account: OpenAiTokenGrant,
  profile: OpenAiVerifiedProfile | undefined,
  scopedOwner?: OpenAiChatGptOwner,
  options: {
    providerAccountId?: string;
    executor?: DrizzleTransaction;
    sealingKey?: OpenAiChatGptSealingKey;
    skipAssertAuthorized?: boolean;
  } = {}
): Promise<{ owner: OpenAiChatGptOwner; accessToken: string; credentialKeyId: string } | null> {
  const accessToken = account.access_token;
  const subject = profile?.sub;
  if (!accessToken || typeof subject !== 'string' || subject.trim() === '') return null;
  if (!isOpenAiTokenSharingGrant(account)) return null;

  const email = profile?.email;
  const owner: OpenAiChatGptOwner = scopedOwner ?? openAiChatGptPersonalOwner(userId);
  const organizationId = owner.organizationId;
  const requiredRoles = openAiChatGptConnectRequiredRoles(owner.scope);
  const { credentialKeyId } = await saveOpenAiChatGptConnection(
    owner,
    {
      access_token: accessToken,
      ...(account.refresh_token ? { refresh_token: account.refresh_token } : {}),
      expires_at: account.expires_at ?? Math.floor(Date.now() / 1000) + 3600,
      ...(account.scope ? { scope: account.scope } : {}),
      ...(account.token_type ? { token_type: account.token_type } : {}),
      issuer: OPENAI_ISSUER,
      client_id: OPENAI_CLIENT_ID,
      subject,
      ...(typeof email === 'string' && email ? { email } : {}),
      connected_at: new Date().toISOString(),
      status: 'connected',
    },
    userId,
    organizationId || options.executor || options.sealingKey
      ? {
          ...(options.executor ? { executor: options.executor } : {}),
          ...(options.sealingKey ? { sealingKey: options.sealingKey } : {}),
          ...(organizationId && !options.skipAssertAuthorized
            ? {
                assertAuthorized: (tx: DrizzleTransaction) =>
                  assertOpenAiOrganizationConnectAuthorized(
                    tx,
                    userId,
                    organizationId,
                    requiredRoles,
                    options.providerAccountId ?? account.providerAccountId
                  ),
              }
            : {}),
        }
      : undefined
  );
  return { owner, accessToken, credentialKeyId };
}

export async function probeAndMarkOpenAiChatGptEligibility(saved: {
  owner: OpenAiChatGptOwner;
  accessToken: string;
  credentialKeyId: string;
}): Promise<void> {
  await runAfterResponse(async () => {
    try {
      if (!(await probeOpenAiChatGptEligibility(saved.accessToken))) {
        await markOpenAiChatGptNotEligible(saved.owner, {
          accessToken: saved.accessToken,
          credentialKeyId: saved.credentialKeyId,
          message: OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE,
        });
      }
    } catch (error) {
      captureException(error, {
        tags: { operation: 'openai_chatgpt_eligibility_probe' },
      });
    }
  });
}

export async function persistOpenAiChatGptConnection(
  userId: string,
  account: OpenAiTokenGrant,
  profile: OpenAiVerifiedProfile | undefined,
  scopedOwner?: OpenAiChatGptOwner,
  providerAccountId?: string
): Promise<void> {
  try {
    const saved = await saveOpenAiChatGptConnectionInCallback(
      userId,
      account,
      profile,
      scopedOwner,
      { providerAccountId }
    );
    if (!saved) return;
    await probeAndMarkOpenAiChatGptEligibility(saved);
  } catch (error) {
    if (error instanceof OpenAiChatGptAuthorizationError) throw error;
    if (scopedOwner !== undefined) {
      warnInSentry('Scoped ChatGPT connection could not be persisted');
      return;
    }
    captureException(error, {
      tags: { operation: 'openai_chatgpt_connection_persist' },
    });
  }
}

/**
 * Where a refused organization authorization returns: the organization's BYOK
 * page. The shared-services card reads its own error parameter; unscoped
 * callers keep the legacy personal parameter.
 */
export function openAiChatGptConnectFailureUrl(
  organizationId: string,
  error: AuthErrorType,
  chatGptScope?: OpenAiChatGptConnectScope
): string {
  return openAiChatGptConnectErrorUrl(
    openAiChatGptByokPath(organizationId),
    error,
    chatGptScope === 'shared_services' ? 'shared_services' : 'personal'
  );
}
