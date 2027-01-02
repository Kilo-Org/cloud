import { withdrawKFactoryArtifactForOwner } from '@/lib/kfactory/handoff-runtime';
import {
  kfactoryArtifactAcceptanceDecisionInputSchema,
  MAX_KFACTORY_ARTIFACT_REQUEST_BYTES,
} from '@/lib/kfactory/artifacts';
import { kfactoryHeadNotAllowed } from '@/lib/kfactory/http';
import { handleKFactoryArtifactDecision } from '@/lib/kfactory/route-handlers';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('POST, OPTIONS');
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string; publicationId: string }> }
): Promise<Response> {
  return handleKFactoryArtifactDecision({
    request,
    params,
    schema: kfactoryArtifactAcceptanceDecisionInputSchema,
    maxBytes: MAX_KFACTORY_ARTIFACT_REQUEST_BYTES,
    warning: 'KFactory artifact withdrawal write unavailable',
    decide: context =>
      withdrawKFactoryArtifactForOwner(
        context.ownerId,
        context.actorUserId,
        context.taskId,
        context.publicationId,
        context.idempotencyKey,
        context.input
      ),
  });
}
