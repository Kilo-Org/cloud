import { z } from 'zod';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import {
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
} from '@/lib/factory/http';
import { readFactoryConfigurationRevisionForOwner } from '@/lib/factory/runtime';

const ConfigurationId = z.uuid();
const RevisionId = z.uuid();

export function HEAD(): Response {
  return factoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ configurationId: string; revisionId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const configurationId = ConfigurationId.safeParse(resolved.configurationId);
  const revisionId = RevisionId.safeParse(resolved.revisionId);
  if (!configurationId.success || !revisionId.success) {
    return factoryErrorResponse(404, 'not_found');
  }

  try {
    const revision = await readFactoryConfigurationRevisionForOwner(
      admission.ownerId,
      configurationId.data,
      revisionId.data
    );
    if (!revision) return factoryErrorResponse(404, 'not_found');
    return factoryJsonResponse(revision);
  } catch {
    console.warn('Factory configuration revision read unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
