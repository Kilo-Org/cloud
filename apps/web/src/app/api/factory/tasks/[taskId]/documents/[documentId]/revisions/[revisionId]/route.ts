import { z } from 'zod';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import {
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
} from '@/lib/factory/http';
import { readFactoryDocumentRevisionForOwner } from '@/lib/factory/runtime';

const TaskId = z.uuid();
const DocumentId = z.uuid();
const RevisionId = z.uuid();

export function HEAD(): Response {
  return factoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string; revisionId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const documentId = DocumentId.safeParse(resolved.documentId);
  const revisionId = RevisionId.safeParse(resolved.revisionId);
  if (!taskId.success || !documentId.success || !revisionId.success) {
    return factoryErrorResponse(404, 'not_found');
  }

  try {
    const revision = await readFactoryDocumentRevisionForOwner(
      admission.ownerId,
      taskId.data,
      documentId.data,
      revisionId.data
    );
    if (!revision) return factoryErrorResponse(404, 'not_found');
    return factoryJsonResponse(revision);
  } catch {
    console.warn('Factory document revision read unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
