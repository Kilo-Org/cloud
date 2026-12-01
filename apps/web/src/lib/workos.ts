import 'server-only';
import { WorkOS } from '@workos-inc/node';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

let cached: { key: string; client: WorkOS } | undefined;

export async function getWorkOsClient(): Promise<WorkOS> {
  const key = await readServerSecret('WORKOS_API_KEY');
  if (cached?.key === key) return cached.client;
  const client = new WorkOS(key);
  cached = { key, client };
  return client;
}
