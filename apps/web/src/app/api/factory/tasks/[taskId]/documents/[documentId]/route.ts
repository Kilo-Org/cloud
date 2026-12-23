import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import {
  MAX_FACTORY_DOCUMENT_REQUEST_BYTES,
  reviseFactoryDocumentInputSchema,
} from '@/lib/factory/documents';
import {
  factoryBrowserWriteRefusal,
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
} from '@/lib/factory/http';
import { factoryIdempotencyKeySchema } from '@/lib/factory/idempotency';
import { getFactoryDocumentForOwner, reviseFactoryDocumentForOwner } from '@/lib/factory/runtime';

const TaskId = z.uuid();
const DocumentId = z.uuid();

export function HEAD(): Response {
  return factoryHeadNotAllowed('GET, PATCH, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const documentId = DocumentId.safeParse(resolved.documentId);
  if (!taskId.success || !documentId.success) {
    return factoryErrorResponse(404, 'not_found');
  }

  try {
    const document = await getFactoryDocumentForOwner(
      admission.ownerId,
      taskId.data,
      documentId.data
    );
    if (!document) return factoryErrorResponse(404, 'not_found');
    return factoryJsonResponse(document);
  } catch {
    console.warn('Factory document read unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = factoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const documentId = DocumentId.safeParse(resolved.documentId);
  if (!taskId.success || !documentId.success) {
    return factoryErrorResponse(404, 'not_found');
  }

  const idempotencyKey = factoryIdempotencyKeySchema.safeParse(
    request.headers.get('idempotency-key')
  );
  if (!idempotencyKey.success) return factoryErrorResponse(400, 'invalid_idempotency_key');

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_FACTORY_DOCUMENT_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return factoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  const parsed = reviseFactoryDocumentInputSchema.safeParse(body);
  if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');

  try {
    const result = await reviseFactoryDocumentForOwner(
      admission.ownerId,
      taskId.data,
      documentId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return factoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return factoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return factoryErrorResponse(409, 'stale_version');
    if (result.status === 'document_retired') {
      return factoryErrorResponse(409, 'document_retired');
    }
    if (result.status === 'conflict') return factoryErrorResponse(409, 'idempotency_conflict');
    return factoryJsonResponse(result.response);
  } catch {
    console.warn('Factory document write unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
