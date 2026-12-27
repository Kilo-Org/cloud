import { z } from 'zod';
import { base64urlToBytes, bytesToBase64url } from '@kilocode/worker-utils/base64url';
import {
  SESSION_TITLE_MAX_CHARS,
  entityIDSchema,
  kindSchema,
} from '@kilocode/session-ingest-contracts';
import type { Cursor } from '@kilocode/session-ingest-contracts';

export {
  ENTITY_KINDS,
  ERROR_STATUS,
  LIMITS,
  REMOVABLE_KINDS,
  REMOVE_CAUSES,
  CREATED_SESSION_LIST_LIMIT_DEFAULT,
  batchJsonWithinBudget,
  batchRequestBaseSchema,
  batchRequestSchema,
  blobAckSchema,
  blobRefSchema,
  changeSchema,
  createdSessionCursorSchema,
  createdSessionLimitSchema,
  createdSessionListInputSchema,
  cursorSchema,
  deletedStateSchema,
  entityIDSchema,
  entitySchema,
  errorBody,
  errorBodySchema,
  exchangeRequestSchema,
  exchangeResponseSchema,
  fail,
  hashSchema,
  isBoundedJson,
  jsonSchema,
  kindSchema,
  liveStateSchema,
  ok,
  pageQuerySchema,
  pageSchema,
  positionSchema,
  principalSchema,
  receiptSchema,
  registerRequestSchema,
  revisionSchema,
  sessionIDSchema,
  sessionStateSchema,
  sessionStatusSchema,
  statusRequestSchema,
  tenantSchema,
  userIDSchema,
  utf8Bytes,
  uuidSchema,
  validateBatchRequest,
  type BatchRequest,
  type BatchRequestInput,
  type BlobAck,
  type BlobRef,
  type Change,
  type Entity,
  type ErrorCode,
  type Json,
  type Page,
  type Principal,
  type Receipt,
  type RegisterRequest,
  type Result,
  type SessionState,
  type SessionStatus,
  type SyncError,
  type Tenant,
} from '@kilocode/session-ingest-contracts';

export type { Cursor } from '@kilocode/session-ingest-contracts';

/** A session title field bounded by the shared UTF-16 code-unit contract. */
export const sessionTitleSchema = z.string().max(SESSION_TITLE_MAX_CHARS);

const cursorTupleSchema = z.tuple([kindSchema, entityIDSchema]);

/** Encodes the last returned entity key as an opaque page cursor. */
export function encodeCursor(cursor: Cursor): string {
  return bytesToBase64url(new TextEncoder().encode(JSON.stringify([cursor.kind, cursor.id])));
}

export function decodeCursor(encoded: string): Cursor | undefined {
  try {
    const decoded: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(base64urlToBytes(encoded))
    );
    const parsed = cursorTupleSchema.safeParse(decoded);
    return parsed.success ? { kind: parsed.data[0], id: parsed.data[1] } : undefined;
  } catch {
    return undefined;
  }
}
