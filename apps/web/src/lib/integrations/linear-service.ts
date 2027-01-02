import 'server-only';
import { captureException, captureMessage } from '@sentry/nextjs';
import { LinearClient } from '@linear/sdk';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { PlatformIntegration } from '@kilocode/db/schema';
import { platform_integrations } from '@kilocode/db/schema';
import { eq, and } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import type { Owner } from '@/lib/integrations/core/types';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import { getPlatformOAuthCallbackUrl } from '@/lib/integrations/oauth/urls';
import { LINEAR_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { getDefaultAllowedModel } from '@/lib/slack-bot/model-allow-list';
import { DEFAULT_BOT_MODEL } from '@/lib/bot/constants';
import { isOrganizationModelUpdateAllowed } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import { getUniqueViolationConstraint } from '@/lib/db-errors';
import { getOwnershipConditions, isOwnedBy } from '@/lib/integrations/core/owner';
import { withInstallationServerLock } from '@/lib/integrations/oauth/workspace-installation-lock';
import { withTimeout } from '@kilocode/worker-utils/timeout';
import type { LinearCleanupContext } from './linear-installation-cleanup';

export type { LinearCleanupContext };
export {
  deleteLinearAdapterInstallation,
  isLinearInstallationCleanupPending,
} from './linear-installation-cleanup';

// OAuth scopes requested when installing Kilo into a Linear workspace.
// `app:mentionable` combined with `actor=app` gives us an app-actor install
// that participates in agent sessions when @-mentioned on an issue.
export const LINEAR_SCOPES = [
  'read',
  'write',
  'comments:create',
  'issues:create',
  'app:mentionable',
];

export const LINEAR_REDIRECT_URI = getPlatformOAuthCallbackUrl(PLATFORM.LINEAR);

const LINEAR_REVOKE_URL = 'https://api.linear.app/oauth/revoke';
const LINEAR_TOKEN_URL = 'https://api.linear.app/oauth/token';
const LINEAR_OAUTH_REQUEST_TIMEOUT_MS = 10_000;

/**
 * How long the retirement's token revocation may take before it fails.
 */
export const LINEAR_RETIRE_REVOKE_TIMEOUT_MS = 2_000;

/**
 * How long all external cleanup in a retirement may run in total: token
 * revocation (capped at `LINEAR_RETIRE_REVOKE_TIMEOUT_MS`), Chat SDK
 * installation removal, and identity cache cleanup. The locked section also
 * runs one workspace lookup at the server statement budget (1s):
 * `1s + 3s = 4s < 5s` installation lock wait, so a slow state store cannot hold
 * the lock past a concurrent connect's lock timeout. Expiry aborts the cleanup
 * context so callbacks stop starting new work.
 */
export const LINEAR_RETIRE_CLEANUP_TIMEOUT_MS = 3_000;
const LINEAR_RETIRE_CLEANUP_TIMEOUT_MESSAGE = 'Linear Chat SDK cleanup exceeded its time budget';

/**
 * Revoke a Linear OAuth access token. This uninstalls the OAuth app from the
 * workspace on Linear's side, so a subsequent reinstall does not show the
 * "already installed" prompt.
 *
 * Returns true on a successful revoke, false otherwise. Errors are not thrown
 * because disconnect on our side should still succeed even if Linear is
 * unreachable or the token is already invalid.
 */
export async function revokeLinearToken(
  token: string,
  tokenTypeHint: 'access_token' | 'refresh_token' = 'access_token',
  options: { timeoutMs?: number } = {}
): Promise<boolean> {
  try {
    const body = new URLSearchParams({
      token,
      token_type_hint: tokenTypeHint,
    });

    const response = await fetch(LINEAR_REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(options.timeoutMs ?? LINEAR_OAUTH_REQUEST_TIMEOUT_MS),
    });

    // 200 = revoked. 400/401 typically mean the token was already revoked or
    // invalid, which is fine for our purposes; treat anything 2xx/4xx as a
    // terminal state and only log on unexpected failures.
    if (response.ok) return true;

    // Don't log the response body — Linear's revoke endpoint can echo back
    // sensitive token-related error detail.
    captureMessage('Failed to revoke Linear token', {
      level: 'warning',
      tags: { source: 'linear_oauth', op: 'revoke_token' },
      extra: { status: response.status, tokenTypeHint },
    });
    return false;
  } catch {
    captureException(new Error('Linear token revocation request failed'), {
      level: 'warning',
      tags: { source: 'linear_oauth', op: 'revoke_token' },
    });
    return false;
  }
}

export class LinearWorkspaceAlreadyConnectedError extends Error {
  constructor(workspaceName: string) {
    super(
      `${workspaceName} is already connected to another Kilo account or organization. Disconnect it there before connecting it here.`
    );
    this.name = 'LinearWorkspaceAlreadyConnectedError';
  }
}

/**
 * Build the Linear OAuth authorize URL.
 *
 * `actor=app` installs Kilo as an app actor in the workspace (required for
 * agent-sessions mode). `state` is the HMAC-signed state from
 * `createOAuthState`.
 */
export function getLinearOAuthUrl(state: string): string {
  if (!LINEAR_CLIENT_ID) {
    throw new Error('LINEAR_CLIENT_ID is not configured');
  }

  const params = new URLSearchParams({
    client_id: LINEAR_CLIENT_ID,
    scope: LINEAR_SCOPES.join(','),
    redirect_uri: LINEAR_REDIRECT_URI,
    response_type: 'code',
    actor: 'app',
    state,
  });

  return `https://linear.app/oauth/authorize?${params.toString()}`;
}

/**
 * Build a Linear OAuth authorize URL for the bot account-link flow.
 *
 * Differs from `getLinearOAuthUrl` (which is for installing the workspace
 * app) in three ways:
 *  - `actor=user` issues a token bound to the human signing in, not the
 *    app actor. We need this so `viewer { id }` returns the clicker's
 *    Linear user id rather than the configured app user.
 *  - `scope=read` is the minimum needed to query `viewer { id }` and
 *    `organization { id }`. We never use this token to write.
 *  - `prompt=consent` forces a fresh consent screen so the workspace's
 *    original installer cannot have their session silently reused when
 *    a different workspace member clicks the link.
 */
export function getLinearUserOAuthUrl(state: string): string {
  if (!LINEAR_CLIENT_ID) {
    throw new Error('LINEAR_CLIENT_ID is not configured');
  }

  const url = new URL('https://linear.app/oauth/authorize');
  url.searchParams.set('client_id', LINEAR_CLIENT_ID);
  url.searchParams.set('scope', 'read');
  url.searchParams.set('redirect_uri', LINEAR_REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('actor', 'user');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', state);
  return url.toString();
}

export type LinearOAuthTokenResponse = {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number | null;
  scope: string | null;
};

/**
 * Exchange a Linear OAuth authorization code at Linear's token endpoint.
 *
 * Two callers share it:
 *  - the bot-link flow, which only needs the token long enough to query the
 *    viewer's identity, after which it is revoked;
 *  - the workspace install callback, which resolves the target workspace from
 *    the token before persisting a Chat SDK installation, so a workspace held
 *    by a different owner never has its installation replaced.
 */
export async function exchangeLinearOAuthCode(code: string): Promise<LinearOAuthTokenResponse> {
  const clientSecret = await readServerSecret('LINEAR_CLIENT_SECRET').catch(() => {
    throw new Error('Linear OAuth credentials unavailable');
  });
  if (!LINEAR_CLIENT_ID || !clientSecret) {
    throw new Error('LINEAR_CLIENT_ID / LINEAR_CLIENT_SECRET are not configured');
  }

  const body = new URLSearchParams({
    code,
    client_id: LINEAR_CLIENT_ID,
    client_secret: clientSecret,
    redirect_uri: LINEAR_REDIRECT_URI,
    grant_type: 'authorization_code',
  });

  const response = await fetch(LINEAR_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(LINEAR_OAUTH_REQUEST_TIMEOUT_MS),
  }).catch(() => {
    throw new Error('Linear token exchange request failed');
  });

  if (!response.ok) {
    throw new Error(`Linear token exchange failed: HTTP ${response.status}`);
  }

  const payload: unknown = await response.json().catch(() => {
    throw new Error('Linear token exchange returned invalid JSON');
  });

  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('access_token' in payload) ||
    typeof payload.access_token !== 'string' ||
    payload.access_token.length === 0
  ) {
    throw new Error('Linear token exchange returned no access_token');
  }
  return {
    accessToken: payload.access_token,
    refreshToken:
      'refresh_token' in payload && typeof payload.refresh_token === 'string'
        ? payload.refresh_token
        : null,
    expiresIn:
      'expires_in' in payload && typeof payload.expires_in === 'number' ? payload.expires_in : null,
    scope: 'scope' in payload && typeof payload.scope === 'string' ? payload.scope : null,
  };
}

export type LinearOAuthIdentity = {
  viewerId: string;
  viewerName: string | null;
  organizationId: string;
  organizationName: string | null;
};

const LINEAR_OAUTH_IDENTITY_QUERY = `
  query LinearOAuthIdentity {
    viewer {
      id
      displayName
      name
      organization {
        id
        name
        urlKey
      }
    }
  }
`;

type LinearOAuthIdentityQueryData = {
  viewer?: {
    id?: string | null;
    displayName?: string | null;
    name?: string | null;
    organization?: {
      id?: string | null;
      name?: string | null;
      urlKey?: string | null;
    } | null;
  } | null;
};

/**
 * Query `viewer` — and the workspace the viewer belongs to — with a
 * freshly-issued Linear access token. The returned `viewerId` is the Linear
 * user id for `actor=user` tokens and the app user id for `actor=app` install
 * tokens; `organizationId` comes from `viewer { organization { id } }`, the
 * same lookup the Chat SDK Linear adapter uses to key an installation.
 *
 * Both are fetched in one GraphQL request, and SDK errors can contain the
 * authenticated request, so report only the failed operation.
 */
export async function fetchLinearOAuthIdentity(accessToken: string): Promise<LinearOAuthIdentity> {
  try {
    const response = await new LinearClient({ accessToken }).client.rawRequest(
      LINEAR_OAUTH_IDENTITY_QUERY
    );
    const viewer = (response.data as LinearOAuthIdentityQueryData | undefined)?.viewer;
    const organization = viewer?.organization;

    if (
      typeof viewer?.id !== 'string' ||
      viewer.id.length === 0 ||
      typeof organization?.id !== 'string' ||
      organization.id.length === 0
    ) {
      throw new Error('Linear OAuth identity lookup failed');
    }

    return {
      viewerId: viewer.id,
      viewerName: viewer.displayName ?? viewer.name ?? null,
      organizationId: organization.id,
      organizationName: organization.name ?? organization.urlKey ?? null,
    };
  } catch {
    throw new Error('Linear OAuth identity lookup failed');
  }
}

export async function getInstallation(
  owner: Owner,
  database: typeof db | DrizzleTransaction = db
): Promise<PlatformIntegration | null> {
  const [integration] = await database
    .select()
    .from(platform_integrations)
    .where(
      and(...getOwnershipConditions(owner), eq(platform_integrations.platform, PLATFORM.LINEAR))
    )
    .limit(1);

  return integration || null;
}

export async function getInstallationByOrganizationId(
  organizationId: string
): Promise<PlatformIntegration | null> {
  const [integration] = await db
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.LINEAR),
        eq(platform_integrations.platform_installation_id, organizationId)
      )
    )
    .limit(1);

  return integration || null;
}

/**
 * Whether any Linear connection row records `organizationId`. Retirement leaves
 * a workspace that a connection recorded after the move alone, so delayed
 * cleanup never removes a newly connected owner's installation or identity
 * links.
 */
async function hasLinearWorkspaceRecord(
  organizationId: string,
  database: typeof db | DrizzleTransaction = db
): Promise<boolean> {
  const [integration] = await database
    .select({ id: platform_integrations.id })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.LINEAR),
        eq(platform_integrations.platform_installation_id, organizationId)
      )
    )
    .limit(1);

  return !!integration;
}

/**
 * Find a Linear `platform_integrations` row for `organizationId` that belongs to
 * a different Kilo owner. Callers use this before persisting a workspace
 * installation so a workspace owned elsewhere is rejected without writing to
 * the shared Chat SDK installation state.
 */
export async function getConflictingLinearInstallation(
  owner: Owner,
  organizationId: string,
  database: typeof db | DrizzleTransaction = db
): Promise<PlatformIntegration | null> {
  const integrations = await database
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.LINEAR),
        eq(platform_integrations.platform_installation_id, organizationId)
      )
    )
    .limit(2);

  return integrations.find(integration => !isOwnedBy(integration, owner)) ?? null;
}

const LINEAR_WORKSPACE_UNIQUE_CONSTRAINT = 'UQ_platform_integrations_linear_platform_inst';

function isLinearWorkspaceUniqueViolation(error: unknown): boolean {
  return getUniqueViolationConstraint(error) === LINEAR_WORKSPACE_UNIQUE_CONSTRAINT;
}

export type PreviousLinearWorkspace = {
  organizationId: string;
  accessToken: string | null;
};

export type UpsertLinearInstallationResult = {
  integration: PlatformIntegration;
  /**
   * The workspace this install replaces, when the owner reinstalls onto a
   * different Linear workspace. The caller retires it after its transaction
   * has committed; see `retirePreviousLinearWorkspace`.
   */
  previousWorkspace: PreviousLinearWorkspace | null;
};

type LinearUpsertOptions = {
  /**
   * Model resolved by the caller before the install transaction. `null` means the
   * owner's policy allows no candidate model; `undefined` resolves it here.
   */
  defaultModel?: string | null;
  getChatSdkAccessToken?: (organizationId: string) => Promise<string | null>;
};

/**
 * Create or update a Linear `platform_integrations` row after a successful
 * OAuth exchange. The OAuth access/refresh tokens live in the Chat SDK state
 * adapter, written by the install callback after it has confirmed the workspace
 * belongs to this owner; this row stores only non-secret metadata used by the
 * tRPC router / UI and to gate bot processing via `metadata.bot_enabled`.
 *
 * When the same Kilo owner reinstalls onto a *different* Linear workspace
 * (`existing.platform_installation_id !== organizationId`), this returns the
 * previous workspace so the caller can retire it — revoke the OAuth token
 * Linear-side and drop the Chat SDK installation and identity cache — once the
 * connection write has committed. That retirement keeps the workspace list in
 * the connection settings accurate: after it, no DB row connects that
 * organizationId back to a Kilo owner.
 */
export async function upsertLinearInstallation(
  {
    owner,
    organizationId,
    organizationName,
    botUserId,
  }: {
    owner: Owner;
    organizationId: string;
    organizationName: string;
    botUserId: string | null;
  },
  options: LinearUpsertOptions = {},
  database: typeof db | DrizzleTransaction = db
): Promise<UpsertLinearInstallationResult> {
  const existing = await getInstallation(owner, database);

  const conflicting = await getConflictingLinearInstallation(owner, organizationId, database);
  if (conflicting) {
    throw new LinearWorkspaceAlreadyConnectedError(organizationName);
  }

  const previousWorkspace =
    existing &&
    existing.platform_installation_id &&
    existing.platform_installation_id !== organizationId
      ? {
          organizationId: existing.platform_installation_id,
          accessToken:
            (await options.getChatSdkAccessToken?.(existing.platform_installation_id)) ?? null,
        }
      : null;

  // For org integrations, get a model that respects org access policy. A null
  // result means the policy allows none of the candidates, so the installation
  // stores no model and the settings UI keeps its model placeholder.
  // For user integrations, use the shared bot default model.
  const defaultModel =
    options.defaultModel !== undefined
      ? options.defaultModel
      : owner.type === 'org'
        ? await getDefaultAllowedModel(owner.id, DEFAULT_BOT_MODEL)
        : DEFAULT_BOT_MODEL;

  const existingMetadata =
    existing?.metadata && typeof existing.metadata === 'object' ? existing.metadata : {};

  const existingModelSlug =
    'model_slug' in existingMetadata && typeof existingMetadata.model_slug === 'string'
      ? existingMetadata.model_slug
      : null;

  const modelSlug = existingModelSlug ?? defaultModel;
  const metadata: Record<string, unknown> = {
    ...existingMetadata,
    bot_enabled: true,
    bot_user_id: botUserId,
  };
  if (modelSlug) {
    metadata.model_slug = modelSlug;
  } else {
    delete metadata.model_slug;
  }

  if (existing) {
    try {
      const [updated] = await database
        .update(platform_integrations)
        .set({
          platform_installation_id: organizationId,
          platform_account_id: organizationId,
          platform_account_login: organizationName,
          scopes: LINEAR_SCOPES,
          integration_status: INTEGRATION_STATUS.ACTIVE,
          suspended_at: null,
          suspended_by: null,
          metadata,
          updated_at: new Date().toISOString(),
        })
        .where(eq(platform_integrations.id, existing.id))
        .returning();

      return { integration: updated, previousWorkspace };
    } catch (error) {
      if (isLinearWorkspaceUniqueViolation(error)) {
        throw new LinearWorkspaceAlreadyConnectedError(organizationName);
      }
      throw error;
    }
  }

  try {
    const [created] = await database
      .insert(platform_integrations)
      .values({
        owned_by_user_id: owner.type === 'user' ? owner.id : null,
        owned_by_organization_id: owner.type === 'org' ? owner.id : null,
        platform: PLATFORM.LINEAR,
        integration_type: 'oauth',
        platform_installation_id: organizationId,
        platform_account_id: organizationId,
        platform_account_login: organizationName,
        scopes: LINEAR_SCOPES,
        integration_status: INTEGRATION_STATUS.ACTIVE,
        metadata,
        installed_at: new Date().toISOString(),
      })
      .returning();

    return { integration: created, previousWorkspace };
  } catch (error) {
    if (isLinearWorkspaceUniqueViolation(error)) {
      throw new LinearWorkspaceAlreadyConnectedError(organizationName);
    }
    throw error;
  }
}

type LinearRetireOptions = {
  deleteChatSdkInstallation?: (
    organizationId: string,
    context?: LinearCleanupContext
  ) => Promise<void>;
  deleteChatSdkIdentityCache?: (
    organizationId: string,
    context?: LinearCleanupContext
  ) => Promise<void>;
};

async function cleanupLinearWorkspaceState(
  organizationId: string,
  deadlineMs: number,
  options: Pick<LinearRetireOptions, 'deleteChatSdkInstallation' | 'deleteChatSdkIdentityCache'>
): Promise<void> {
  if (!options.deleteChatSdkInstallation && !options.deleteChatSdkIdentityCache) return;

  const controller = new AbortController();
  const context: LinearCleanupContext = { signal: controller.signal, deadlineMs };
  const run = async (operation: () => Promise<void>): Promise<void> => {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      throw new Error(LINEAR_RETIRE_CLEANUP_TIMEOUT_MESSAGE);
    }
    await withTimeout(operation(), remaining, LINEAR_RETIRE_CLEANUP_TIMEOUT_MESSAGE, () =>
      controller.abort()
    );
  };

  try {
    if (options.deleteChatSdkInstallation) {
      const deleteInstallation = options.deleteChatSdkInstallation;
      await run(() => deleteInstallation(organizationId, context));
    }
    if (options.deleteChatSdkIdentityCache) {
      const deleteIdentityCache = options.deleteChatSdkIdentityCache;
      await run(() => deleteIdentityCache(organizationId, context));
    }
  } catch (error) {
    if (!controller.signal.aborted) controller.abort();
    throw error;
  }
}

/**
 * Retire the workspace a successful install replaced. Call this only after the
 * caller's transaction has committed: one write performs the retirement and the
 * other the connection row, so neither undoes the other.
 */
export async function retirePreviousLinearWorkspace(
  previous: PreviousLinearWorkspace,
  options: LinearRetireOptions = {}
): Promise<void> {
  try {
    await withInstallationServerLock(PLATFORM.LINEAR, previous.organizationId, async tx => {
      if (await hasLinearWorkspaceRecord(previous.organizationId, tx)) {
        return;
      }

      const deadlineMs = Date.now() + LINEAR_RETIRE_CLEANUP_TIMEOUT_MS;
      const remaining = deadlineMs - Date.now();
      if (previous.accessToken && remaining > 0) {
        await revokeLinearToken(previous.accessToken, 'access_token', {
          timeoutMs: Math.min(LINEAR_RETIRE_REVOKE_TIMEOUT_MS, remaining),
        });
      }
      await cleanupLinearWorkspaceState(previous.organizationId, deadlineMs, options);
    });
  } catch (error) {
    // The new connection is already committed; this cleanup runs beside it.
    captureException(error, {
      tags: { source: 'linear_oauth', op: 'retire_previous_workspace' },
      extra: { organizationId: previous.organizationId },
    });
  }
}

type LinearUninstallOptions = {
  getChatSdkAccessToken?: (organizationId: string) => Promise<string | null>;
  deleteChatSdkInstallation?: (organizationId: string) => Promise<void>;
  deleteChatSdkIdentityCache?: (organizationId: string) => Promise<void>;
};

export async function uninstallApp(owner: Owner, options: LinearUninstallOptions = {}) {
  const integration = await getInstallation(owner);

  if (!integration) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Linear installation not found',
    });
  }

  const organizationId = integration.platform_installation_id ?? integration.platform_account_id;
  const isActive = integration.integration_status === INTEGRATION_STATUS.ACTIVE;

  if (
    isActive &&
    (options.getChatSdkAccessToken ||
      options.deleteChatSdkInstallation ||
      options.deleteChatSdkIdentityCache)
  ) {
    if (!organizationId) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Linear installation is missing an organization ID',
      });
    }

    // Fetch the access token from the chat-sdk adapter BEFORE deleting the
    // installation, then ask Linear to revoke it. This ensures the OAuth app
    // is properly uninstalled on Linear's side; otherwise the workspace will
    // see "already installed" on a reinstall attempt.
    const accessToken = await options.getChatSdkAccessToken?.(organizationId);
    if (accessToken) {
      await revokeLinearToken(accessToken);
    }

    await options.deleteChatSdkInstallation?.(organizationId);
    await options.deleteChatSdkIdentityCache?.(organizationId);
  }

  await db.delete(platform_integrations).where(eq(platform_integrations.id, integration.id));

  return { success: true };
}

export async function deleteInstallationByOrganizationId(organizationId: string) {
  const integration = await getInstallationByOrganizationId(organizationId);

  if (!integration) {
    return { success: true, deleted: false };
  }

  await db.delete(platform_integrations).where(eq(platform_integrations.id, integration.id));

  return { success: true, deleted: true };
}

/**
 * Dev-only helper. Drops the DB row without contacting Linear so the OAuth
 * flow can be re-tested without reinstalling the app in the workspace.
 */
export async function removeDbRowOnly(owner: Owner) {
  const integration = await getInstallation(owner);

  if (!integration) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Linear installation not found',
    });
  }

  await db.delete(platform_integrations).where(eq(platform_integrations.id, integration.id));

  return { success: true };
}

/**
 * Update the model used for Linear interactions.
 * For organization-owned installations, validates the model against the org's
 * access policy the same way `slack-service.updateModel` does.
 */
export async function updateModel(
  owner: Owner,
  modelSlug: string
): Promise<{ success: boolean; error?: string }> {
  const integration = await getInstallation(owner);

  if (!integration) {
    return { success: false, error: 'No Linear installation found' };
  }

  if (owner.type === 'org') {
    if (!(await isOrganizationModelUpdateAllowed(owner.id, modelSlug))) {
      return { success: false, error: 'Model is not allowed by organization policy' };
    }
  }

  const existingMetadata = (integration.metadata || {}) as Record<string, unknown>;

  await db
    .update(platform_integrations)
    .set({
      metadata: {
        ...existingMetadata,
        model_slug: modelSlug,
      },
      updated_at: new Date().toISOString(),
    })
    .where(eq(platform_integrations.id, integration.id));

  return { success: true };
}
