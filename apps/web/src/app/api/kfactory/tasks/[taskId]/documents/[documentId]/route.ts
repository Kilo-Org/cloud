import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  MAX_KFACTORY_DOCUMENT_REQUEST_BYTES,
  reviseKFactoryDocumentInputSchema,
} from '@/lib/kfactory/documents';
import {
  kfactoryBrowserWriteRefusal,
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { kfactoryIdempotencyKeySchema } from '@/lib/kfactory/idempotency';
import {
  getKFactoryDocumentForOwner,
  reviseKFactoryDocumentForOwner,
} from '@/lib/kfactory/runtime';

const TaskId = z.uuid();
const DocumentId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, PATCH, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const documentId = DocumentId.safeParse(resolved.documentId);
  if (!taskId.success || !documentId.success) {
    return kfactoryErrorResponse(404, 'not_found');
  }

  try {
    const document = await getKFactoryDocumentForOwner(
      admission.ownerId,
      taskId.data,
      documentId.data
    );
    if (!document) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(document);
  } catch {
    console.warn('KFactory document read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = kfactoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const documentId = DocumentId.safeParse(resolved.documentId);
  if (!taskId.success || !documentId.success) {
    return kfactoryErrorResponse(404, 'not_found');
  }

  const idempotencyKey = kfactoryIdempotencyKeySchema.safeParse(
    request.headers.get('idempotency-key')
  );
  if (!idempotencyKey.success) return kfactoryErrorResponse(400, 'invalid_idempotency_key');

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_KFACTORY_DOCUMENT_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  const parsed = reviseKFactoryDocumentInputSchema.safeParse(body);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await reviseKFactoryDocumentForOwner(
      admission.ownerId,
      admission.actorUserId,
      taskId.data,
      documentId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'document_retired') {
      return kfactoryErrorResponse(409, 'document_retired');
    }
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response);
  } catch {
    console.warn('KFactory document write unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
