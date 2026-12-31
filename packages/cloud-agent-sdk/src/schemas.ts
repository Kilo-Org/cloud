import * as z from 'zod';
import {
  sessionIdSchema,
  customerBillingFailureSchema,
  cloudBackgroundActivityChangedEventSchema,
  cloudSandboxStatusEventSchema,
  cloudWakeupUpdatedEventSchema,
  type CustomerBillingFailure,
} from '@kilocode/session-ingest-contracts';
export { customerBillingFailureSchema, type CustomerBillingFailure };
import type { QuestionInfo } from '@kilocode/app-shared/opencode';
import { PREPARATION_OUTPUT_MAX_LENGTH, PREPARATION_SNAPSHOT_TIMESTAMP_MAX } from './limits';
import {
  PREPARATION_MAX_DETAIL_LENGTH,
  preparationStepKindSchema,
  preparationStepSchema,
} from './preparation-step';
import {
  cloudMessageFailedPayloadSchema,
  mutationCursorSchema,
  preparationAttemptBaseSchema,
} from './cloud-conversation-schemas';
import { sortRemoteModelCatalogProviders } from './remote-model-order';
import {
  SLASH_COMMAND_CATALOG_MAX_COMMANDS,
  SLASH_COMMAND_CATALOG_MAX_HINTS,
  SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES,
  SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH,
  activeSessionCapabilitiesSchema,
  activeSessionWireFields,
  autoCommitRecordSchema,
  type ActiveSessionCapabilities,
} from '@kilocode/app-shared/cloud-agent';
import type { KiloSessionId, SlashCommandCatalogStatus } from './types';
export { activeSessionCapabilitiesSchema, type ActiveSessionCapabilities };
export {
  cliAttachmentsBlocked,
  cliAttachmentsCapable,
  type CliAttachmentsCapabilities,
} from '@kilocode/app-shared/cloud-agent';
export type { SlashCommandInfo } from './types';

export * from './cloud-conversation-schemas';
export { PREPARATION_MAX_DETAIL_LENGTH, preparationStepSchema } from './preparation-step';

/**
 * The wire payload of either refresh channel: a strictly positive revision,
 * rejected when any other field rides along.
 */
const channelRevisionDataSchema = z
  .object({ revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) })
  .strict();

export const cloudWorktreeChangesReadyDataSchema = channelRevisionDataSchema;

export const cloudWorkspaceArtifactsChangedDataSchema = channelRevisionDataSchema;

export const streamErrorSchema = z.object({
  type: z.literal('error'),
  code: z.enum([
    'WS_PROTOCOL_ERROR',
    'WS_AUTH_ERROR',
    'WS_SESSION_NOT_FOUND',
    'WS_EXECUTION_NOT_FOUND',
    'WS_DUPLICATE_CONNECTION',
    'WS_INTERNAL_ERROR',
  ]),
  message: z.string(),
});
export type StreamError = z.infer<typeof streamErrorSchema>;

/**
 * Error code of a WebSocket protocol error. These match the WS_* codes from
 * cloud-agent-next/src/websocket/types.ts, as the schema's enum does.
 */
export type StreamErrorCode = StreamError['code'];

/** Whether an untrusted WebSocket frame carries a stream error. */
export function isStreamError(data: unknown): data is StreamError {
  return streamErrorSchema.safeParse(data).success;
}

const KNOWN_SESSION_STATUS_TYPES = [
  'busy',
  'idle',
  'retry',
  'scheduled',
  'question',
  'permission',
] as const;

/**
 * The live status types this SDK reads precisely. `question` and `permission`
 * carry no payload here: the pending interaction itself arrives on
 * `question.asked` / `permission.asked`, and a status-only report names the
 * state without repeating it.
 */
const knownSessionStatusSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('busy') }),
  z.object({ type: z.literal('idle') }),
  z.object({ type: z.literal('question') }),
  z.object({ type: z.literal('permission') }),
  z.object({
    type: z.literal('retry'),
    attempt: z.number(),
    message: z.string(),
    next: z.number(),
  }),
  // A session that is scheduled to wake later and does nothing now. The wake
  // time is optional: a CLI may report `scheduled` without one, and the reading
  // then stays "scheduled" with no time. A producer that serializes the absent
  // time as an explicit null, or sends a value that is not a time, reads as
  // absent instead of failing the parse.
  z.object({ type: z.literal('scheduled'), scheduledAt: z.string().optional().catch(undefined) }),
]);
export type KnownSessionStatus = z.infer<typeof knownSessionStatusSchema>;

/**
 * A live status type this SDK does not know yet. It parses so the event is
 * never dropped and the type is never re-labelled, and its payload is kept as
 * sent. Known types are excluded so a malformed known variant fails instead of
 * reading as unrecognized.
 */
const unrecognizedSessionStatusSchema = z
  .object({ type: z.string() })
  .passthrough()
  .refine(status => !KNOWN_SESSION_STATUS_TYPES.some(type => type === status.type));

export const sessionStatusSchema = z.union([
  knownSessionStatusSchema,
  unrecognizedSessionStatusSchema,
]);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

/**
 * Read a live status as one of the variants this SDK knows, so callers can use
 * its payload fields. An unrecognized status still reaches consumers, but it
 * has no variant payload to read and yields null here.
 */
export function knownSessionStatus(status: SessionStatus): KnownSessionStatus | null {
  const parsed = knownSessionStatusSchema.safeParse(status);
  return parsed.success ? parsed.data : null;
}

export const cloudStatusSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('preparing'),
    step: z.string().optional(),
    message: z.string().optional(),
  }),
  z.object({ type: z.literal('ready') }),
  z.object({
    type: z.literal('finalizing'),
    step: z.string().optional(),
    message: z.string().optional(),
  }),
  z.object({ type: z.literal('error'), message: z.string() }),
]);
export type CloudStatus = z.infer<typeof cloudStatusSchema>;

export const REMOTE_MODEL_MAX_PROVIDERS = 64;
export const REMOTE_MODEL_MAX_MODELS_PER_PROVIDER = 512;
export const REMOTE_MODEL_MAX_MODELS_TOTAL = 2_048;
export const REMOTE_MODEL_MAX_VARIANTS_PER_MODEL = 32;
export const REMOTE_MODEL_MAX_VARIANTS_TOTAL = 8_192;
export const REMOTE_MODEL_IDENTITY_MAX_LENGTH = 255;
export const REMOTE_MODEL_CATALOG_MAX_SERIALIZED_BYTES = 512 * 1024;

const remoteModelIdentitySchema = z.string().min(1).max(REMOTE_MODEL_IDENTITY_MAX_LENGTH);
const remoteModelDisplayNameSchema = z.string().max(REMOTE_MODEL_IDENTITY_MAX_LENGTH);

export const modelRefSchema = z
  .object({
    providerID: remoteModelIdentitySchema,
    modelID: remoteModelIdentitySchema,
  })
  .strict();
export type ModelRef = z.infer<typeof modelRefSchema>;

export const modelSelectionSchema = z
  .object({
    model: modelRefSchema,
    variant: remoteModelIdentitySchema.optional(),
  })
  .strict();
export type ModelSelection = z.infer<typeof modelSelectionSchema>;

const emptyRemoteModelRecordSchema = z.object({}).strict();
const remoteModelModalitiesSchema = z
  .object({
    text: z.boolean(),
    audio: z.boolean(),
    image: z.boolean(),
    video: z.boolean(),
    pdf: z.boolean(),
  })
  .strict();
const remoteSdkModelSchema = z
  .object({
    id: remoteModelIdentitySchema,
    providerID: remoteModelIdentitySchema,
    api: z
      .object({
        id: remoteModelIdentitySchema,
        url: z.literal(''),
        npm: z.literal(''),
      })
      .strict(),
    name: remoteModelDisplayNameSchema,
    capabilities: z
      .object({
        temperature: z.boolean(),
        reasoning: z.boolean(),
        attachment: z.boolean(),
        toolcall: z.boolean(),
        input: remoteModelModalitiesSchema,
        output: remoteModelModalitiesSchema,
        interleaved: z.union([z.boolean(), z.object({ field: z.string().min(1) }).passthrough()]),
      })
      .strict(),
    cost: z
      .object({
        input: z.literal(0),
        output: z.literal(0),
        cache: z.object({ read: z.literal(0), write: z.literal(0) }).strict(),
      })
      .strict(),
    limit: z
      .object({
        context: z.number().finite().nonnegative(),
        input: z.number().finite().nonnegative().optional(),
        output: z.number().finite().nonnegative(),
      })
      .strict(),
    status: z.enum(['alpha', 'beta', 'deprecated', 'active']),
    options: emptyRemoteModelRecordSchema,
    headers: emptyRemoteModelRecordSchema,
    release_date: z.literal(''),
    recommendedIndex: z.number().finite().optional(),
    isFree: z.boolean().optional(),
    mayTrainOnYourPrompts: z.boolean().optional(),
    hasUserByokAvailable: z.boolean().optional(),
    variants: z.record(remoteModelIdentitySchema, emptyRemoteModelRecordSchema).optional(),
  })
  .strict();
const remoteSdkProviderSchema = z
  .object({
    id: remoteModelIdentitySchema,
    name: remoteModelDisplayNameSchema,
    source: z.enum(['env', 'config', 'custom', 'api']),
    env: z.array(z.never()).max(0),
    options: emptyRemoteModelRecordSchema,
    models: z.record(remoteModelIdentitySchema, remoteSdkModelSchema),
  })
  .strict();

export const remoteModelCatalogWireV1Schema = z
  .object({
    all: z.array(remoteSdkProviderSchema).max(REMOTE_MODEL_MAX_PROVIDERS),
    default: z.record(remoteModelIdentitySchema, remoteModelIdentitySchema),
    connected: z.array(remoteModelIdentitySchema).max(REMOTE_MODEL_MAX_PROVIDERS),
    failed: z.array(remoteModelIdentitySchema).max(REMOTE_MODEL_MAX_PROVIDERS),
    failures: z.array(z.never()).max(0).optional(),
    protocolVersion: z.literal(1),
    currentModel: modelSelectionSchema.optional(),
    defaultModel: modelRefSchema.optional(),
    truncated: z.boolean(),
  })
  .strict()
  .superRefine((catalog, context) => {
    let modelCount = 0;
    let variantCount = 0;
    const providers = new Map(catalog.all.map(provider => [provider.id, provider]));
    if (providers.size !== catalog.all.length) {
      context.addIssue({ code: 'custom', message: 'Provider ID must be unique', path: ['all'] });
    }
    if (new Set(catalog.connected).size !== catalog.connected.length) {
      context.addIssue({
        code: 'custom',
        message: 'Connected provider ID must be unique',
        path: ['connected'],
      });
    }
    for (const [providerIndex, provider] of catalog.all.entries()) {
      const models = Object.entries(provider.models);
      modelCount += models.length;
      if (models.length > REMOTE_MODEL_MAX_MODELS_PER_PROVIDER) {
        context.addIssue({
          code: 'custom',
          message: `Provider cannot contain more than ${REMOTE_MODEL_MAX_MODELS_PER_PROVIDER} models`,
          path: ['all', providerIndex, 'models'],
        });
      }
      for (const [modelKey, model] of models) {
        if (
          modelKey !== model.id ||
          model.providerID !== provider.id ||
          model.api.id !== model.id
        ) {
          context.addIssue({
            code: 'custom',
            message: 'Model record identity must match its provider and record key',
            path: ['all', providerIndex, 'models', modelKey],
          });
        }
        const variants = Object.keys(model.variants ?? {});
        variantCount += variants.length;
        if (variants.length > REMOTE_MODEL_MAX_VARIANTS_PER_MODEL) {
          context.addIssue({
            code: 'custom',
            message: `Model cannot contain more than ${REMOTE_MODEL_MAX_VARIANTS_PER_MODEL} variants`,
            path: ['all', providerIndex, 'models', modelKey, 'variants'],
          });
        }
      }
    }
    for (const providerId of catalog.connected) {
      if (!providers.has(providerId)) {
        context.addIssue({
          code: 'custom',
          message: 'Connected provider must exist in all',
          path: ['connected'],
        });
      }
    }
    for (const [providerId, modelId] of Object.entries(catalog.default)) {
      const provider = providers.get(providerId);
      if (!provider || !Object.hasOwn(provider.models, modelId)) {
        context.addIssue({
          code: 'custom',
          message: 'Default model must exist in all',
          path: ['default', providerId],
        });
      }
    }
    if (modelCount > REMOTE_MODEL_MAX_MODELS_TOTAL) {
      context.addIssue({
        code: 'custom',
        message: `Catalog cannot contain more than ${REMOTE_MODEL_MAX_MODELS_TOTAL} models`,
        path: ['all'],
      });
    }
    if (variantCount > REMOTE_MODEL_MAX_VARIANTS_TOTAL) {
      context.addIssue({
        code: 'custom',
        message: `Catalog cannot contain more than ${REMOTE_MODEL_MAX_VARIANTS_TOTAL} variants`,
        path: ['all'],
      });
    }
    const serializedBytes = new TextEncoder().encode(JSON.stringify(catalog)).byteLength;
    if (serializedBytes > REMOTE_MODEL_CATALOG_MAX_SERIALIZED_BYTES) {
      context.addIssue({
        code: 'custom',
        message: `Catalog cannot exceed ${REMOTE_MODEL_CATALOG_MAX_SERIALIZED_BYTES} serialized bytes`,
      });
    }
  });
export type RemoteModelCatalogWireV1 = z.input<typeof remoteModelCatalogWireV1Schema>;

export const remoteModelCatalogV1Schema = remoteModelCatalogWireV1Schema.transform(catalog => {
  const connected = new Set(catalog.connected);
  return {
    protocolVersion: 1 as const,
    providers: sortRemoteModelCatalogProviders(
      catalog.all
        .filter(provider => connected.has(provider.id))
        .map(provider => ({
          id: provider.id,
          ...(provider.name ? { name: provider.name } : {}),
          models: Object.values(provider.models).map(model => ({
            id: model.id,
            ...(model.name ? { name: model.name } : {}),
            ...(model.recommendedIndex !== undefined
              ? { recommendedIndex: model.recommendedIndex }
              : {}),
            ...(model.hasUserByokAvailable === true
              ? { isFree: false }
              : model.isFree !== undefined
                ? { isFree: model.isFree }
                : {}),
            ...(model.mayTrainOnYourPrompts !== undefined
              ? { mayTrainOnYourPrompts: model.mayTrainOnYourPrompts }
              : {}),
            ...(model.hasUserByokAvailable !== undefined
              ? { hasUserByokAvailable: model.hasUserByokAvailable }
              : {}),
            variants: Object.keys(model.variants ?? {}),
            capabilities: {
              attachment: model.capabilities.attachment,
              reasoning: model.capabilities.reasoning,
            },
            limits: {
              context: model.limit.context,
              output: model.limit.output,
            },
          })),
        }))
    ),
    ...(catalog.currentModel ? { currentModel: catalog.currentModel } : {}),
    ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
    truncated: catalog.truncated,
  };
});
export type RemoteModelCatalogV1 = z.output<typeof remoteModelCatalogV1Schema>;

export const REMOTE_COMMAND_MAX_COMMANDS = SLASH_COMMAND_CATALOG_MAX_COMMANDS;
export const REMOTE_COMMAND_MAX_STRING_LENGTH = SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH;
export const REMOTE_COMMAND_MAX_HINTS = SLASH_COMMAND_CATALOG_MAX_HINTS;
export const REMOTE_COMMAND_CATALOG_MAX_SERIALIZED_BYTES =
  SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES;

export const PREPARATION_MAX_MESSAGE_LENGTH = 16_384;
export const PREPARATION_MAX_SETUP_LOG_ENTRIES = 100;
export const PREPARATION_MAX_ATTEMPTS = 10;
export const PREPARATION_MAX_STEPS = 100;

/**
 * Most autocommit rows service state retains. Sized above the turn count of
 * `RETAINED_MESSAGE_WINDOW` (session-manager.ts) so a commit card of a visible
 * turn keeps its record, with headroom for a turn that commits more than one
 * repository.
 *
 * This bounds the retained rows only. The seen-identity set keeps one short
 * identity per commit for the life of the session: dropping an identity would
 * let a replayed, already-trimmed commit re-enter the list at its tail.
 */
export const SESSION_MAX_COMMITS = 256;

/** Most message IDs a `session.queue.changed` snapshot may carry. */
export const SESSION_QUEUE_MAX_IDS = 1_000;
/** Most questions a `question.asked` event may carry. */
export const SESSION_QUESTION_MAX_QUESTIONS = 32;
/** Most options one question may offer. */
export const SESSION_QUESTION_MAX_OPTIONS = 32;
/** Most actions one suggestion may offer. */
export const SESSION_SUGGESTION_MAX_ACTIONS = 8;
/** Longest suggestion-action text accepted on the wire. */
export const SESSION_INTERACTION_MAX_STRING_LENGTH = 2_000;

const remoteCommandStringSchema = z.string().max(REMOTE_COMMAND_MAX_STRING_LENGTH);
const remoteSlashCommandInfoSchema = z
  .object({
    name: remoteCommandStringSchema.min(1),
    description: remoteCommandStringSchema.optional(),
    agent: remoteCommandStringSchema.optional(),
    model: remoteCommandStringSchema.optional(),
    source: z.enum(['command', 'mcp', 'skill']).optional(),
    // `hints` is optional on the wire: older CLI versions omit it entirely.
    // SlashCommandInfo requires a non-nullable array, so missing entries
    // normalize to an empty array instead of fail-closing the catalog.
    hints: z.array(remoteCommandStringSchema).max(REMOTE_COMMAND_MAX_HINTS).optional().default([]),
    subtask: z.boolean().optional(),
  })
  .strict();

export const remoteCommandCatalogV1Schema = z
  .object({
    protocolVersion: z.literal(1),
    commands: z.array(remoteSlashCommandInfoSchema).max(REMOTE_COMMAND_MAX_COMMANDS),
    /**
     * Optional CLI-advertised flag: the connected CLI supports the dedicated
     * `exit_cli` session-detach command. Newer CLIs emit `true`; older CLIs
     * omit the field entirely. The strict object shape accepts missing
     * optional fields, so catalogs from old CLIs still parse — the gate
     * downstream treats `undefined` as "not supported" and fails closed.
     */
    canExitSession: z.boolean().optional(),
  })
  .strict()
  .superRefine((catalog, context) => {
    const seenNames = new Set<string>();
    for (const [commandIndex, command] of catalog.commands.entries()) {
      if (seenNames.has(command.name)) {
        context.addIssue({
          code: 'custom',
          message: 'Command name must be unique',
          path: ['commands', commandIndex, 'name'],
        });
        continue;
      }
      seenNames.add(command.name);
    }
    const serializedBytes = new TextEncoder().encode(JSON.stringify(catalog)).byteLength;
    if (serializedBytes > REMOTE_COMMAND_CATALOG_MAX_SERIALIZED_BYTES) {
      context.addIssue({
        code: 'custom',
        message: `Catalog cannot exceed ${REMOTE_COMMAND_CATALOG_MAX_SERIALIZED_BYTES} serialized bytes`,
      });
    }
  })
  .transform(catalog => ({
    protocolVersion: 1 as const,
    canExitSession: catalog.canExitSession,
    commands: catalog.commands,
  }));
export type RemoteCommandCatalogV1 = z.output<typeof remoteCommandCatalogV1Schema>;

export const userWebCommandErrorDataSchema = z
  .object({
    source: z.literal('relay'),
    code: z.string(),
    message: z.string(),
  })
  .strict();
export type UserWebCommandErrorData = z.infer<typeof userWebCommandErrorDataSchema>;

export const webInboundMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('event'),
    sessionId: z.string(),
    parentSessionId: z.string().optional(),
    event: z.string(),
    data: z.unknown(),
  }),
  z.object({ type: z.literal('system'), event: z.string(), data: z.unknown() }),
  z.object({ type: z.literal('pong'), nonce: z.string() }),
  z.object({
    type: z.literal('response'),
    id: z.string(),
    result: z.unknown().optional(),
    error: z.unknown().optional(),
  }),
]);
export type WebInboundMessage = z.infer<typeof webInboundMessageSchema>;

export const activeSessionSchema = z
  .object({
    id: z.string(),
    status: z.string(),
    title: z.string(),
    gitUrl: z.string().optional(),
    gitBranch: z.string().optional(),
    parentSessionId: z.string().optional(),
  })
  // Shared wire fields keep scheduledAt normalization and capabilities parsing
  // aligned with the web response schema; passthrough preserves forward fields.
  .extend(activeSessionWireFields)
  .passthrough();
export type ActiveSessionData = z.infer<typeof activeSessionSchema>;

export const activeSessionWithConnectionSchema = activeSessionSchema.extend({
  connectionId: z.string(),
});
export type ActiveSessionWithConnectionData = z.infer<typeof activeSessionWithConnectionSchema>;

export const sessionsListDataSchema = z.object({
  sessions: z.array(activeSessionWithConnectionSchema),
});
export type SessionsListData = z.infer<typeof sessionsListDataSchema>;

export const heartbeatDataSchema = z.object({
  connectionId: z.string(),
  sessions: z.array(activeSessionSchema),
});
export type HeartbeatData = z.infer<typeof heartbeatDataSchema>;

export const cliConnectionDataSchema = z.object({
  connectionId: z.string(),
});
export type CliConnectionData = z.infer<typeof cliConnectionDataSchema>;

export const kiloSessionIdSchema = sessionIdSchema.transform(id => id as KiloSessionId);
export type KiloSessionIdInput = z.input<typeof kiloSessionIdSchema>;

/**
 * Strict create-session response (protocol v1).
 *
 * `create_session` is a session-scoped viewer command (the current Kilo
 * sessionId is sent on the wire so the CLI can select the workspace; an
 * optional owner connectionId fences the request to the active CLI). Its only
 * valid success body is exactly this shape. Anything else — extra fields,
 * missing fields, the wrong protocol version, or an invalid `sessionID` — is
 * rejected; the relay is the source of truth for this envelope and any drift
 * should fail closed.
 */
export const createSessionResponseV1Schema = z
  .object({
    protocolVersion: z.literal(1),
    sessionID: kiloSessionIdSchema,
  })
  .strict();
export type CreateSessionResponseV1 = z.infer<typeof createSessionResponseV1Schema>;

const REMOTE_DIRECTORY_MAX_ENTRIES = 256;
const REMOTE_DIRECTORY_MAX_STRING_LENGTH = 2_000;

/**
 * Whether a path stays below the CLI's launch directory. A CLI on Windows may separate
 * segments with `\`, so both separators count: a leading one is a filesystem or UNC root, a
 * drive letter is absolute, and a `..` segment climbs above the launch directory.
 */
function isBelowLaunchDirectory(path: string): boolean {
  return !/^(?:[\\/]|[A-Za-z]:)/.test(path) && !path.split(/[\\/]/).includes('..');
}

const remoteDirectoryEntrySchema = z
  .object({
    name: z.string().min(1).max(REMOTE_DIRECTORY_MAX_STRING_LENGTH),
    path: z.string().min(1).max(REMOTE_DIRECTORY_MAX_STRING_LENGTH).refine(isBelowLaunchDirectory, {
      message: 'directory path must be relative to the launch directory',
    }),
  })
  .strict();

/**
 * Strict `list_directories` success body (protocol v1). The CLI returns the
 * resolved listing path, relative to its launch directory, and up to 256
 * contained directory entries whose paths are relative to that same launch
 * directory. Anything outside this envelope — extra keys, an over-limit entry
 * array, an empty or over-length entry string, an absolute or parent-climbing
 * entry path, or protocol drift — fails closed as `invalid`.
 */
export const listDirectoriesV1Schema = z
  .object({
    protocolVersion: z.literal(1),
    path: z.string().max(REMOTE_DIRECTORY_MAX_STRING_LENGTH).refine(isBelowLaunchDirectory, {
      message: 'listing path must be relative to the launch directory',
    }),
    directories: z.array(remoteDirectoryEntrySchema).max(REMOTE_DIRECTORY_MAX_ENTRIES),
  })
  .strict();
export type ListDirectoriesV1 = z.infer<typeof listDirectoriesV1Schema>;

const REMOTE_AGENT_MAX_ENTRIES = 128;
const REMOTE_AGENT_MAX_NAME_LENGTH = 256;
const REMOTE_AGENT_MAX_DESCRIPTION_LENGTH = 1_000;

/**
 * `list_agents` success body (protocol v1): the agents a CLI can start or
 * continue a session with, resolved in the requested directory. Unknown keys
 * are stripped, not rejected, so a CLI can add optional agent fields without
 * hiding every agent from an older app. Out-of-range values still fail.
 */
export const listAgentsV1Schema = z.object({
  protocolVersion: z.literal(1),
  agents: z
    .array(
      z.object({
        name: z.string().min(1).max(REMOTE_AGENT_MAX_NAME_LENGTH),
        displayName: z.string().min(1).max(REMOTE_AGENT_MAX_NAME_LENGTH).optional(),
        description: z.string().max(REMOTE_AGENT_MAX_DESCRIPTION_LENGTH).optional(),
      })
    )
    .max(REMOTE_AGENT_MAX_ENTRIES),
});
export type ListAgentsV1 = z.infer<typeof listAgentsV1Schema>;

/**
 * Permissive status value for v2 session rows and status-updated payloads.
 *
 * Deliberately `z.string()` rather than a closed enum: a newer CLI may report a
 * status this SDK does not know yet, and that value must still parse so the
 * event/row is never dropped and the value is never re-labelled. Known values
 * (`idle`, `busy`, `question`, `permission`, `retry`, `scheduled`) keep working
 * unchanged.
 */
export const sessionStatusValueSchema = z.string();

export const sessionEventV2RowSchema = z.object({
  source: z.literal('v2'),
  sessionId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  title: z.string().nullable(),
  createdOnPlatform: z.string().nullable(),
  organizationId: z.string().nullable(),
  gitUrl: z.string().nullable(),
  gitBranch: z.string().nullable(),
  parentSessionId: z.string().nullable(),
  worktreeId: z.string().nullable().optional(),
  status: sessionStatusValueSchema.nullable(),
  statusUpdatedAt: z.string().nullable(),
  scheduledAt: z.string().nullable().optional(),
});
export type SessionEventV2Row = z.infer<typeof sessionEventV2RowSchema>;

export const sessionRowEventPayloadSchema = z.object({
  source: z.literal('v2'),
  session: sessionEventV2RowSchema,
  changedAt: z.string(),
});
export type SessionRowEventPayload = z.infer<typeof sessionRowEventPayloadSchema>;

export const sessionStatusUpdatedPayloadSchema = z.union([
  z.object({
    source: z.literal('v2'),
    session: sessionEventV2RowSchema,
    previousStatus: sessionStatusValueSchema.nullable(),
    status: sessionStatusValueSchema.nullable(),
    statusUpdatedAt: z.string().nullable(),
    scheduledAt: z.string().nullable().optional(),
    changedAt: z.string(),
  }),
  z.object({
    source: z.literal('v2'),
    sessionId: z.string(),
    previousStatus: sessionStatusValueSchema.nullable(),
    status: sessionStatusValueSchema.nullable(),
    statusUpdatedAt: z.string().nullable(),
    scheduledAt: z.string().nullable().optional(),
    updatedAt: z.string().optional(),
    changedAt: z.string(),
  }),
]);
export type SessionStatusUpdatedPayload = z.infer<typeof sessionStatusUpdatedPayloadSchema>;

export const sessionDeletedPayloadSchema = z.object({
  source: z.literal('v2'),
  sessionId: z.string(),
  worktreeId: z.string().nullable().optional(),
  parentSessionId: z.string().nullable(),
  organizationId: z.string().nullable(),
  gitUrl: z.string().nullable(),
  gitBranch: z.string().nullable(),
  createdOnPlatform: z.string().nullable(),
  deletedAt: z.string(),
});
export type SessionDeletedPayload = z.infer<typeof sessionDeletedPayloadSchema>;

export const sessionEventPayloadSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('session.created'), data: sessionRowEventPayloadSchema }),
  z.object({ type: z.literal('session.updated'), data: sessionRowEventPayloadSchema }),
  z.object({ type: z.literal('session.status.updated'), data: sessionStatusUpdatedPayloadSchema }),
  z.object({ type: z.literal('session.deleted'), data: sessionDeletedPayloadSchema }),
  z.object({ type: z.literal('workspace.updated'), data: z.object({ worktreeId: z.string() }) }),
  z.object({
    type: z.literal('cloud.wakeup.updated'),
    data: cloudWakeupUpdatedEventSchema,
  }),
  z.object({
    type: z.literal('cloud.background.activity.changed'),
    data: cloudBackgroundActivityChangedEventSchema,
  }),
  z.object({ type: z.literal('cloud.sandbox.status'), data: cloudSandboxStatusEventSchema }),
]);
export type SessionEventPayload = z.infer<typeof sessionEventPayloadSchema>;

export const kilocodePayloadSchema = z.object({
  type: z.string(),
  properties: z.unknown(),
});
export type KilocodePayload = z.infer<typeof kilocodePayloadSchema>;

/**
 * The time a message carries on the wire: `created` on every message, and the
 * assistant's `completed` once the turn finishes. Both the transcript's
 * timestamp and the streaming check read it, so a payload without a readable
 * `created` has nothing to render.
 */
const wireMessageTimeSchema = z
  .object({ created: z.number(), completed: z.number().optional() })
  .passthrough();

/**
 * The message fields this SDK reads, at the single validation boundary: the
 * identity, the `role` consumers branch on, and the `time` they render. The
 * generated `Message` union declares all three, but only this schema makes them
 * true for a payload that arrives from the wire or a replay.
 *
 * Mirrored for the history/replay shape in `sessionSnapshotSchema`.
 */
const wireMessageInfoSchema = z
  .object({ id: z.string(), sessionID: z.string(), role: z.string().min(1) })
  .passthrough()
  .refine(info => wireMessageTimeSchema.safeParse(info['time']).success, {
    message: 'a message requires a time with a numeric created',
    path: ['time'],
  });

export const messageUpdatedDataSchema = z.object({ info: wireMessageInfoSchema });
export type MessageUpdatedData = z.infer<typeof messageUpdatedDataSchema>;

/**
 * The shape of a part as it arrives from the wire or a replay, before the SDK
 * reads anything off it. Validates the part's identity for every type, and for
 * a `tool` part additionally requires a `state` object carrying a non-empty
 * string `status` — the one field every reader of a tool part needs
 * (`part-utils.ts` ranks `state.status`, the transcript renders the completed
 * output). A part without a usable state has nothing to show, so it is rejected
 * at this boundary.
 *
 * The state is validated for its identity only, not its contents: attachments
 * stay unchecked here (`part-utils.ts` filters the non-conforming entries at the
 * chat-processor seam) because dropping the whole part over one bad attachment
 * entry would lose a tool call the transcript can still render.
 *
 * Mirrored for the history/replay shape in `sessionSnapshotSchema`.
 */
const wireMessagePartSchema = z
  .object({ id: z.string(), sessionID: z.string(), messageID: z.string() })
  .passthrough()
  .refine(
    part =>
      part['type'] !== 'tool' ||
      z
        .object({ status: z.string().min(1) })
        .passthrough()
        .safeParse(part['state']).success,
    { message: 'a tool part requires a state with a non-empty string status', path: ['state'] }
  );

export const messagePartUpdatedDataSchema = z.object({
  part: wireMessagePartSchema,
  time: z.number().optional(),
});
export type MessagePartUpdatedData = z.infer<typeof messagePartUpdatedDataSchema>;

export const messagePartDeltaDataSchema = z.object({
  sessionID: z.string(),
  messageID: z.string(),
  partID: z.string(),
  field: z.string(),
  delta: z.string(),
});
export type MessagePartDeltaData = z.infer<typeof messagePartDeltaDataSchema>;

export const messagePartRemovedDataSchema = z.object({
  sessionID: z.string(),
  messageID: z.string(),
  partID: z.string(),
});
export type MessagePartRemovedData = z.infer<typeof messagePartRemovedDataSchema>;

export const messageRemovedDataSchema = z.object({
  sessionID: z.string(),
  messageID: z.string(),
});
export type MessageRemovedData = z.infer<typeof messageRemovedDataSchema>;

export const sessionStatusDataSchema = z.object({
  sessionID: z.string(),
  status: sessionStatusSchema,
});
export type SessionStatusData = z.infer<typeof sessionStatusDataSchema>;

export const sessionCreatedDataSchema = z.object({
  info: z.object({ id: z.string() }).passthrough(),
});
export type SessionCreatedData = z.infer<typeof sessionCreatedDataSchema>;

export const sessionUpdatedDataSchema = z.object({
  info: z.object({ id: z.string() }).passthrough(),
});
export type SessionUpdatedData = z.infer<typeof sessionUpdatedDataSchema>;

export const sessionErrorDataSchema = z
  .object({
    error: z.unknown().optional(),
    sessionID: z.unknown().optional(),
  })
  .passthrough();
export type SessionErrorData = z.infer<typeof sessionErrorDataSchema>;

export const sessionIdleDataSchema = z
  .object({
    sessionID: z.unknown(),
  })
  .passthrough();
export type SessionIdleData = z.infer<typeof sessionIdleDataSchema>;

export const sessionTurnCloseDataSchema = z
  .object({
    sessionID: z.string().optional().catch(undefined),
    reason: z.string().optional().catch(undefined),
  })
  .passthrough();
export type SessionTurnCloseData = z.infer<typeof sessionTurnCloseDataSchema>;

/**
 * `session.queue.changed` — CLI-only event carrying the authoritative FIFO
 * snapshot of user-message IDs that are queued but not yet running. Replayed
 * on every (re)subscribe, so each occurrence is a full reconciliation.
 */
export const sessionQueueChangedDataSchema = z
  .object({
    sessionID: z.string(),
    queued: z.array(z.string()).max(SESSION_QUEUE_MAX_IDS),
  })
  .passthrough();
export type SessionQueueChangedData = z.infer<typeof sessionQueueChangedDataSchema>;

/** Runtime mirror of `QuestionInfo` in `@kilocode/app-shared/opencode`. */
const questionOptionSchema = z.object({
  label: z.string(),
  description: z.string(),
  mode: z.string().optional(),
});

const questionInfoSchema = z.object({
  question: z.string(),
  header: z.string(),
  options: z.array(questionOptionSchema).max(SESSION_QUESTION_MAX_OPTIONS),
  multiple: z.boolean().optional(),
  custom: z.boolean().optional(),
});

/**
 * Convert a parsed entry to the shared type. Zod types an absent optional
 * property as `T | undefined`, which `exactOptionalPropertyTypes` rejects
 * against `QuestionInfo`, so the optionals are only added when present.
 */
function toQuestionInfo(parsed: z.infer<typeof questionInfoSchema>): QuestionInfo {
  return {
    question: parsed.question,
    header: parsed.header,
    options: parsed.options.map(option => ({
      label: option.label,
      description: option.description,
      ...(option.mode === undefined ? {} : { mode: option.mode }),
    })),
    ...(parsed.multiple === undefined ? {} : { multiple: parsed.multiple }),
    ...(parsed.custom === undefined ? {} : { custom: parsed.custom }),
  };
}

/**
 * A question list is positional: the answer payload mirrors the CLI's question
 * indices (`answerQuestion(requestId, answers: string[][])`). Keep the longest
 * run of entries that match `QuestionInfo` and stop at the first entry that
 * does not, so a rendered question keeps its CLI index instead of every later
 * answer sliding onto the wrong question. No usable entry means the payload
 * carries no questions the client can render. A list longer than
 * `SESSION_QUESTION_MAX_QUESTIONS` fails the field, which the caller catches to
 * `undefined`. A question whose option list exceeds
 * `SESSION_QUESTION_MAX_OPTIONS` fails that entry, so the kept prefix stops
 * there, exactly as an over-limit question list does.
 */
const questionListSchema = z
  .array(z.unknown())
  .max(SESSION_QUESTION_MAX_QUESTIONS)
  .transform((entries): QuestionInfo[] | undefined => {
    const questions: QuestionInfo[] = [];
    for (const entry of entries) {
      const parsed = questionInfoSchema.safeParse(entry);
      if (!parsed.success) break;
      questions.push(toQuestionInfo(parsed.data));
    }
    return questions.length > 0 ? questions : entries.length > 0 ? undefined : [];
  });

export const questionAskedDataSchema = z.object({
  id: z.string(),
  // The question path never forwards `tool`, so a tool call id this app cannot
  // read must not decide whether the question list is readable.
  tool: z.object({ callID: z.string() }).optional().catch(undefined),
  questions: questionListSchema.optional().catch(undefined),
});
export type QuestionAskedData = z.infer<typeof questionAskedDataSchema>;

/**
 * The part of a question request that still identifies it when its list does
 * not parse, or when it carries no questions at all. No answer card can stand
 * for such a request, but the user must learn that one is waiting, so the event
 * boundary forwards this identity instead of dropping the request silently. A
 * payload with no readable `id` has nothing to key the notice to and no
 * `question.replied` that could clear it, so it is still dropped.
 */
export const questionAskedIdentitySchema = z.object({
  id: z.string().min(1),
});
export type QuestionAskedIdentity = z.infer<typeof questionAskedIdentitySchema>;

export const questionRepliedDataSchema = z.object({
  requestID: z.string(),
});
export type QuestionRepliedData = z.infer<typeof questionRepliedDataSchema>;

export const questionRejectedDataSchema = z.object({
  requestID: z.string(),
});
export type QuestionRejectedData = z.infer<typeof questionRejectedDataSchema>;

// Far above what a real request carries: a pattern can be a whole shell script, and the
// metadata of an edit holds its diff.
const PERMISSION_MAX_NAME_LENGTH = 1_024;
const PERMISSION_MAX_PATTERNS = 1_024;
const PERMISSION_MAX_PATTERN_LENGTH = 256 * 1024;
const PERMISSION_MAX_METADATA_LENGTH = 4 * 1024 * 1024;
const permissionPatternsSchema = z
  .array(z.string().max(PERMISSION_MAX_PATTERN_LENGTH))
  .max(PERMISSION_MAX_PATTERNS);

/**
 * A permission request as it arrives from the wire or a pending-interaction
 * replay. `id` and `permission` identify the request; `patterns`, `metadata`
 * and `always` are the scope the consent surface shows before an allow
 * decision, so each is required and kept only when it parses. A request whose
 * scope is not the declared shape fails here and is never forwarded with an
 * empty or partial scope — an approval must never be offered for a scope the
 * app could not read. The same holds for a scope too large to show.
 */
export const permissionAskedDataSchema = z.object({
  id: z.string().min(1),
  permission: z.string().max(PERMISSION_MAX_NAME_LENGTH),
  tool: z.object({ callID: z.string() }).optional(),
  patterns: permissionPatternsSchema,
  metadata: z
    .record(z.string(), z.unknown())
    .refine(metadata => JSON.stringify(metadata).length <= PERMISSION_MAX_METADATA_LENGTH),
  always: permissionPatternsSchema,
});
export type PermissionAskedData = z.infer<typeof permissionAskedDataSchema>;

/**
 * The part of a permission request that still identifies it when its scope does
 * not parse. The consent surface cannot offer a decision for such a request,
 * but the user must learn that one is waiting, so the event boundary forwards
 * this identity instead of dropping the request silently. A payload with no
 * readable `id` has nothing to key the notice to and no `permission.replied`
 * that could clear it, so it is still dropped.
 */
export const permissionAskedIdentitySchema = z.object({
  id: z.string().min(1),
});
export type PermissionAskedIdentity = z.infer<typeof permissionAskedIdentitySchema>;

export const permissionRepliedDataSchema = z.object({
  requestID: z.string(),
});
export type PermissionRepliedData = z.infer<typeof permissionRepliedDataSchema>;

// `suggest` tool payloads — requires Kilo CLI >= v7.2.7 (recommended >= v7.2.14).
// Older CLIs never emit these events, so no explicit version gate is needed here.

export const suggestionActionSchema = z.object({
  label: z.string().max(SESSION_INTERACTION_MAX_STRING_LENGTH),
  description: z.string().max(SESSION_INTERACTION_MAX_STRING_LENGTH).optional(),
  prompt: z.string().max(SESSION_INTERACTION_MAX_STRING_LENGTH),
});
export type SuggestionActionData = z.infer<typeof suggestionActionSchema>;

export const suggestionShownDataSchema = z.object({
  id: z.string(),
  sessionID: z.string().optional(),
  text: z.string(),
  actions: z.array(suggestionActionSchema).max(SESSION_SUGGESTION_MAX_ACTIONS).catch([]),
  tool: z.object({ messageID: z.string(), callID: z.string() }).optional(),
});
export type SuggestionShownData = z.infer<typeof suggestionShownDataSchema>;

export const suggestionAcceptedDataSchema = z.object({
  requestID: z.string(),
  index: z.number(),
  action: suggestionActionSchema.optional().catch(undefined),
});
export type SuggestionAcceptedData = z.infer<typeof suggestionAcceptedDataSchema>;

export const suggestionDismissedDataSchema = z.object({
  requestID: z.string(),
});
export type SuggestionDismissedData = z.infer<typeof suggestionDismissedDataSchema>;

export const completeDataSchema = z
  .object({
    currentBranch: z.string().optional().catch(undefined),
  })
  .passthrough();
export type CompleteData = z.infer<typeof completeDataSchema>;

export const interruptedDataSchema = z.unknown();
export type InterruptedData = z.infer<typeof interruptedDataSchema>;

export const errorDataSchema = z
  .object({
    fatal: z.boolean().optional(),
  })
  .passthrough();
export type ErrorData = z.infer<typeof errorDataSchema>;

export const wrapperDisconnectedDataSchema = z.unknown();
export type WrapperDisconnectedData = z.infer<typeof wrapperDisconnectedDataSchema>;

export const preparingDataSchema = z
  .object({
    step: z.string(),
    message: z.string().max(PREPARATION_MAX_MESSAGE_LENGTH),
    branch: z.string().optional(),
    version: z.literal(2).optional(),
    attemptId: z.string().optional(),
    triggerMessageId: z.string().optional(),
    revision: z.number().optional(),
    timestamp: z.number().optional(),
    action: z
      .enum([
        'attempt_started',
        'step_started',
        'step_progress',
        'step_output',
        'step_completed',
        'step_failed',
        'attempt_completed',
        'attempt_failed',
        'attempt_snapshot',
        'step_snapshot',
      ])
      .optional(),
    stepId: z.string().optional(),
    parentStepId: z.string().optional(),
    kind: preparationStepKindSchema.optional(),
    label: z.string().optional(),
    command: z.string().optional(),
    commandIndex: z.number().optional(),
    commandCount: z.number().optional(),
    detail: z.string().max(PREPARATION_MAX_DETAIL_LENGTH).optional(),
    snapshotCapturedAt: z
      .number()
      .int()
      .nonnegative()
      .max(PREPARATION_SNAPSHOT_TIMESTAMP_MAX)
      .optional(),
    output: z.string().max(PREPARATION_OUTPUT_MAX_LENGTH).optional(),
    safeError: z.string().optional(),
    exitCode: z.number().optional(),
    attempt: preparationAttemptBaseSchema.optional(),
    stepSnapshot: preparationStepSchema.optional(),
  })
  .passthrough();
export type PreparingData = z.infer<typeof preparingDataSchema>;

export const autocommitStartedDataSchema = z.object({
  messageId: z.string(),
  message: z.string().optional(),
});
export type AutocommitStartedData = z.infer<typeof autocommitStartedDataSchema>;

/**
 * The commit record, declared once in `@kilocode/app-shared/cloud-agent`.
 * `sessionCommitDataSchema` is the strict record the SDK stores;
 * `autocommitCompletedDataSchema` carries the same fields on the wire, so a new
 * field reaches both paths instead of needing two synchronized declarations.
 */
const commitRecordShape = autoCommitRecordSchema.shape;

export const sessionCommitDataSchema = z.object(commitRecordShape);

export const autocommitCompletedDataSchema = z.object({
  repository: commitRecordShape.repository.catch(undefined),
  messageId: commitRecordShape.messageId,
  success: z.boolean().catch(false),
  message: z.string().optional(),
  skipped: z.boolean().optional(),
  // The commit half of the event: every field in `commitRecordShape` is
  // required on a stored record, so a completion that has no commit (skipped,
  // failed, metadata unavailable) omits them. A value that could not be stored
  // is dropped by `.catch` instead of failing the event — the completion notice
  // and the commit count must not depend on metadata quality, and storage still
  // decides with `sessionCommitDataSchema` from the same definitions.
  commitHash: commitRecordShape.commitHash.optional().catch(undefined),
  commitMessage: commitRecordShape.commitMessage.optional().catch(undefined),
  userMessageId: commitRecordShape.userMessageId.optional().catch(undefined),
  committedAt: commitRecordShape.committedAt.optional().catch(undefined),
  pushStatus: commitRecordShape.pushStatus.optional().catch(undefined),
  commitMessageTruncated: commitRecordShape.commitMessageTruncated.optional().catch(undefined),
});
export type AutocommitCompletedData = z.infer<typeof autocommitCompletedDataSchema>;

export const cloudStatusDataSchema = z.object({
  cloudStatus: cloudStatusSchema.nullable(),
});
export type CloudStatusData = z.infer<typeof cloudStatusDataSchema>;

/** Hosted session storage state, pushed when a refusal is recorded or a backfill clears it. */
export const cloudHostedStatusDataSchema = z.object({
  cloudSessionId: z.string().min(1),
  hostedStorageLimit: z.boolean(),
});
export type CloudHostedStatusData = z.infer<typeof cloudHostedStatusDataSchema>;

export const connectedDataSchema = z.object({
  bootstrapPending: z.boolean().optional(),
  ancillaryOmittedItemCount: mutationCursorSchema.optional().catch(undefined),
  sessionStatus: sessionStatusSchema.optional().catch(undefined),
  cloudStatus: cloudStatusSchema.optional().catch(undefined),
});
export type ConnectedData = z.infer<typeof connectedDataSchema>;

/**
 * Slash command catalog item — the trimmed `Command.Info` we get over the wire.
 * The wrapper strips `template` server-side because kilo handles substitution.
 */
const slashCommandInfoShape = {
  name: z.string(),
  description: z.string().optional(),
  agent: z.string().optional(),
  model: z.string().optional(),
  source: z.enum(['command', 'mcp', 'skill']).optional(),
  hints: z.array(z.string()).default([]),
  subtask: z.boolean().optional(),
};

const slashCommandInfoBaseSchema = z.object(slashCommandInfoShape);

export const slashCommandInfoSchema = z.object({
  ...slashCommandInfoShape,
  hints: z.array(z.string()).max(REMOTE_COMMAND_MAX_HINTS).default([]),
});

export const slashCommandCatalogStatusSchema: z.ZodType<SlashCommandCatalogStatus> = z.object({
  dropped: z.number().int().nonnegative(),
  overLimit: z.boolean(),
});

const commandsAvailableDataBaseSchema = z.object({
  commands: z.array(slashCommandInfoBaseSchema),
  // The notice is a nicety and the catalog is essential, so a malformed status
  // is dropped instead of failing the whole event and losing the catalog.
  catalogStatus: slashCommandCatalogStatusSchema.optional().catch(undefined),
});

// Bounds no catalog may exceed, whatever its status claims. The wrapper keeps every skill row
// of an `overLimit` catalog, so these are far above the per-catalog caps.
const COMMAND_CATALOG_HARD_MAX_COMMANDS = 4_096;
const COMMAND_CATALOG_HARD_MAX_HINTS = 256;
const COMMAND_CATALOG_HARD_MAX_LENGTH = 4 * 1024 * 1024;

export const commandsAvailableDataSchema = commandsAvailableDataBaseSchema.superRefine(
  (data, context) => {
    if (
      data.commands.length > COMMAND_CATALOG_HARD_MAX_COMMANDS ||
      data.commands.some(command => command.hints.length > COMMAND_CATALOG_HARD_MAX_HINTS) ||
      JSON.stringify(data.commands).length > COMMAND_CATALOG_HARD_MAX_LENGTH
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Catalog exceeds the absolute size limit',
        path: ['commands'],
      });
      return;
    }
    // The wrapper keeps every skill row even when the skill rows alone exceed a
    // bound, marking that catalog `overLimit`; per-catalog caps do not apply.
    if (data.catalogStatus?.overLimit === true) return;
    if (data.commands.length > REMOTE_COMMAND_MAX_COMMANDS) {
      context.addIssue({
        code: 'custom',
        message: `Catalog cannot exceed ${REMOTE_COMMAND_MAX_COMMANDS} commands`,
        path: ['commands'],
      });
    }
    for (const [index, command] of data.commands.entries()) {
      if (command.hints.length > REMOTE_COMMAND_MAX_HINTS) {
        context.addIssue({
          code: 'custom',
          message: `Command cannot exceed ${REMOTE_COMMAND_MAX_HINTS} hints`,
          path: ['commands', index, 'hints'],
        });
      }
    }
  }
);
export type CommandsAvailableData = z.infer<typeof commandsAvailableDataSchema>;

export const cloudMessageQueuedDataSchema = z.object({
  messageId: z.string(),
  executionId: z.string().optional(),
  content: z.string().optional(),
  delivery: z.literal('queued').optional(),
});
export type CloudMessageQueuedData = z.infer<typeof cloudMessageQueuedDataSchema>;

export const cloudMessageSentDataSchema = z
  .object({
    messageId: z.string(),
    executionId: z.string().optional(),
    delivery: z.literal('sent').optional(),
    turnType: z.literal('command').optional(),
  })
  .passthrough();
export type CloudMessageSentData = z.infer<typeof cloudMessageSentDataSchema>;

export const cloudMessageCompletedDataSchema = z
  .object({
    messageId: z.string(),
    executionId: z.string().optional(),
  })
  .passthrough();
export type CloudMessageCompletedData = z.infer<typeof cloudMessageCompletedDataSchema>;

export const cloudMessageFailedDataSchema = cloudMessageFailedPayloadSchema
  .extend({
    // Live events still accept legacy structured error objects, and a malformed
    // acceptance value drops instead of rejecting the whole event.
    error: z.unknown().optional(),
    accepted: z.boolean().optional().catch(undefined),
  })
  .passthrough();
export type CloudMessageFailedData = z.infer<typeof cloudMessageFailedDataSchema>;

export const sessionSnapshotSchema = z.object({
  info: z.object({ id: z.unknown() }).passthrough(),
  messages: z.array(
    z.object({
      info: wireMessageInfoSchema,
      parts: z.array(wireMessagePartSchema),
    })
  ),
});
export type SessionSnapshotData = z.infer<typeof sessionSnapshotSchema>;

export const errorShapeSchema = z
  .object({
    message: z.string().optional(),
    data: z
      .object({
        code: z.string().optional(),
        httpStatus: z.number().optional(),
      })
      .passthrough()
      .optional(),
    shape: z
      .object({
        code: z.union([z.string(), z.number()]).optional(),
        data: z
          .object({
            httpStatus: z.number().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
export type ErrorShape = z.infer<typeof errorShapeSchema>;

/** Only accepts the explicit tRPC cause projection; generic 402s stay legacy. */
export function parseCustomerBillingFailure(error: unknown): CustomerBillingFailure | null {
  const parsed = errorShapeSchema.safeParse(error);
  if (!parsed.success) return null;
  const source =
    parsed.data.data?.['billingFailure'] ?? parsed.data.shape?.data?.['billingFailure'];
  const billingFailure = customerBillingFailureSchema.safeParse(source);
  return billingFailure.success ? billingFailure.data : null;
}
