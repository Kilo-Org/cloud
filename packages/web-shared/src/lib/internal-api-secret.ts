import 'server-only';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

/** The internal API secret of every internal call the app sends or receives. */
export function readInternalApiSecret(): Promise<string> {
  return readServerSecret('INTERNAL_API_SECRET');
}
