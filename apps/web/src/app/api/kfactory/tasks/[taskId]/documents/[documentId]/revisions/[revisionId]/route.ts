import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { readKFactoryDocumentRevisionForOwner } from '@/lib/kfactory/runtime';

const TaskId = z.uuid();
const DocumentId = z.uuid();
const RevisionId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string; revisionId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const documentId = DocumentId.safeParse(resolved.documentId);
  const revisionId = RevisionId.safeParse(resolved.revisionId);
  if (!taskId.success || !documentId.success || !revisionId.success) {
    return kfactoryErrorResponse(404, 'not_found');
  }

  try {
    const revision = await readKFactoryDocumentRevisionForOwner(
      admission.ownerId,
      taskId.data,
      documentId.data,
      revisionId.data
    );
    if (!revision) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(revision);
  } catch {
    console.warn('KFactory document revision read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
