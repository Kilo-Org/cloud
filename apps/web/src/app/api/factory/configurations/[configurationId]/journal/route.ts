import { z } from 'zod';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import {
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
} from '@/lib/factory/http';
import { FactoryJournalCursorError } from '@/lib/factory/journal';
import {
  getFactoryConfigurationForOwner,
  readFactoryConfigurationJournalForOwner,
} from '@/lib/factory/runtime';

const ConfigurationId = z.uuid();
const JournalLimit = z.coerce.number().int().min(1).max(100);

export function HEAD(): Response {
  return factoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ configurationId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const configurationId = ConfigurationId.safeParse((await params).configurationId);
  if (!configurationId.success) return factoryErrorResponse(404, 'not_found');

  const url = new URL(request.url);
  let limit: number | undefined;
  const limitParam = url.searchParams.get('limit');
  if (limitParam !== null) {
    const parsed = JournalLimit.safeParse(limitParam);
    if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');
    limit = parsed.data;
  }
  const cursorParam = url.searchParams.get('cursor');

  try {
    const configuration = await getFactoryConfigurationForOwner(
      admission.ownerId,
      configurationId.data
    );
    if (!configuration) return factoryErrorResponse(404, 'not_found');
    const page = await readFactoryConfigurationJournalForOwner(
      admission.ownerId,
      configurationId.data,
      {
        ...(limit !== undefined ? { limit } : {}),
        ...(cursorParam !== null ? { cursor: cursorParam } : {}),
      }
    );
    return factoryJsonResponse(page);
  } catch (error) {
    if (error instanceof FactoryJournalCursorError) {
      return factoryErrorResponse(400, 'invalid_cursor');
    }
    console.warn('Factory configuration journal read unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
