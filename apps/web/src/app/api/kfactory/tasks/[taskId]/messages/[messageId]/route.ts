import { z } from 'zod';
import {
  admitFactoryApiRequest,
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
} from '@/lib/kfactory/factory-adapter';
import { kfactoryMessageSchema } from '@/lib/kfactory/messages';
import { getKFactoryMessageForOwner } from '@/lib/kfactory/messages-runtime';

const TaskId = z.uuid();
const MessageId = z.uuid();

export function HEAD(): Response {
  return factoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; messageId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolvedParams = await params;
  const taskId = TaskId.safeParse(resolvedParams.taskId);
  if (!taskId.success) return factoryErrorResponse(404, 'not_found');
  const messageId = MessageId.safeParse(resolvedParams.messageId);
  if (!messageId.success) return factoryErrorResponse(404, 'not_found');

  try {
    const message = await getKFactoryMessageForOwner(
      admission.ownerId,
      taskId.data,
      messageId.data
    );
    if (!message) return factoryErrorResponse(404, 'not_found');
    return factoryJsonResponse(kfactoryMessageSchema.parse(message));
  } catch {
    console.warn('KFactory message read unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
