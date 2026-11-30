import 'server-only';
import { INTERNAL_API_SECRET } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

export async function readInternalApiSecret(): Promise<string> {
  return readServerSecret('INTERNAL_API_SECRET', INTERNAL_API_SECRET);
}
