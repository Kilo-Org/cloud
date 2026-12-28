import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { KFactoryJournalCursorError } from '@/lib/kfactory/journal';
import {
  getKFactoryConfigurationForOwner,
  readKFactoryConfigurationJournalForOwner,
} from '@/lib/kfactory/runtime';

const ConfigurationId = z.uuid();
const JournalLimit = z.coerce.number().int().min(1).max(100);

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ configurationId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const configurationId = ConfigurationId.safeParse((await params).configurationId);
  if (!configurationId.success) return kfactoryErrorResponse(404, 'not_found');

  const url = new URL(request.url);
  let limit: number | undefined;
  const limitParam = url.searchParams.get('limit');
  if (limitParam !== null) {
    const parsed = JournalLimit.safeParse(limitParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    limit = parsed.data;
  }
  const cursorParam = url.searchParams.get('cursor');

  try {
    const configuration = await getKFactoryConfigurationForOwner(
      admission.ownerId,
      configurationId.data
    );
    if (!configuration) return kfactoryErrorResponse(404, 'not_found');
    const page = await readKFactoryConfigurationJournalForOwner(
      admission.ownerId,
      configurationId.data,
      {
        ...(limit !== undefined ? { limit } : {}),
        ...(cursorParam !== null ? { cursor: cursorParam } : {}),
      }
    );
    return kfactoryJsonResponse(page);
  } catch (error) {
    if (error instanceof KFactoryJournalCursorError) {
      return kfactoryErrorResponse(400, 'invalid_cursor');
    }
    console.warn('KFactory configuration journal read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
