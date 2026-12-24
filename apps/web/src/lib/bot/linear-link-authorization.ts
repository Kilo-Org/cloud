import 'server-only';
import { z } from 'zod';
import type { StateAdapter } from 'chat';
import { admitsSsoPolicy, browserSsoProof } from '@kilocode/app-shared/organizations/sso-policy';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  browserSessionPepperBinding,
  isBrowserSessionBindingCurrent,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { PLATFORM } from '@/lib/integrations/core/constants';

/**
 * Hard lifetime of a Linear bot link authorization. Unlike the chat identity
 * mapping, this expiry is absolute: reading the record never extends it.
 */
export const LINEAR_LINK_AUTHORIZATION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const LINEAR_LINK_AUTHORIZATION_KEY_PREFIX = 'linear-link-authorization:v1:';

const browserSsoSchema = z.object({
  ssoOrganizationId: z.string().min(1).optional(),
  workosOrganizationId: z.string().min(1).optional(),
});

const linearLinkAuthorizationSchema = z.object({
  userId: z.string().min(1),
  integrationId: z.string().min(1),
  organizationId: z.string().min(1),
  browserSessionPepperBinding: z.string().min(1),
  apiTokenPepperBinding: z.string().min(1),
  browserSso: browserSsoSchema,
  expiresAt: z.number().finite(),
});

export type LinearBotLinkAuthorization = z.infer<typeof linearLinkAuthorizationSchema>;

export type LinearBotLinkAuthorizationKeyInput = {
  integrationId: string;
  organizationId: string;
  providerAccountId: string;
};

export function linearLinkAuthorizationKey(input: LinearBotLinkAuthorizationKeyInput): string {
  return (
    `${LINEAR_LINK_AUTHORIZATION_KEY_PREFIX}${input.integrationId}` +
    `:${input.organizationId}:${input.providerAccountId}`
  );
}

/** The stored link is missing, malformed, expired, revoked, or no longer SSO-compliant. */
export class LinearBotLinkReconnectRequired extends Error {
  constructor() {
    super('Reconnect your Kilo account for this integration, then mention Kilo again.');
    this.name = 'LinearBotLinkReconnectRequired';
  }
}

/** The authorization store or live SSO policy could not be read. Fail closed. */
export class LinearBotLinkAuthorizationUnavailableError extends Error {
  constructor() {
    super('Linear bot authorization is unavailable. Please try again.');
    this.name = 'LinearBotLinkAuthorizationUnavailableError';
  }
}

export type LinearBotLinkIdentity = {
  platform: string;
  teamId: string;
  userId: string;
};

async function clearAuthorizationRecord(state: StateAdapter, key: string): Promise<void> {
  try {
    await state.delete(key);
  } catch {
    // Clearing a rejected record is best effort; the refusal still stands.
  }
}

async function clearStaleLinearLink(
  state: StateAdapter,
  key: string,
  organizationId: string,
  providerAccountId: string
): Promise<void> {
  await clearAuthorizationRecord(state, key);
  try {
    await state.delete(botIdentityRedisKey(PLATFORM.LINEAR, organizationId, providerAccountId));
  } catch {
    // Clearing the stale identity mapping is best effort; the refusal still stands.
  }
}

export async function recordLinearBotLinkAuthorization(params: {
  state: StateAdapter;
  identity: LinearBotLinkIdentity;
  integrationId: string;
  organizationId: string;
  userId: string;
  webSessionPepper: string | null;
  apiTokenPepper: string | null;
  browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string };
  now?: number;
}): Promise<LinearBotLinkAuthorization> {
  const { identity } = params;
  if (
    identity.platform !== PLATFORM.LINEAR ||
    identity.teamId !== params.organizationId ||
    !identity.userId ||
    !params.integrationId ||
    !params.organizationId ||
    !params.userId
  ) {
    throw new Error('Cannot record Linear bot link authorization for mismatched bindings');
  }

  const now = params.now ?? Date.now();
  const record: LinearBotLinkAuthorization = {
    userId: params.userId,
    integrationId: params.integrationId,
    organizationId: params.organizationId,
    browserSessionPepperBinding: browserSessionPepperBinding(params.webSessionPepper),
    apiTokenPepperBinding: browserSessionPepperBinding(params.apiTokenPepper),
    browserSso: {
      ...(params.browserSso?.ssoOrganizationId
        ? { ssoOrganizationId: params.browserSso.ssoOrganizationId }
        : {}),
      ...(params.browserSso?.workosOrganizationId
        ? { workosOrganizationId: params.browserSso.workosOrganizationId }
        : {}),
    },
    expiresAt: now + LINEAR_LINK_AUTHORIZATION_TTL_MS,
  };
  const key = linearLinkAuthorizationKey({
    integrationId: params.integrationId,
    organizationId: params.organizationId,
    providerAccountId: identity.userId,
  });
  await params.state.set(key, record, LINEAR_LINK_AUTHORIZATION_TTL_MS);
  return record;
}

export type AssertLinearBotLinkAuthorizedInput = {
  state: StateAdapter;
  platform: string;
  adapter: string;
  integrationId: string;
  /** The Linear workspace id (`platform_installation_id`). */
  organizationId: string;
  /** The Kilo organization that owns the integration, when organization-owned. */
  ownerOrganizationId?: string | null;
  providerAccountId: string | undefined;
  subject: string;
  user: {
    web_session_pepper?: string | null;
    api_token_pepper?: string | null;
  };
  now?: number;
};

/**
 * Verify a Linear bot link against its recorded authorization: matching
 * platform/adapter/integration/workspace/user bindings, current session and
 * credential pepper bindings, the absolute expiry, and the owner
 * organization's live SSO policy. Never renews the record.
 */
export async function assertLinearBotLinkAuthorized(
  input: AssertLinearBotLinkAuthorizedInput
): Promise<LinearBotLinkAuthorization> {
  const {
    state,
    platform,
    adapter,
    integrationId,
    organizationId,
    ownerOrganizationId,
    providerAccountId,
    subject,
    user,
  } = input;

  if (
    platform !== PLATFORM.LINEAR ||
    adapter !== PLATFORM.LINEAR ||
    !integrationId ||
    !organizationId ||
    !providerAccountId ||
    !subject
  ) {
    if (integrationId && organizationId && providerAccountId) {
      await clearStaleLinearLink(
        state,
        linearLinkAuthorizationKey({ integrationId, organizationId, providerAccountId }),
        organizationId,
        providerAccountId
      );
    }
    throw new LinearBotLinkReconnectRequired();
  }

  const key = linearLinkAuthorizationKey({ integrationId, organizationId, providerAccountId });
  const reject = async (): Promise<never> => {
    await clearStaleLinearLink(state, key, organizationId, providerAccountId);
    throw new LinearBotLinkReconnectRequired();
  };

  let raw: unknown;
  try {
    raw = await state.get<unknown>(key);
  } catch {
    throw new LinearBotLinkAuthorizationUnavailableError();
  }
  if (!raw) return await reject();

  const parsed = linearLinkAuthorizationSchema.safeParse(raw);
  if (!parsed.success) return await reject();
  const record = parsed.data;

  if (
    record.userId !== subject ||
    record.integrationId !== integrationId ||
    record.organizationId !== organizationId ||
    !isBrowserSessionBindingCurrent(
      record.browserSessionPepperBinding,
      user.web_session_pepper ?? null
    ) ||
    !isBrowserSessionBindingCurrent(record.apiTokenPepperBinding, user.api_token_pepper ?? null)
  ) {
    return await reject();
  }

  const now = input.now ?? Date.now();
  if (!(record.expiresAt > now)) return await reject();

  if (ownerOrganizationId) {
    let policy: Awaited<ReturnType<typeof resolveEffectiveOrganizationSsoPolicy>>;
    try {
      policy = await resolveEffectiveOrganizationSsoPolicy(ownerOrganizationId.toLowerCase());
    } catch {
      throw new LinearBotLinkAuthorizationUnavailableError();
    }
    if (
      !admitsSsoPolicy(
        policy,
        browserSsoProof({
          kiloSourceOrganizationId: record.browserSso.ssoOrganizationId,
          workosOrganizationId: record.browserSso.workosOrganizationId,
        })
      )
    ) {
      return await reject();
    }
  }

  return record;
}
