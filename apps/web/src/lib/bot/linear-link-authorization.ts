import 'server-only';
import { z } from 'zod';
import type { StateAdapter } from 'chat';
import {
  admitsSsoPolicy,
  browserSsoProof,
  type EffectiveOrganizationSsoPolicy,
  type SsoDomainAuthority,
} from '@kilocode/app-shared/organizations/sso-policy';
import {
  resolveEffectiveOrganizationSsoPolicy,
  resolveSsoAuthorityForDomain,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isGmailDomain } from '@kilocode/web-shared/lib/auth/constants';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import {
  browserSessionPepperBinding,
  isBrowserSessionBindingCurrent,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { unlinkKiloUser } from '@/lib/bot-identity';
import { PLATFORM } from '@/lib/integrations/core/constants';

/**
 * Hard lifetime of a Linear bot link authorization. Unlike the chat identity
 * mapping, this expiry is absolute: reading the record never extends it.
 */
export const LINEAR_LINK_AUTHORIZATION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const LINEAR_LINK_AUTHORIZATION_KEY_PREFIX = 'linear-link-authorization:v1:';
const CHAT_SDK_CACHE_KEY_PREFIX = 'chat-sdk:cache:';
const COMPARE_AND_DELETE_SCRIPT = `
local deleted = 0
for i = 1, #KEYS do
  if redis.call('GET', KEYS[i]) == ARGV[i] then
    deleted = deleted + redis.call('DEL', KEYS[i])
  end
end
return deleted
`;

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

type RawStateClient = {
  get?(key: string): Promise<string | null>;
  mGet?(keys: string[]): Promise<(string | null)[]>;
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  del?(keys: string[]): Promise<unknown>;
};

type StateWithClient = StateAdapter & {
  getClient?: () => RawStateClient | Promise<RawStateClient | undefined>;
};

type RawSnapshot =
  | { mode: 'raw'; client: RawStateClient; raw: string | null }
  | { mode: 'raw-unavailable' }
  | { mode: 'logical' };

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

function rawStateKey(key: string): string {
  return `${CHAT_SDK_CACHE_KEY_PREFIX}${key}`;
}

async function readRawStateValue(client: RawStateClient, key: string): Promise<string | null> {
  const rawKey = rawStateKey(key);
  if (typeof client.get === 'function') return (await client.get(rawKey)) ?? null;
  if (typeof client.mGet === 'function') {
    const [value] = await client.mGet([rawKey]);
    return value ?? null;
  }
  throw new Error('Raw state read is unsupported');
}

async function snapshotStoredValue(state: StateAdapter, key: string): Promise<RawSnapshot> {
  const reader = state as StateWithClient;
  if (typeof reader.getClient !== 'function') return { mode: 'logical' };
  let client: RawStateClient | undefined;
  try {
    client = await reader.getClient();
  } catch {
    return { mode: 'raw-unavailable' };
  }
  if (!client) return { mode: 'logical' };
  if (typeof client.get !== 'function' && typeof client.mGet !== 'function') {
    return { mode: 'raw-unavailable' };
  }
  try {
    return { mode: 'raw', client, raw: await readRawStateValue(client, key) };
  } catch {
    return { mode: 'raw-unavailable' };
  }
}

async function deleteRawStateValueIfUnchanged(
  client: RawStateClient,
  key: string,
  expectedRaw: string
): Promise<boolean> {
  const rawKey = rawStateKey(key);
  if (typeof client.eval === 'function') {
    const deleted = await client.eval(COMPARE_AND_DELETE_SCRIPT, {
      keys: [rawKey],
      arguments: [expectedRaw],
    });
    return (typeof deleted === 'number' ? deleted : Number(deleted) || 0) > 0;
  }
  const del = client.del;
  if (typeof del !== 'function') return false;
  if (typeof client.get !== 'function' && typeof client.mGet !== 'function') return false;
  if ((await readRawStateValue(client, key)) !== expectedRaw) return false;
  await del.call(client, [rawKey]);
  return true;
}

function storedValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left === 'object' && left !== null && typeof right === 'object' && right !== null) {
    try {
      return JSON.stringify(left) === JSON.stringify(right);
    } catch {
      return false;
    }
  }
  return false;
}

async function clearAuthorizationRecord(
  state: StateAdapter,
  key: string,
  rejectedValue: unknown,
  snapshot: RawSnapshot
): Promise<boolean> {
  try {
    if (snapshot.mode === 'raw') {
      if (snapshot.raw === null) {
        if (rejectedValue !== null) return false;
        return (await readRawStateValue(snapshot.client, key)) === null;
      }
      if (rejectedValue === null) return false;
      return await deleteRawStateValueIfUnchanged(snapshot.client, key, snapshot.raw);
    }
    if (snapshot.mode !== 'logical') return false;
    if (rejectedValue === null) return (await state.get<unknown>(key)) === null;
    const current = await state.get<unknown>(key);
    if (!storedValuesEqual(current, rejectedValue)) return false;
    await state.delete(key);
    return true;
  } catch {
    // Clearing a rejected record is best effort; the refusal still stands.
    return false;
  }
}

async function clearStaleLinearLink(
  state: StateAdapter,
  authorizationKey: string,
  organizationId: string,
  providerAccountId: string,
  subject: string,
  rejectedValue: unknown,
  snapshot: RawSnapshot
): Promise<void> {
  const cleared = await clearAuthorizationRecord(state, authorizationKey, rejectedValue, snapshot);
  if (!cleared) return;
  await unlinkKiloUser(
    state,
    { platform: PLATFORM.LINEAR, teamId: organizationId, userId: providerAccountId },
    subject
  );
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
    google_user_email?: string | null;
  };
  now?: number;
};

async function resolveLinearLinkSsoPolicy(
  ownerOrganizationId: string | null | undefined,
  googleUserEmail: string | null | undefined
): Promise<EffectiveOrganizationSsoPolicy | SsoDomainAuthority | null> {
  if (ownerOrganizationId) {
    return await resolveEffectiveOrganizationSsoPolicy(ownerOrganizationId.toLowerCase());
  }
  const domain = googleUserEmail ? getLowerDomainFromEmail(googleUserEmail) : null;
  if (!domain || isGmailDomain(domain)) return null;
  return await resolveSsoAuthorityForDomain(domain);
}

/**
 * Verify a Linear bot link against its recorded authorization: matching
 * platform/adapter/integration/workspace/user bindings, current session and
 * credential pepper bindings, the absolute expiry, and the live SSO policy.
 * Never renews the record.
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
    !organizationId
  ) {
    throw new LinearBotLinkReconnectRequired();
  }
  if (!providerAccountId || !subject) {
    throw new LinearBotLinkAuthorizationUnavailableError();
  }

  const key = linearLinkAuthorizationKey({ integrationId, organizationId, providerAccountId });
  const snapshot = await snapshotStoredValue(state, key);
  let raw: unknown;
  try {
    raw = await state.get<unknown>(key);
  } catch {
    throw new LinearBotLinkAuthorizationUnavailableError();
  }
  const reject = async (): Promise<never> => {
    await clearStaleLinearLink(
      state,
      key,
      organizationId,
      providerAccountId,
      subject,
      raw,
      snapshot
    );
    throw new LinearBotLinkReconnectRequired();
  };
  if (!raw) return await reject();

  const parsed = linearLinkAuthorizationSchema.safeParse(raw);
  if (!parsed.success) return await reject();
  const record = parsed.data;

  if (record.userId !== subject) {
    // The record belongs to another Kilo account; leave it intact for that account.
    throw new LinearBotLinkReconnectRequired();
  }
  if (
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

  let policy: EffectiveOrganizationSsoPolicy | SsoDomainAuthority | null = null;
  try {
    policy = await resolveLinearLinkSsoPolicy(ownerOrganizationId, user.google_user_email);
  } catch {
    throw new LinearBotLinkAuthorizationUnavailableError();
  }
  if (
    policy &&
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

  return record;
}
