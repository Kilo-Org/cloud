import 'server-only';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

export async function readInternalApiSecret(): Promise<string> {
  return readServerSecret('INTERNAL_API_SECRET');
}
