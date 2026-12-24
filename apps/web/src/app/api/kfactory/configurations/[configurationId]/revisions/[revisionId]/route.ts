import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { readKFactoryConfigurationRevisionForOwner } from '@/lib/kfactory/runtime';

const ConfigurationId = z.uuid();
const RevisionId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ configurationId: string; revisionId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const configurationId = ConfigurationId.safeParse(resolved.configurationId);
  const revisionId = RevisionId.safeParse(resolved.revisionId);
  if (!configurationId.success || !revisionId.success) {
    return kfactoryErrorResponse(404, 'not_found');
  }

  try {
    const revision = await readKFactoryConfigurationRevisionForOwner(
      admission.ownerId,
      configurationId.data,
      revisionId.data
    );
    if (!revision) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(revision);
  } catch {
    console.warn('KFactory configuration revision read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
