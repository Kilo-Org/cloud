import { z } from 'zod';
import {
  agentBoardSchema,
  backgroundActivityInventorySchema,
} from '@kilocode/session-ingest-contracts';
import { classifyDurableObjectFailure, redactErrorForLog } from '@kilocode/worker-utils';
import type {
  ControlPlaneControlResult,
  ControlPlaneNativeOperation,
} from '../shared/control-plane-protocol.js';
import type {} from '../control-plane/session/session-do.js';
import type { Env } from '../types.js';
import { logger } from '../logger.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import {
  projectPublicStructuredPaths,
  PUBLIC_STRUCTURED_PATH_KEYS,
  publicCloudAgentDirectory,
} from './public-sdk-projection.js';

/**
 * The native read subset the VS Code and JetBrains clients exercise on a live
 * hosted session. Every operation is an allowlisted name; Cloud resolves the
 * route identity itself, so the facade never forwards a caller-supplied path,
 * URL, or session selector to the sandbox.
 */

const MAX_PUBLIC_NATIVE_JSON_BYTES = 8 * 1024 * 1024;
const textEncoder = new TextEncoder();
const MAX_NATIVE_MESSAGE_WINDOW = 100;
const MAX_NATIVE_STATUSES = 1_000;
/**
 * Keys that name a private workspace location. They are dropped rather than
 * rewritten: no public response should point at a sandbox path it cannot use.
 */
const PRIVATE_PATH_KEYS = PUBLIC_STRUCTURED_PATH_KEYS;

const todoSchema = z
  .object({
    content: z.string().max(4096),
    status: z.string().max(64),
    priority: z.string().max(64),
  })
  .strict();

const diffFileSchema = z
  .object({
    file: z.string().max(4096).optional(),
    additions: z.number().int().nonnegative().optional(),
    deletions: z.number().int().nonnegative().optional(),
    status: z.string().max(64).optional(),
    patch: z.string().optional(),
    before: z.string().optional(),
    after: z.string().optional(),
  })
  .strip();

const nativeQuestionSchema = z.object({ id: z.string().min(1) }).passthrough();
const nativePermissionSchema = z.object({ id: z.string().min(1) }).passthrough();

/** Native session detail; only the identity is required for the public shape. */
const nativeSessionSchema = z
  .object({ id: z.string().min(1), directory: z.string().optional() })
  .passthrough();

const nativeMessageSchema = z
  .object({ info: z.object({ id: z.string().min(1), sessionID: z.string().min(1) }) })
  .passthrough();
const nativePartSchema = z.object({ sessionID: z.string().min(1) }).passthrough();
const nativePartsSchema = z.array(nativePartSchema);

export type NativeReadOutcome =
  | { kind: 'ok'; body: unknown; encodedBody: Uint8Array<ArrayBuffer> }
  | { kind: 'too_large' }
  | { kind: 'not_ready'; message: string }
  | { kind: 'failed'; code: string; message: string; retryable: boolean };

export type NativeLiveReader = (
  operation: ControlPlaneNativeOperation
) => Promise<ControlPlaneControlResult>;

export type NativeLiveReadInput = {
  env: Env;
  userId: string;
  cloudAgentSessionId: string;
  kiloSessionId: string;
  operation: ControlPlaneNativeOperation;
  /** Test seam; production uses `defaultNativeLiveReader`. */
  read?: NativeLiveReader;
};

function invalidNativeResult(): NativeReadOutcome {
  return {
    kind: 'failed',
    code: 'KILO_UPSTREAM_RESPONSE_INVALID',
    message: 'Kilo runtime returned an invalid native response',
    retryable: false,
  };
}

function withoutPrivatePaths(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutPrivatePaths);
  if (typeof value !== 'object' || value === null) return value;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (PRIVATE_PATH_KEYS.has(key)) continue;
    output[key] = withoutPrivatePaths(item);
  }
  return output;
}

function bounded(publicValue: unknown): NativeReadOutcome {
  const encodedBody = textEncoder.encode(JSON.stringify(publicValue));
  if (encodedBody.byteLength > MAX_PUBLIC_NATIVE_JSON_BYTES) return { kind: 'too_large' };
  return { kind: 'ok', body: publicValue, encodedBody };
}

/** A collection read answers an empty list when the runtime reports nothing. */
function absentAsEmpty(value: unknown): unknown {
  return value === null || value === undefined ? [] : value;
}

function sessionPublicShape(value: unknown, kiloSessionId: string): NativeReadOutcome {
  const parsed = nativeSessionSchema.safeParse(value);
  if (!parsed.success || parsed.data.id !== kiloSessionId) return invalidNativeResult();
  return bounded({
    ...projectPublicStructuredPaths(parsed.data, kiloSessionId),
    directory: publicCloudAgentDirectory(kiloSessionId),
  });
}

/**
 * Projects only the requested session's transcript window. A row with no session
 * identity refuses the read; a row outside the session is not returned, and an
 * owned row whose part has no identity refuses the read.
 */
function messagesPublicShape(
  value: unknown,
  kiloSessionId: string,
  limit: number
): NativeReadOutcome {
  if (!Array.isArray(value)) return invalidNativeResult();
  const window = value.slice(-limit);
  const owned: unknown[] = [];
  for (const message of window) {
    const row = nativeMessageSchema.safeParse(message);
    if (!row.success) return invalidNativeResult();
    if (row.data.info.sessionID !== kiloSessionId) continue;
    const parts = nativePartsSchema.safeParse(row.data.parts ?? []);
    if (!parts.success) return invalidNativeResult();
    if (parts.data.some(part => part.sessionID !== kiloSessionId)) continue;
    owned.push(message);
  }
  return bounded(projectPublicStructuredPaths(owned, kiloSessionId));
}

function parseNativeResult(
  operation: ControlPlaneNativeOperation,
  value: unknown,
  kiloSessionId: string
): NativeReadOutcome {
  switch (operation.name) {
    case 'session.background': {
      const parsed = backgroundActivityInventorySchema.safeParse(value);
      return parsed.success && parsed.data.sessionID === kiloSessionId
        ? bounded(parsed.data)
        : invalidNativeResult();
    }
    case 'session.board': {
      const parsed = agentBoardSchema.safeParse(value);
      return parsed.success && parsed.data.ownerSessionID === kiloSessionId
        ? bounded(parsed.data)
        : invalidNativeResult();
    }
    case 'session.get':
      return sessionPublicShape(value, kiloSessionId);
    case 'session.messages':
      return messagesPublicShape(
        value,
        kiloSessionId,
        operation.limit ?? MAX_NATIVE_MESSAGE_WINDOW
      );
    case 'session.status': {
      const parsed = z.record(z.string(), z.unknown()).safeParse(value);
      if (!parsed.success || Object.keys(parsed.data).length > MAX_NATIVE_STATUSES) {
        return invalidNativeResult();
      }
      const status = parsed.data[kiloSessionId];
      return bounded(status === undefined ? {} : { [kiloSessionId]: withoutPrivatePaths(status) });
    }
    case 'session.todo': {
      const parsed = z.array(todoSchema).safeParse(absentAsEmpty(value));
      if (!parsed.success) return invalidNativeResult();
      return bounded(parsed.data);
    }
    case 'session.diff': {
      const parsed = z.array(diffFileSchema).safeParse(absentAsEmpty(value));
      if (!parsed.success) return invalidNativeResult();
      return bounded(projectPublicStructuredPaths(parsed.data, kiloSessionId));
    }
    case 'question.list': {
      const parsed = z.array(nativeQuestionSchema).safeParse(absentAsEmpty(value));
      if (!parsed.success) return invalidNativeResult();
      return bounded(projectPublicStructuredPaths(parsed.data, kiloSessionId));
    }
    case 'permission.list': {
      const parsed = z.array(nativePermissionSchema).safeParse(absentAsEmpty(value));
      if (!parsed.success) return invalidNativeResult();
      return bounded(projectPublicStructuredPaths(parsed.data, kiloSessionId));
    }
  }
}

export type DefaultNativeLiveReaderDeps = {
  env: Env;
  userId: string;
  cloudAgentSessionId: string;
};

/** Production reader: one allowlisted read on the Session DO; never wakes compute. */
export function defaultNativeLiveReader(deps: DefaultNativeLiveReaderDeps): NativeLiveReader {
  return operation =>
    getSandboxSessionStub(deps.env, deps.userId, deps.cloudAgentSessionId).kiloRequest(operation);
}

export const NATIVE_LIVE_READ_FAILED_LOG_TAG = 'native_live_read_failed';

function reportNativeLiveReadFailure(operation: ControlPlaneNativeOperation, error: unknown): void {
  logger
    .withFields({
      logTag: NATIVE_LIVE_READ_FAILED_LOG_TAG,
      operation: operation.name,
      reason: classifyDurableObjectFailure(error) ?? 'unexpected',
      ...redactErrorForLog(error),
    })
    .warn('Native live read RPC failed');
}

/**
 * Reads one allowlisted native operation. A stopped session returns `not_ready`
 * without waking or billing compute; the Session DO and Sandbox DO fence the
 * request to the current route attempt and wrapper socket.
 */
export async function readNativeLiveOperation(
  params: NativeLiveReadInput
): Promise<NativeReadOutcome> {
  const read =
    params.read ??
    defaultNativeLiveReader({
      env: params.env,
      userId: params.userId,
      cloudAgentSessionId: params.cloudAgentSessionId,
    });
  let result: ControlPlaneControlResult;
  try {
    result = await read(params.operation);
  } catch (error) {
    reportNativeLiveReadFailure(params.operation, error);
    return {
      kind: 'failed',
      code: 'KILO_LIVE_RUNTIME_UNAVAILABLE',
      message: 'Cloud Agent Kilo runtime is not live',
      retryable: true,
    };
  }
  if (!result.ok) {
    if (
      result.error.code === 'not_ready' ||
      result.error.code === 'not_found' ||
      result.error.code === 'runtime_offline'
    ) {
      return { kind: 'not_ready', message: result.error.message };
    }
    if (result.error.code === 'too_large') return { kind: 'too_large' };
    return {
      kind: 'failed',
      code: 'KILO_UPSTREAM_RESPONSE_INVALID',
      message: result.error.message,
      retryable: result.error.retryable,
    };
  }
  return parseNativeResult(params.operation, result.result, params.kiloSessionId);
}
