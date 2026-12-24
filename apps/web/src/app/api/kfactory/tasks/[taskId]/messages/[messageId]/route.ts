import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { kfactoryMessageSchema } from '@/lib/kfactory/messages';
import { getKFactoryMessageForOwner } from '@/lib/kfactory/messages-runtime';

const TaskId = z.uuid();
const MessageId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; messageId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolvedParams = await params;
  const taskId = TaskId.safeParse(resolvedParams.taskId);
  if (!taskId.success) return kfactoryErrorResponse(404, 'not_found');
  const messageId = MessageId.safeParse(resolvedParams.messageId);
  if (!messageId.success) return kfactoryErrorResponse(404, 'not_found');

  try {
    const message = await getKFactoryMessageForOwner(
      admission.ownerId,
      taskId.data,
      messageId.data
    );
    if (!message) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(kfactoryMessageSchema.parse(message));
  } catch {
    console.warn('KFactory message read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
