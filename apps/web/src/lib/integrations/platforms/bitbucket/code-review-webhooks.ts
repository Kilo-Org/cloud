import 'server-only';

import { BITBUCKET_CODE_REVIEW_WEBHOOK_BASE_URL } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  buildBitbucketCodeReviewWebhookCallbackPath,
  CanonicalBitbucketUuidSchema,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { ensureBotUserForOrg } from '@/lib/bot-users/bot-user-service';
import {
  deleteBitbucketWorkspaceWebhooksFromTokenService,
  ensureBitbucketWorkspaceWebhookFromTokenService,
  type BitbucketCodeReviewWorkspaceIdentity,
  type BitbucketEnsureWebhookResult,
} from './token-service-client';
import {
  deriveBitbucketWebhookSecret,
  parseBitbucketWebhookSigningKeyring,
} from './webhook-signing';

export type BitbucketCodeReviewWebhookWorkspace = BitbucketCodeReviewWorkspaceIdentity;

type BitbucketCodeReviewWorkspaceWebhookInput = {
  organizationId: string;
  workspace: BitbucketCodeReviewWebhookWorkspace;
};

export type BitbucketCodeReviewWebhookConfigurationErrorCode =
  | 'signing_configuration_invalid'
  | 'callback_origin_invalid';

export class BitbucketCodeReviewWebhookConfigurationError extends Error {
  constructor(readonly code: BitbucketCodeReviewWebhookConfigurationErrorCode) {
    super(code);
    this.name = 'BitbucketCodeReviewWebhookConfigurationError';
  }
}

function callbackOrigin(): string {
  const baseUrl = BITBUCKET_CODE_REVIEW_WEBHOOK_BASE_URL || APP_URL;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new BitbucketCodeReviewWebhookConfigurationError('callback_origin_invalid');
  }
  const isLocalhost =
    url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  const isTest = process.env.NODE_ENV === 'test';
  if (
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    (!isTest && (url.protocol !== 'https:' || url.port !== '' || isLocalhost))
  ) {
    throw new BitbucketCodeReviewWebhookConfigurationError('callback_origin_invalid');
  }
  return url.origin;
}

export function buildBitbucketCodeReviewWebhookUrl(integrationId: string): string {
  const parsedIntegrationId = CanonicalBitbucketUuidSchema.safeParse(integrationId);
  if (!parsedIntegrationId.success) {
    throw new BitbucketCodeReviewWebhookConfigurationError('callback_origin_invalid');
  }
  return `${callbackOrigin()}${buildBitbucketCodeReviewWebhookCallbackPath(
    parsedIntegrationId.data
  )}`;
}

async function activeSigningKey(): Promise<Uint8Array> {
  try {
    return parseBitbucketWebhookSigningKeyring(
      await readServerSecret('BITBUCKET_CODE_REVIEW_WEBHOOK_SIGNING_KEYS')
    ).active;
  } catch {
    throw new BitbucketCodeReviewWebhookConfigurationError('signing_configuration_invalid');
  }
}

export async function ensureBitbucketCodeReviewWorkspaceWebhook(
  input: BitbucketCodeReviewWorkspaceWebhookInput
): Promise<BitbucketEnsureWebhookResult> {
  const callbackUrl = buildBitbucketCodeReviewWebhookUrl(input.workspace.integrationId);
  const secret = deriveBitbucketWebhookSecret(await activeSigningKey(), {
    integrationId: input.workspace.integrationId,
    workspaceUuid: input.workspace.workspaceUuid,
  });
  const bot = await ensureBotUserForOrg(input.organizationId, 'code-review');
  return ensureBitbucketWorkspaceWebhookFromTokenService({
    managerUserId: bot.id,
    organizationId: input.organizationId,
    workspace: input.workspace,
    callbackUrl,
    secret,
  });
}

export async function deleteBitbucketCodeReviewWorkspaceWebhooksBestEffort(
  input: BitbucketCodeReviewWorkspaceWebhookInput
): Promise<void> {
  try {
    const bot = await ensureBotUserForOrg(input.organizationId, 'code-review');
    await deleteBitbucketWorkspaceWebhooksFromTokenService({
      managerUserId: bot.id,
      organizationId: input.organizationId,
      workspace: input.workspace,
      callbackUrl: buildBitbucketCodeReviewWebhookUrl(input.workspace.integrationId),
    });
  } catch {
    return;
  }
}
