import { z } from 'zod';
import { DEFAULT_GITLAB_INSTANCE_URL } from './instance-url';

/** Positive project IDs are stored as decimal keys without leading zeros. */
const PROJECT_ID_KEY = /^[1-9][0-9]*$/;

export const ConfiguredWebhookSchema = z.object({
  hook_id: z
    .number()
    .int()
    .positive()
    .refine(Number.isSafeInteger, { message: 'hook_id must be a safe integer' }),
  created_at: z.string().min(1),
  updated_at: z.string().optional(),
  signing_key_version: z.string().optional(),
});

export type ConfiguredWebhook = z.infer<typeof ConfiguredWebhookSchema>;

/**
 * Strict shape of metadata fields used to authenticate a project-scoped webhook.
 * Callers that must reject malformed rows use this instead of defaulting the instance URL.
 */
export const GitLabProjectWebhookMetadataSchema = z
  .object({
    webhook_secret: z.string().min(1),
    gitlab_instance_url: z.string().optional(),
  })
  .passthrough();

/** Strict shape of metadata carrying a GitLab instance URL. */
export const GitLabInstanceUrlMetadataSchema = z
  .object({ gitlab_instance_url: z.string().optional() })
  .passthrough();

function asMetadataRecord(metadata: unknown): Record<string, unknown> {
  return metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {};
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isPositiveProjectIdKey(key: string): boolean {
  return PROJECT_ID_KEY.test(key) && Number.isSafeInteger(Number(key));
}

/**
 * Parses a stored `configured_webhooks` map. Non-object/array maps yield `{}`.
 * Invalid project keys and malformed entries are dropped individually so a bad
 * entry never discards valid sibling entries or reaches a provider URL.
 */
export function parseConfiguredGitLabWebhooks(
  configuredWebhooks: unknown
): Record<string, ConfiguredWebhook> {
  if (
    configuredWebhooks === null ||
    typeof configuredWebhooks !== 'object' ||
    Array.isArray(configuredWebhooks)
  ) {
    return {};
  }

  const parsed: Record<string, ConfiguredWebhook> = {};
  for (const [projectId, rawEntry] of Object.entries(configuredWebhooks)) {
    if (!isPositiveProjectIdKey(projectId)) continue;
    const entry = ConfiguredWebhookSchema.safeParse(rawEntry);
    if (entry.success) parsed[projectId] = entry.data;
  }
  return parsed;
}

/** Lenient reader for an integration metadata's `gitlab_instance_url`. */
export function readGitLabInstanceUrl(metadata: unknown): string {
  const url = readNonEmptyString(asMetadataRecord(metadata).gitlab_instance_url);
  return url ?? DEFAULT_GITLAB_INSTANCE_URL;
}

/** Lenient reader for an integration metadata's `webhook_secret`. */
export function readGitLabWebhookSecret(metadata: unknown): string | undefined {
  return readNonEmptyString(asMetadataRecord(metadata).webhook_secret);
}

/** Lenient reader for an integration metadata's `configured_webhooks` map. */
export function readConfiguredGitLabWebhooks(metadata: unknown): Record<string, ConfiguredWebhook> {
  return parseConfiguredGitLabWebhooks(asMetadataRecord(metadata).configured_webhooks);
}

export type ParsedGitLabIntegrationMetadata = {
  instanceUrl: string;
  webhookSecret: string | undefined;
  configuredWebhooks: Record<string, ConfiguredWebhook>;
  authType: 'oauth' | 'pat' | undefined;
  tokenExpiresAt: string | undefined;
};

/**
 * Lenient view of stored GitLab integration metadata. Non-object/array
 * metadata, non-string values, and empty strings are treated as absent.
 */
export function parseGitLabIntegrationMetadata(metadata: unknown): ParsedGitLabIntegrationMetadata {
  const record = asMetadataRecord(metadata);
  const authType = record.auth_type;
  return {
    instanceUrl: readNonEmptyString(record.gitlab_instance_url) ?? DEFAULT_GITLAB_INSTANCE_URL,
    webhookSecret: readNonEmptyString(record.webhook_secret),
    configuredWebhooks: parseConfiguredGitLabWebhooks(record.configured_webhooks),
    authType: authType === 'oauth' || authType === 'pat' ? authType : undefined,
    tokenExpiresAt: readNonEmptyString(record.token_expires_at),
  };
}
